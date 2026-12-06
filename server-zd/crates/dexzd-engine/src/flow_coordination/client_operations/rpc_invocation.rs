// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! InvokeRPC: read-only, non-transactional, and transactional paths (plan 9.4).

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use dexzd_apply::{ApplyContext, FlowStateReader};
use dexzd_keyspace::row_keys::{RequestKind, channel_name_prefix, request_dedup_key};
use dexzd_keyspace::{ColumnFamily, RunId, RunTable, TenantId};
use dexzd_protocol::dex::{
    ChannelInfo, ChannelMessage, ChannelValues, Context, ErrorSubStatus, FlowStatus,
    InvokeRpcRequest, InvokeRpcResponse, InvokeWorkerRpcRequest, InvokeWorkerRpcResponse, Kv,
};
use dexzd_protocol::dexzd::v1::{
    AttributeRecord, ChannelMessageRecord, ChannelMetaRecord, RequestDedupRecord,
    RpcCommittedCommand, command_reply, flow_command,
};
use dexzd_request_validation::{
    ClientRequest, WorkerResponse, validate_client_request, validate_worker_response,
};
use dexzd_worker_dispatch::DispatchHandOutRecord;
use prost::Message;
use tokio::time::Instant;

use crate::flow_coordination::client_operations::hard_delete_uploads::hard_delete_references;
use crate::flow_coordination::client_operations::rpc_requests::{
    RpcRequestAdmission, RpcRequestGuard,
};
use crate::flow_coordination::client_operations::unstamped_flow_command;
use crate::flow_coordination::read_operations::state_rows::{
    ResolvedRun, WireValue, decode_row, hydrate_value_reference, load_complete_value, read_run,
    response_value, scan_run_rows,
};
use crate::flow_coordination::registry::TransactionalRpcAdmission;
use crate::flow_coordination::rpc_locks::abandoned_rpc_conflict;
use crate::flow_coordination::{
    FlowAddress, FlowCoordinationError, FlowCoordinatorRegistry, RpcInvokeError,
    WorkerRpcInvocation, WorkerRpcResult, grpc_code,
};

// Commit outcomes may be unknown at this bound; it is independent of the Worker's RPC timeout.
const RPC_COMMIT_PROCESSING_BUDGET: Duration = Duration::from_secs(60);

/// Caller bounds before dispatch; engine waits apply them only after a locked RPC queued.
#[derive(Clone, Copy, Default)]
struct RpcLockWaitLimits<'a> {
    /// When the caller that started the call must get an answer; `None` sets no caller bound.
    caller_answer_by: Option<Instant>,
    /// The starting caller's transport cutoff; Worker dispatch hands out nothing after it.
    caller_hand_out_by: Option<Instant>,
    /// The shared call whose callers may all leave before dispatch.
    callers: Option<&'a RpcRequestGuard>,
    /// Whether the call queued behind a held key; only then do the bounds apply after the grant.
    has_waited: bool,
}

impl RpcLockWaitLimits<'_> {
    /// Runs `preparation`; for a call that queued, only until the caller deadline or every caller leaves.
    ///
    /// Returns the preparation's result, or a lock conflict when no caller can receive the reply.
    async fn until_no_caller_waits<T>(
        &self,
        preparation: impl Future<Output = Result<T, FlowCoordinationError>>,
    ) -> Result<T, FlowCoordinationError> {
        let Some(callers) = self.callers.filter(|_| self.has_waited) else {
            return preparation.await;
        };
        let caller_deadline = async {
            match self.caller_answer_by {
                Some(answer_by) => tokio::time::sleep_until(answer_by).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            result = preparation => result,
            () = callers.all_callers_left() => Err(abandoned_rpc_conflict("every caller left")),
            () = caller_deadline => Err(abandoned_rpc_conflict("the caller deadline passed")),
        }
    }

    /// Returns a lock conflict for a call that queued unless a caller still waits within its deadline.
    fn confirm_a_caller_waits(&self) -> Result<(), FlowCoordinationError> {
        let Some(callers) = self.callers.filter(|_| self.has_waited) else {
            return Ok(());
        };
        if self
            .caller_answer_by
            .is_some_and(|answer_by| Instant::now() >= answer_by)
        {
            return Err(abandoned_rpc_conflict("the caller deadline passed"));
        }
        if !callers.has_callers() {
            return Err(abandoned_rpc_conflict("every caller left"));
        }
        Ok(())
    }
}

/// An RPC snapshot whose hard-delete Attribute values are still to be read.
struct RpcSnapshot {
    run: ResolvedRun,
    worker_request: InvokeWorkerRpcRequest,
    hard_delete_attributes: Vec<(usize, dexzd_protocol::dexzd::v1::HardDeleteObjectReference)>,
}

impl FlowCoordinatorRegistry {
    /// Invokes an RPC handler on a Worker against a committed snapshot and commits its effects.
    ///
    /// A read-only RPC (no locks, not transactional, no effects) is never logged. Lock keys are
    /// taken for the whole call; contention past the lock wait bound fails with `ABORTED`. A transactional RPC fails
    /// with `FAILED_PRECONDITION` while a natural close waits for the Attribute Sync outbox.
    /// Any RPC whose commit publishes to a Channel fails the same way during that wait.
    ///
    /// A transactional or locking RPC replays its recorded request ID, else fails `NOT_FOUND` on a closed run.
    pub async fn invoke_rpc(
        &self,
        tenant_id: TenantId,
        request: InvokeRpcRequest,
    ) -> Result<InvokeRpcResponse, FlowCoordinationError> {
        self.invoke_rpc_with_caller_deadline(tenant_id, request, None)
            .await
    }

    /// Invokes an RPC like [`Self::invoke_rpc`], bounding a locked RPC's waits by its callers.
    ///
    /// The lock wait bounds only lock acquisition, and `caller_answer_by` also ends a contended
    /// wait. Once a locked RPC has queued for a lock, it reaches a Worker only while a caller
    /// remains and before `caller_answer_by`, through the waits after the grant; otherwise it
    /// fails with `ABORTED`. A locked RPC that took free locks waits as without this bound.
    /// `None` sets no caller deadline.
    /// A same-ID joiner never resets the first caller's bound. A dispatched RPC runs under its
    /// Worker timeout. The lock wait cap applies only to a locked call that starts executing.
    /// Worker dispatch also stops at `caller_answer_by`; see
    /// [`Self::invoke_rpc_with_caller_deadlines`].
    pub async fn invoke_rpc_with_caller_deadline(
        &self,
        tenant_id: TenantId,
        request: InvokeRpcRequest,
        caller_answer_by: Option<Instant>,
    ) -> Result<InvokeRpcResponse, FlowCoordinationError> {
        self.invoke_rpc_with_caller_deadlines(
            tenant_id,
            request,
            caller_answer_by,
            caller_answer_by,
        )
        .await
    }

    /// Invokes an RPC like [`Self::invoke_rpc_with_caller_deadline`], with a separate bound for
    /// Worker dispatch.
    ///
    /// Any RPC, with or without locks, is enqueued for a Worker only before `caller_hand_out_by`
    /// and while a caller remains. The cutoff and the departure of every caller stop any further
    /// enqueue, including a re-enqueue after a Worker declined or was lost. The wait for a Worker
    /// then fails with `DEADLINE_EXCEEDED`, or with `UNAVAILABLE` once every caller left. The
    /// failure detail says whether an earlier enqueue may have run the handler, such as one to a
    /// Worker lost before any output. `caller_hand_out_by` is the transport cutoff, later than
    /// `caller_answer_by`. A same-ID caller arriving after every caller left waits for that call
    /// to end. It gets that call's result when a Worker may have run the handler, and otherwise
    /// is admitted to run the RPC anew.
    pub async fn invoke_rpc_with_caller_deadlines(
        &self,
        tenant_id: TenantId,
        request: InvokeRpcRequest,
        caller_answer_by: Option<Instant>,
        caller_hand_out_by: Option<Instant>,
    ) -> Result<InvokeRpcResponse, FlowCoordinationError> {
        validate_client_request(
            ClientRequest::InvokeRpc(&request),
            &self.inner.config.validation,
        )?;
        self.check_running()?;
        let flow = FlowAddress::new(tenant_id, request.flow_id.clone());
        let is_transactional = request.is_transactional || !request.lock_attribute_keys.is_empty();
        let run_id = {
            let committed = self.inner.dependencies.committer.committed_view()?;
            let run = read_run(
                committed.as_ref(),
                self.flow_context(&flow),
                &flow,
                &request.run_id,
            )?;
            if is_transactional
                && let Some(response) = replay_recorded_rpc(
                    committed.as_ref(),
                    self.flow_context(&flow),
                    run.run_id,
                    &request,
                )?
            {
                return Ok(response);
            }
            run.run_id
        };
        if !is_transactional {
            // Dropping this call cancels its dispatch, so only the caller deadline goes along.
            let limits = RpcLockWaitLimits {
                caller_answer_by,
                caller_hand_out_by,
                ..RpcLockWaitLimits::default()
            };
            return self
                .invoke_rpc_once(flow, run_id, request, is_transactional, limits)
                .await;
        }
        let (mut caller, guard) = loop {
            let admission =
                self.inner
                    .rpc_requests
                    .join_or_insert(&flow, run_id, &request.request_id);
            match admission {
                Ok(RpcRequestAdmission::Waiting { caller, guard }) => break (caller, guard),
                Ok(RpcRequestAdmission::PreviousCallLeaving(leaving)) => {
                    if let Some(result) = leaving.wait_until_left().await {
                        return result;
                    }
                }
                Err(error) => {
                    // A commit can land between the snapshot and a rejected admission.
                    let committed = self.inner.dependencies.committer.committed_view()?;
                    if let Some(response) = replay_recorded_rpc(
                        committed.as_ref(),
                        self.flow_context(&flow),
                        run_id,
                        &request,
                    )? {
                        return Ok(response);
                    }
                    return Err(error);
                }
            }
        };
        if let Some(guard) = guard {
            // The starter's deadline bounds the shared wait; a joiner never extends it
            // and retries by request ID.
            let task = tokio::spawn(self.clone().run_shared_rpc(
                flow,
                run_id,
                request,
                guard,
                (caller_answer_by, caller_hand_out_by),
            ));
            // The registry tracks this task; individual callers own only their result subscriptions.
            drop(task);
        }
        caller.wait_for_result().await
    }

    async fn run_shared_rpc(
        self,
        flow: FlowAddress,
        run_id: RunId,
        request: InvokeRpcRequest,
        guard: RpcRequestGuard,
        (caller_answer_by, caller_hand_out_by): (Option<Instant>, Option<Instant>),
    ) {
        let halted = self.halted();
        let limits = RpcLockWaitLimits {
            caller_answer_by,
            caller_hand_out_by,
            callers: Some(&guard),
            has_waited: false,
        };
        let operation = self.invoke_rpc_once(flow, run_id, request, true, limits);
        let result = tokio::select! {
            biased;
            () = self.inner.rpc_requests.stopped.cancelled() => Err(FlowCoordinationError::NodeStopping {
                detail: "node stopped while an RPC was in flight".to_owned(),
            }),
            result = operation => result,
            () = halted.cancelled() => Err(self.check_running().expect_err("halted")),
        };
        guard.finish(result);
    }

    async fn invoke_rpc_once(
        &self,
        flow: FlowAddress,
        run_id: RunId,
        request: InvokeRpcRequest,
        is_transactional: bool,
        limits: RpcLockWaitLimits<'_>,
    ) -> Result<InvokeRpcResponse, FlowCoordinationError> {
        self.check_running()?;
        let context = self.flow_context(&flow);
        let lease = self.lease(&flow);
        let mut lock_keys = request.lock_attribute_keys.clone();
        lock_keys.sort();
        lock_keys.dedup();
        if is_transactional {
            let committed = self.inner.dependencies.committer.committed_view()?;
            let run = read_run(committed.as_ref(), context, &flow, &run_id.to_string())?;
            if let Some(response) =
                admit_transactional_rpc_run(committed.as_ref(), context, &flow, &run, &request)?
            {
                return Ok(response);
            }
        }
        // Worker dispatch hands out every RPC only while its callers wait.
        let caller_hand_out_by = limits.caller_hand_out_by;
        let shared_call = limits.callers;
        let caller_gate = shared_call.map(RpcRequestGuard::dispatch_caller_gate);
        // Only a locked RPC that queues for a lock is bounded by its callers before dispatch.
        let mut limits = if lock_keys.is_empty() {
            RpcLockWaitLimits::default()
        } else {
            limits
        };
        let lock_guard = if lock_keys.is_empty() {
            None
        } else {
            self.validate_rpc_lock_wait(&request)?;
            let deadline = self.rpc_lock_wait_deadline(&request, limits.caller_answer_by);
            let guard = self
                .acquire_rpc_locks(lease, run_id, lock_keys, deadline, limits.callers)
                .await?;
            limits.has_waited = guard.has_waited();
            Some(guard)
        };
        // The Go Server rejects these workflow updates during cleanup, and waits for admitted ones.
        let rpc_admission = if is_transactional {
            let admission = self.admit_transactional_rpc(&flow, run_id, |committed| {
                replay_recorded_rpc(committed, context, run_id, &request)?
                    .ok_or_else(|| FlowCoordinationError::flow_not_found(&flow.flow_id))
            })?;
            match admission {
                TransactionalRpcAdmission::Admitted(guard) => Some(guard),
                TransactionalRpcAdmission::Replayed(response) => return Ok(response),
            }
        } else {
            None
        };
        if lock_guard.is_some() {
            // Writes proposed before the locks were taken must be in the snapshot (plan 8.3, L2).
            limits
                .until_no_caller_waits(self.sync_barrier(&flow))
                .await?;
        }
        let is_hydrating = self.inner.config.hydrate_value_references;
        let snapshot = {
            let committed = self.inner.dependencies.committer.committed_view()?;
            if lock_guard.is_some() {
                // A StopFlow may commit while the RPC waits for its locks and the sync barrier.
                let run = read_run(committed.as_ref(), context, &flow, &run_id.to_string())?;
                if let Some(response) =
                    admit_transactional_rpc_run(committed.as_ref(), context, &flow, &run, &request)?
                {
                    return Ok(response);
                }
            }
            build_rpc_snapshot(
                committed.as_ref(),
                context,
                &flow,
                &run_id.to_string(),
                &request,
                is_hydrating,
            )?
        };
        let run = snapshot.run.clone();
        let worker_request = limits
            .until_no_caller_waits(self.complete_rpc_snapshot(&flow, snapshot))
            .await?;
        if worker_request.encoded_len() > self.inner.config.max_worker_rpc_request_bytes {
            return Err(FlowCoordinationError::rejected(
                grpc_code::RESOURCE_EXHAUSTED,
                ErrorSubStatus::Uncategorized,
                format!(
                    "RPC Worker request exceeds the {}-byte gRPC message limit",
                    self.inner.config.max_worker_rpc_request_bytes
                ),
            ));
        }
        limits.confirm_a_caller_waits()?;
        let deadline = tokio::time::Instant::now() + self.rpc_worker_timeout(&request);
        let hand_out_record =
            shared_call.map_or_else(DispatchHandOutRecord::new, RpcRequestGuard::hand_out_record);
        let call = self
            .inner
            .dependencies
            .rpc_invoker
            .invoke_worker_rpc(WorkerRpcInvocation {
                partition: self
                    .inner
                    .dependencies
                    .hasher
                    .partition_of_flow(flow.tenant_id, &flow.flow_id),
                flow: flow.clone(),
                run_id: run.run_id,
                flow_type: run.record.flow_type.clone(),
                task_queue: dexzd_apply::run_task_queue(&run.record).to_owned(),
                sticky_app_worker_id: run.record.sticky_app_worker_id.clone(),
                request: worker_request,
                deadline,
                caller_hand_out_by,
                caller_gate,
                hand_out_record: hand_out_record.clone(),
            });
        // A stalled invoker must not hold the RPC locks past the deadline (plan 8.3).
        let result = tokio::time::timeout_at(deadline, call)
            .await
            .unwrap_or(Err(RpcInvokeError::DeadlineExceeded));
        // The call is dropped, so its dispatch is cancelled and records no further hand-out.
        let is_handed_out = hand_out_record.is_handed_out();
        let result = result.map_err(|error| rpc_invoke_error(error, is_handed_out))?;
        validate_worker_response(
            WorkerResponse::Rpc(Some(&result.response)),
            &self.inner.config.validation,
        )
        .map_err(|error| {
            FlowCoordinationError::rejected(
                if error.sub_status == ErrorSubStatus::IndexedKeywordTooLong {
                    grpc_code::INVALID_ARGUMENT
                } else {
                    grpc_code::INTERNAL
                },
                error.sub_status,
                error.message,
            )
        })?;
        if !is_transactional && !has_rpc_effects(&result.response) {
            let mut output = result.response.output;
            if is_hydrating && let Some(output) = output.as_mut() {
                let committed = self.inner.dependencies.committer.committed_view()?;
                if !hydrate_value_reference(committed.as_ref(), context.flow_hash, run_id, output)?
                {
                    return Err(FlowCoordinationError::rejected(
                        grpc_code::FAILED_PRECONDITION,
                        ErrorSubStatus::WorkerApiError,
                        "worker RPC output is a value reference that names no value of this run",
                    ));
                }
            }
            return Ok(InvokeRpcResponse { output });
        }
        let commit = self.commit_rpc(&flow, &run, request, result, is_transactional);
        let output = if is_transactional {
            tokio::time::timeout(RPC_COMMIT_PROCESSING_BUDGET, commit)
                .await
                .unwrap_or_else(|_| {
                    Err(FlowCoordinationError::Unavailable {
                        detail: "RPC commit processing exceeded its server budget; the outcome is unknown and retrying may run the RPC again".to_owned(),
                    })
                })
        } else {
            commit.await
        };
        drop(lock_guard);
        drop(rpc_admission);
        output
    }

    /// Rejects a lock wait longer than the effective handler timeout.
    fn validate_rpc_lock_wait(
        &self,
        request: &InvokeRpcRequest,
    ) -> Result<(), FlowCoordinationError> {
        let Some(lock_wait_millis) = request.lock_wait_millis else {
            return Ok(());
        };
        let handler_timeout = self.rpc_worker_timeout(request);
        if Duration::from_millis(u64::from(lock_wait_millis)) <= handler_timeout {
            return Ok(());
        }
        Err(FlowCoordinationError::rejected(
            grpc_code::INVALID_ARGUMENT,
            ErrorSubStatus::Uncategorized,
            format!(
                "RPC lock wait of {lock_wait_millis} ms exceeds the RPC handler timeout of {} ms",
                handler_timeout.as_millis()
            ),
        ))
    }

    /// Returns when a contended lock wait ends: the earlier of the RPC's lock wait and
    /// `caller_answer_by`, or the lock wait alone when `caller_answer_by` is `None`.
    /// A free lock is taken at once, even past this instant.
    fn rpc_lock_wait_deadline(
        &self,
        request: &InvokeRpcRequest,
        caller_answer_by: Option<Instant>,
    ) -> Instant {
        let lock_wait = request.lock_wait_millis.map_or_else(
            || self.rpc_worker_timeout(request) / 2,
            |millis| Duration::from_millis(u64::from(millis)),
        );
        let deadline = Instant::now() + lock_wait;
        caller_answer_by.map_or(deadline, |answer_by| deadline.min(answer_by))
    }

    fn rpc_worker_timeout(&self, request: &InvokeRpcRequest) -> Duration {
        if request.timeout_seconds > 0 {
            std::time::Duration::from_secs(u64::from(request.timeout_seconds.unsigned_abs()))
        } else {
            self.inner.config.rpc_default_timeout
        }
    }

    async fn complete_rpc_snapshot(
        &self,
        flow: &FlowAddress,
        snapshot: RpcSnapshot,
    ) -> Result<InvokeWorkerRpcRequest, FlowCoordinationError> {
        let RpcSnapshot {
            run,
            mut worker_request,
            hard_delete_attributes,
        } = snapshot;
        for (index, object) in hard_delete_attributes {
            let value = self
                .read_hard_delete_attribute(
                    flow,
                    run.run_id,
                    &worker_request.attributes[index].key,
                    object,
                )
                .await?;
            worker_request.attributes[index].value = value;
        }
        worker_request
            .attributes
            .retain(|attribute| attribute.value.is_some());
        Ok(worker_request)
    }

    async fn commit_rpc(
        &self,
        flow: &FlowAddress,
        run: &ResolvedRun,
        mut request: InvokeRpcRequest,
        result: WorkerRpcResult,
        is_transactional: bool,
    ) -> Result<InvokeRpcResponse, FlowCoordinationError> {
        // The lock wait is transient admission state and is never needed for replay.
        request.lock_wait_millis = None;
        let mut response = result.response;
        // Apply cannot mint IDs, so every publication gets a new one, as Go's AssignIDs does.
        for message in &mut response.publish_to_channel {
            message.message_id = self
                .inner
                .dependencies
                .id_source
                .channel_message_id()
                .to_string();
        }
        let uploads = self
            .upload_hard_delete_values(flow, run.run_id, &mut response.upsert_attributes)
            .await?;
        let mut command = unstamped_flow_command(
            flow,
            Some(run.run_id),
            flow_command::Command::RpcCommitted(RpcCommittedCommand {
                request: Some(request),
                response: Some(response),
                app_worker_id: result.app_worker_id,
                hard_delete_objects: hard_delete_references(uploads.as_ref()),
                request_fingerprint: Vec::new(),
                pull_routing: result.pull_routing,
                is_transactional,
                should_reject_publication_during_pending_close: true,
            }),
        );
        if is_transactional {
            // Apply rejects the commit when time travel replaced the attempt the snapshot read.
            command.expected_run_attempt = run.record.current_attempt;
        }
        let reply = self
            .propose_client_command_with_uploads(flow, uploads, |scope| {
                scope.is_admitted_rpc_commit = is_transactional;
                Ok(command.clone())
            })
            .await?;
        let command_reply::Reply::Rpc(rpc_reply) = reply else {
            return Err(FlowCoordinationError::Internal {
                detail: format!("apply returned an unexpected reply for an RPC: {reply:?}"),
            });
        };
        let Some(stored_output) = rpc_reply.output else {
            return Ok(InvokeRpcResponse { output: None });
        };
        let context = self.flow_context(flow);
        let committed = self.inner.dependencies.committer.committed_view()?;
        let output = load_complete_value(
            committed.as_ref(),
            context.flow_hash,
            run.run_id,
            &stored_output,
        )?;
        Ok(InvokeRpcResponse { output })
    }
}

fn admit_transactional_rpc_run(
    state: &dyn FlowStateReader,
    context: ApplyContext,
    flow: &FlowAddress,
    run: &ResolvedRun,
    request: &InvokeRpcRequest,
) -> Result<Option<InvokeRpcResponse>, FlowCoordinationError> {
    if let Some(response) = replay_recorded_rpc(state, context, run.run_id, request)? {
        return Ok(Some(response));
    }
    if run.record.status != FlowStatus::Running as i32 {
        return Err(FlowCoordinationError::flow_not_found(&flow.flow_id));
    }
    Ok(None)
}

fn replay_recorded_rpc(
    state: &dyn FlowStateReader,
    context: ApplyContext,
    run_id: RunId,
    request: &InvokeRpcRequest,
) -> Result<Option<InvokeRpcResponse>, FlowCoordinationError> {
    let key = request_dedup_key(
        context.flow_hash,
        run_id,
        RequestKind::InvokeRpc,
        &request.request_id,
    );
    let recorded: Option<RequestDedupRecord> =
        decode_row(state, ColumnFamily::Flow, &key, "RPC request dedup")?;
    let Some(recorded) = recorded else {
        return Ok(None);
    };
    match recorded.reply.and_then(|reply| reply.reply) {
        Some(command_reply::Reply::Rpc(reply)) => {
            let output = match reply.output {
                Some(stored) => load_complete_value(state, context.flow_hash, run_id, &stored)?,
                None => None,
            };
            Ok(Some(InvokeRpcResponse { output }))
        }
        Some(command_reply::Reply::Error(error)) => Err(FlowCoordinationError::from_reply(&error)),
        other => Err(FlowCoordinationError::Internal {
            detail: format!("RPC dedup entry has an unexpected reply: {other:?}"),
        }),
    }
}

/// Reads the run's Attributes and Channels into the Worker request, with complete values when
/// `is_hydrating`.
///
/// Returns `INVALID_ARGUMENT` when hydrating and the RPC input is a value reference that names no
/// value of the run.
fn build_rpc_snapshot(
    state: &dyn FlowStateReader,
    context: ApplyContext,
    flow: &FlowAddress,
    run_id: &str,
    request: &InvokeRpcRequest,
    is_hydrating: bool,
) -> Result<RpcSnapshot, FlowCoordinationError> {
    let run = read_run(state, context, flow, run_id)?;
    let run_id = run.run_id;
    let mut input = request.input.clone();
    if is_hydrating
        && let Some(input) = input.as_mut()
        && !hydrate_value_reference(state, context.flow_hash, run_id, input)?
    {
        return Err(FlowCoordinationError::invalid_argument(
            "RPC input is a value reference that names no value of this run",
        ));
    }
    let attribute_selections = sorted_unique(&request.load_attribute_map_instances);
    let channel_names = sorted_unique(&request.load_channel_names);
    let channel_selections = sorted_unique(&request.load_channel_map_instances);

    let mut attributes = Vec::new();
    let mut hard_delete_attributes = Vec::new();
    let rows: Vec<(Vec<u8>, AttributeRecord)> =
        scan_run_rows(state, context.flow_hash, run_id, RunTable::Attribute, &[])?;
    for (suffix, record) in rows {
        let key = String::from_utf8(suffix)
            .map_err(|error| FlowCoordinationError::corrupt_row("Attribute key", error))?;
        if !is_selected(&key, &attribute_selections) {
            continue;
        }
        let Some(stored) = record.value.as_ref() else {
            continue;
        };
        let Some(value) = response_value(state, context.flow_hash, run_id, stored, is_hydrating)?
        else {
            continue;
        };
        match value {
            WireValue::Value(value) => attributes.push(Kv {
                key,
                value: Some(value),
            }),
            WireValue::HardDeleteObject(object) => {
                hard_delete_attributes.push((attributes.len(), object));
                attributes.push(Kv { key, value: None });
            }
        }
    }

    let mut channel_infos = BTreeMap::new();
    let mut loaded_channel_messages = BTreeMap::new();
    let metas: Vec<(Vec<u8>, ChannelMetaRecord)> =
        scan_run_rows(state, context.flow_hash, run_id, RunTable::ChannelMeta, &[])?;
    let mut nonempty_channels = BTreeSet::new();
    for (suffix, meta) in metas {
        let channel_name = String::from_utf8(suffix)
            .map_err(|error| FlowCoordinationError::corrupt_row("Channel name", error))?;
        if meta.pending_count == 0 {
            continue;
        }
        channel_infos.insert(
            channel_name.clone(),
            ChannelInfo {
                size: i32::try_from(meta.pending_count).unwrap_or(i32::MAX),
            },
        );
        nonempty_channels.insert(channel_name);
    }
    let mut loaded_channels: BTreeSet<String> = channel_names.iter().cloned().collect();
    for selection in &channel_selections {
        if selection.ends_with('/') {
            loaded_channels.extend(
                nonempty_channels
                    .iter()
                    .filter(|name| name.starts_with(selection.as_str()))
                    .cloned(),
            );
        } else {
            loaded_channels.insert(selection.clone());
        }
    }
    for channel_name in loaded_channels {
        let messages = read_channel_messages(state, context, run_id, &channel_name, is_hydrating)?;
        loaded_channel_messages.insert(channel_name, ChannelValues { messages });
    }

    let worker_request = InvokeWorkerRpcRequest {
        context: Some(Context {
            flow_id: flow.flow_id.clone(),
            run_id: run_id.to_string(),
            flow_started_timestamp: run.record.started_at_micros.div_euclid(1_000_000),
            ..Context::default()
        }),
        flow_type: run.record.flow_type.clone(),
        rpc_name: request.rpc_name.clone(),
        input,
        attributes,
        channel_infos,
        loaded_channel_messages,
        loaded_attribute_map_instances: attribute_selections,
        loaded_channel_names: channel_names,
        loaded_channel_map_instances: channel_selections,
    };
    Ok(RpcSnapshot {
        run,
        worker_request,
        hard_delete_attributes,
    })
}

fn read_channel_messages(
    state: &dyn FlowStateReader,
    context: ApplyContext,
    run_id: RunId,
    channel_name: &str,
    is_hydrating: bool,
) -> Result<Vec<ChannelMessage>, FlowCoordinationError> {
    let suffix_prefix = channel_name_prefix(channel_name);
    let rows: Vec<(Vec<u8>, ChannelMessageRecord)> = scan_run_rows(
        state,
        context.flow_hash,
        run_id,
        RunTable::ChannelMessage,
        &suffix_prefix,
    )?;
    let mut messages = Vec::with_capacity(rows.len());
    for (_, record) in rows {
        let value = match record.value.as_ref() {
            Some(stored) => response_value(state, context.flow_hash, run_id, stored, is_hydrating)?,
            None => None,
        };
        messages.push(ChannelMessage {
            value: match value {
                Some(WireValue::Value(value)) => Some(value),
                Some(WireValue::HardDeleteObject(_)) | None => None,
            },
            channel_name: record.channel_name,
            message_id: record.message_id,
        });
    }
    Ok(messages)
}

/// Ordinary Attributes are always loaded; AttributeMap instances only when selected exactly
/// or by a `definition/` prefix (plan 9.3).
fn is_selected(key: &str, selections: &[String]) -> bool {
    if !key.contains('/') {
        return true;
    }
    selections.iter().any(|selection| {
        if selection.ends_with('/') {
            key.starts_with(selection.as_str())
        } else {
            key == selection
        }
    })
}

fn sorted_unique(values: &[String]) -> Vec<String> {
    let set: BTreeSet<&String> = values.iter().collect();
    set.into_iter().cloned().collect()
}

fn has_rpc_effects(response: &InvokeWorkerRpcResponse) -> bool {
    let has_step_decision = response.step_decision.as_ref().is_some_and(|decision| {
        !decision.next_steps.is_empty() || !decision.cancel_step_types.is_empty()
    });
    has_step_decision
        || !response.upsert_attributes.is_empty()
        || !response.record_events.is_empty()
        || !response.delete_from_channel.is_empty()
        || !response.publish_to_channel.is_empty()
        || response
            .action_permission_mappings
            .as_ref()
            .is_some_and(|mappings| !mappings.mappings.is_empty())
}

/// Maps a failed Worker RPC call to the caller's error.
///
/// Returns the Worker's own error unchanged. Any other Worker dispatch failure keeps its status
/// code, and its detail ends with what the hand-out record proves: that no Worker ran the
/// handler, or, when a Worker may have (`is_handed_out`), that the outcome is unknown.
fn rpc_invoke_error(error: RpcInvokeError, is_handed_out: bool) -> FlowCoordinationError {
    let (code, detail) = match error {
        RpcInvokeError::WorkerError { response } => {
            return FlowCoordinationError::WorkerRpcFailed {
                worker_error: response,
            };
        }
        RpcInvokeError::NoWorkerAvailable { detail }
        | RpcInvokeError::WorkerDisconnected { detail } => (grpc_code::UNAVAILABLE, detail),
        RpcInvokeError::UnknownRpc { detail } => (grpc_code::FAILED_PRECONDITION, detail),
        RpcInvokeError::DeadlineExceeded => (
            grpc_code::DEADLINE_EXCEEDED,
            "worker RPC deadline exceeded".to_owned(),
        ),
        RpcInvokeError::CallerDeadlineExceeded => (
            grpc_code::DEADLINE_EXCEEDED,
            "the caller deadline passed while the RPC waited for a Worker".to_owned(),
        ),
        RpcInvokeError::CallersLeft => (
            grpc_code::UNAVAILABLE,
            "every caller left while the RPC waited for a Worker".to_owned(),
        ),
    };
    let proven = if is_handed_out {
        HANDED_OUT_OUTCOME_DETAIL
    } else {
        NOT_HANDED_OUT_DETAIL
    };
    let detail = format!("{detail}; {proven}");
    if code == grpc_code::UNAVAILABLE {
        FlowCoordinationError::Unavailable { detail }
    } else {
        FlowCoordinationError::rejected(code, ErrorSubStatus::Uncategorized, detail)
    }
}

const HANDED_OUT_OUTCOME_DETAIL: &str =
    "a Worker may have run the RPC handler, so the outcome is unknown";
const NOT_HANDED_OUT_DETAIL: &str = "no Worker ran the RPC handler";
