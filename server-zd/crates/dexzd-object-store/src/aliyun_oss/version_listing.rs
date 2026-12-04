// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Listings by logical key: versions collapse into their newest, and deleted keys stay hidden.

use std::collections::BTreeMap;

use futures::StreamExt;
use futures::stream::FuturesOrdered;

use crate::aliyun_oss::version_discovery::NewestVersionLocator;
use crate::aliyun_oss::version_keys::{
    is_reserved_physical_key, may_list_versioned_keys, versioned_logical_key,
};
use crate::aliyun_oss::version_reads::head_versioned;
use crate::{
    ObjectListing, ObjectMetadata, ObjectStore, ObjectStoreError, ObjectStoreErrorKind,
    ObjectStoreOperation, ObjectStoreResult, is_mutable_object_key,
};

/// Keys read per inner listing request.
const PHYSICAL_PAGE_KEYS: u32 = 1000;

/// Newest-version reads one listing keeps in flight: tens of keys take a few round trips,
/// without request bursts.
const MAX_CONCURRENT_NEWEST_VERSION_READS: usize = 16;

/// One logical key found in a physical listing.
enum ListedKey {
    /// A plain object, with its metadata.
    Plain(ObjectMetadata),
    /// A mutable object key with at least one version; its newest version is read later.
    Versioned,
}

/// Lists logical keys; a prefix that may hold versioned keys reads all its later objects per page.
pub(super) async fn list_logical_keys(
    locator: &NewestVersionLocator,
    prefix: &str,
    start_after: Option<&str>,
    max_keys: u32,
) -> ObjectStoreResult<ObjectListing> {
    if !(1..=1000).contains(&max_keys) {
        return Err(ObjectStoreError::new(
            ObjectStoreOperation::List,
            prefix,
            ObjectStoreErrorKind::Permanent,
            "max_keys must be 1..=1000",
        ));
    }
    let inner = locator.inner();
    if !may_list_versioned_keys(prefix) {
        return inner.list(prefix, start_after, max_keys).await;
    }
    let listed_keys = list_physical_keys(inner, prefix, start_after).await?;
    read_visible_page(locator, listed_keys, max_keys as usize).await
}

/// Returns the first `max_keys` visible keys in key order, reading newest versions concurrently.
///
/// It reads a key only while fewer than `max_keys + 1` keys may be visible, as a sequential
/// read would. The first error in key order ends the listing.
async fn read_visible_page(
    locator: &NewestVersionLocator,
    listed_keys: BTreeMap<String, ListedKey>,
    max_keys: usize,
) -> ObjectStoreResult<ObjectListing> {
    let mut unread_keys = listed_keys.into_iter();
    let mut reads = FuturesOrdered::new();
    let mut objects = Vec::new();
    loop {
        while reads.len() < MAX_CONCURRENT_NEWEST_VERSION_READS
            && objects.len() + reads.len() <= max_keys
        {
            let Some((logical_key, listed_key)) = unread_keys.next() else {
                break;
            };
            reads.push_back(read_listed_key(locator, logical_key, listed_key));
        }
        let Some(read) = reads.next().await else {
            return Ok(ObjectListing {
                objects,
                next_start_after: None,
            });
        };
        let Some(metadata) = read? else {
            continue;
        };
        if objects.len() == max_keys {
            let next_start_after = objects.last().map(|object| object.key.clone());
            return Ok(ObjectListing {
                objects,
                next_start_after,
            });
        }
        objects.push(metadata);
    }
}

/// Returns the metadata of one listed key, or `None` when it is deleted or has no version.
async fn read_listed_key(
    locator: &NewestVersionLocator,
    logical_key: String,
    listed_key: ListedKey,
) -> ObjectStoreResult<Option<ObjectMetadata>> {
    match listed_key {
        ListedKey::Plain(metadata) => Ok(Some(metadata)),
        ListedKey::Versioned => {
            head_versioned(locator, ObjectStoreOperation::List, &logical_key).await
        }
    }
}

/// Reads every physical object under `prefix` after `start_after`; `K.v/...` sorts after `K`.
async fn list_physical_keys(
    inner: &dyn ObjectStore,
    prefix: &str,
    start_after: Option<&str>,
) -> ObjectStoreResult<BTreeMap<String, ListedKey>> {
    let mut listed_keys = BTreeMap::new();
    let mut physical_start_after = start_after.map(str::to_owned);
    loop {
        let page = inner
            .list(prefix, physical_start_after.as_deref(), PHYSICAL_PAGE_KEYS)
            .await?;
        for object in page.objects {
            let is_after_start = |key: &str| start_after.is_none_or(|start| key > start);
            if let Some(logical_key) = versioned_logical_key(&object.key) {
                if logical_key.starts_with(prefix) && is_after_start(logical_key) {
                    listed_keys
                        .entry(logical_key.to_owned())
                        .or_insert(ListedKey::Versioned);
                }
            } else if !is_mutable_object_key(&object.key) && !is_reserved_physical_key(&object.key)
            {
                // Objects stored at a mutable key itself are invisible, as they are to reads.
                listed_keys.insert(object.key.clone(), ListedKey::Plain(object));
            }
        }
        match page.next_start_after {
            Some(next) => physical_start_after = Some(next),
            None => return Ok(listed_keys),
        }
    }
}
