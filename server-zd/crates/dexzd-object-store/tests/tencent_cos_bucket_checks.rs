// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Rejected appends, timeouts, and cleanup failures of the Tencent COS create-only bucket check.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use dexzd_object_store::{
    FaultAction, FaultInjector, InMemoryObjectStore, ObjectStore, ObjectStoreOperation,
    STARTUP_SELF_CHECK_DEADLINE, TencentCosBucketCheckError, WriteCondition,
    check_tencent_cos_create_only_writes,
};

/// Applies one action to the first probe write, another to the second, and one to every delete.
struct ProbeFaults {
    puts: AtomicU64,
    first_put: FaultAction,
    second_put: FaultAction,
    delete: FaultAction,
}

impl FaultInjector for ProbeFaults {
    fn action(&self, operation: ObjectStoreOperation, _key: &str) -> FaultAction {
        match operation {
            ObjectStoreOperation::Put => match self.puts.fetch_add(1, Ordering::SeqCst) {
                0 => self.first_put,
                1 => self.second_put,
                _ => FaultAction::Proceed,
            },
            ObjectStoreOperation::Delete => self.delete,
            _ => FaultAction::Proceed,
        }
    }
}

fn store_with(
    first_put: FaultAction,
    second_put: FaultAction,
    delete: FaultAction,
) -> InMemoryObjectStore {
    InMemoryObjectStore::with_injector(Arc::new(ProbeFaults {
        puts: AtomicU64::new(0),
        first_put,
        second_put,
        delete,
    }))
}

async fn object_count(store: &InMemoryObjectStore) -> usize {
    store
        .list("", None, 1000)
        .await
        .expect("the store lists")
        .objects
        .len()
}

#[tokio::test(start_paused = true)]
async fn a_bucket_that_rejects_append_names_the_unsupported_bucket_kinds() {
    let store = store_with(
        FaultAction::FailPermanently,
        FaultAction::Proceed,
        FaultAction::Proceed,
    );
    let error = check_tencent_cos_create_only_writes(&store)
        .await
        .expect_err("the first append fails permanently");
    assert!(
        matches!(error, TencentCosBucketCheckError::AppendRejected { .. }),
        "{error:?}"
    );
    let message = error.to_string();
    assert!(
        message.contains("multi-AZ") && message.contains("INTELLIGENT_TIERING"),
        "{message}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_transient_append_failure_is_a_store_error() {
    let store = store_with(
        FaultAction::FailBeforeEffect,
        FaultAction::Proceed,
        FaultAction::Proceed,
    );
    let error = check_tencent_cos_create_only_writes(&store)
        .await
        .expect_err("the first append fails");
    assert!(
        matches!(error, TencentCosBucketCheckError::ObjectStore(_)),
        "{error:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_check_that_times_out_still_deletes_its_probe_object() {
    let store = store_with(
        FaultAction::Proceed,
        FaultAction::Delay(STARTUP_SELF_CHECK_DEADLINE + Duration::from_secs(60)),
        FaultAction::Proceed,
    );
    let error = check_tencent_cos_create_only_writes(&store)
        .await
        .expect_err("the second write outlasts the deadline");
    assert!(
        matches!(error, TencentCosBucketCheckError::TimedOut { .. }),
        "{error:?}"
    );
    assert_eq!(object_count(&store).await, 0);
}

#[tokio::test(start_paused = true)]
async fn a_failed_check_reports_a_failed_cleanup_too() {
    let store = store_with(
        FaultAction::Proceed,
        FaultAction::FailBeforeEffect,
        FaultAction::FailBeforeEffect,
    );
    let error = check_tencent_cos_create_only_writes(&store)
        .await
        .expect_err("the second write fails");
    let TencentCosBucketCheckError::CheckAndCleanupFailed { check, cleanup } = &error else {
        panic!("both failures are reported: {error:?}");
    };
    assert!(
        matches!(**check, TencentCosBucketCheckError::ObjectStore(_)),
        "{check:?}"
    );
    assert!(!cleanup.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_passed_check_reports_a_failed_cleanup() {
    let store = store_with(
        FaultAction::Proceed,
        FaultAction::Proceed,
        FaultAction::FailBeforeEffect,
    );
    let error = check_tencent_cos_create_only_writes(&store)
        .await
        .expect_err("the probe delete fails");
    assert!(
        matches!(error, TencentCosBucketCheckError::CleanupFailed { .. }),
        "{error:?}"
    );
}

/// Records the key of the first probe write and answers it with `first_put`. Delays deletes of
/// that key, so the test can write another process's probe before any cleanup.
struct FirstProbePutFault {
    first_put: FaultAction,
    probe_key: Mutex<Option<String>>,
}

impl FaultInjector for FirstProbePutFault {
    fn action(&self, operation: ObjectStoreOperation, key: &str) -> FaultAction {
        let mut probe_key = self.probe_key.lock().expect("lock");
        if operation == ObjectStoreOperation::Put && probe_key.is_none() {
            *probe_key = Some(key.to_owned());
            return self.first_put;
        }
        if operation == ObjectStoreOperation::Delete && probe_key.as_deref() == Some(key) {
            return FaultAction::Delay(Duration::from_secs(1));
        }
        FaultAction::Proceed
    }
}

#[tokio::test(start_paused = true)]
async fn a_probe_key_taken_by_another_process_keeps_its_object() {
    let error =
        check_keeping_another_process_probe(FaultAction::Delay(Duration::from_secs(1))).await;

    assert!(
        matches!(
            error,
            TencentCosBucketCheckError::InitialCreateRejected { .. }
        ),
        "{error:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_transient_first_write_keeps_another_process_probe_at_the_key() {
    let error = check_keeping_another_process_probe(FaultAction::FailBeforeEffect).await;

    assert!(
        matches!(error, TencentCosBucketCheckError::ObjectStore(_)),
        "{error:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_timed_out_first_write_keeps_another_process_probe_at_the_key() {
    let error = check_keeping_another_process_probe(FaultAction::Delay(
        STARTUP_SELF_CHECK_DEADLINE + Duration::from_secs(1),
    ))
    .await;

    assert!(
        matches!(error, TencentCosBucketCheckError::TimedOut { .. }),
        "{error:?}"
    );
}

/// Writes another process's probe at the key while the first probe write runs as `first_put`,
/// and asserts that the failed check leaves that probe.
///
/// Returns the check's error.
async fn check_keeping_another_process_probe(first_put: FaultAction) -> TencentCosBucketCheckError {
    let injector = Arc::new(FirstProbePutFault {
        first_put,
        probe_key: Mutex::new(None),
    });
    let store = Arc::new(InMemoryObjectStore::with_injector(
        Arc::clone(&injector) as _
    ));
    let check_store = Arc::clone(&store);
    let check =
        tokio::spawn(
            async move { check_tencent_cos_create_only_writes(check_store.as_ref()).await },
        );
    let probe_key = loop {
        if let Some(key) = injector.probe_key.lock().expect("lock").clone() {
            break key;
        }
        tokio::task::yield_now().await;
    };
    store
        .put(
            &probe_key,
            Bytes::from_static(b"another process"),
            WriteCondition::CreateOnly,
        )
        .await
        .expect("the other probe is written");

    let error = check
        .await
        .expect("the check task runs")
        .expect_err("the first write fails");

    let other_probe = store
        .get(&probe_key)
        .await
        .expect("the probe read succeeds")
        .expect("the other process's probe stays");
    assert_eq!(other_probe.bytes.as_ref(), b"another process");
    error
}
