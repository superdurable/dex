// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Listings by logical key: versions collapse into their newest, and deleted keys stay hidden.

use std::collections::BTreeMap;
use std::sync::Mutex;

use futures::StreamExt;
use futures::stream::FuturesOrdered;

use crate::aliyun_oss::version_discovery::{NewestVersionLocator, VersionDiscovery};
use crate::aliyun_oss::version_keys::{
    is_reserved_physical_key, may_list_versioned_keys, versioned_logical_key,
};
use crate::aliyun_oss::version_reads::{
    VersionReadExtent, head_versioned, is_same_listed_object, read_newest_listed_version_object,
    visible_metadata,
};
use crate::{
    ObjectListing, ObjectMetadata, ObjectStore, ObjectStoreError, ObjectStoreErrorKind,
    ObjectStoreOperation, ObjectStoreResult, is_mutable_object_key,
};

/// Keys read per inner listing request.
const PHYSICAL_PAGE_KEYS: u32 = 1000;

/// Newest-version reads one listing keeps in flight: tens of keys take a few round trips,
/// without request bursts.
const MAX_CONCURRENT_NEWEST_VERSION_READS: usize = 16;

/// Keys whose listed newest version a process remembers; 4096 entries take about 3 MiB.
const MAX_REMEMBERED_LISTED_VERSIONS: usize = 4096;

/// One logical key found in a physical listing.
enum ListedKey {
    /// A plain object, with its metadata.
    Plain(ObjectMetadata),
    /// A mutable object key with at least one version; its newest version is read later.
    ///
    /// Holds the key's first version object in the listing, its newest version when well-formed.
    Versioned(ObjectMetadata),
}

/// What listings show for keys whose newest version object a listing of this process read.
///
/// With [`VersionDiscovery::Listing`], a listing that shows the same version object, by key,
/// ETag, and size, reuses the result instead of reading the key again. Version bodies hold a
/// random version ID, so that object holds the same header. The least recently used key goes
/// first when the cache is full.
pub(super) struct ListedVersionCache {
    capacity: usize,
    entries: Mutex<ListedVersionEntries>,
}

#[derive(Default)]
struct ListedVersionEntries {
    by_logical_key: BTreeMap<String, ListedVersion>,
    logical_keys_by_use: BTreeMap<u64, String>,
    next_use: u64,
}

struct ListedVersion {
    /// The newest version object that the read of the key listed and read.
    version_object: ObjectMetadata,
    shown: ShownVersion,
    /// When the entry was last used, in use order; the lowest is evicted first.
    last_use: u64,
}

/// What a listing shows for a key, given its newest version.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ShownVersion {
    Visible(ObjectMetadata),
    /// The newest version is a tombstone, so the listing hides the key.
    Deleted,
}

impl ShownVersion {
    fn into_visible(self) -> Option<ObjectMetadata> {
        match self {
            Self::Visible(metadata) => Some(metadata),
            Self::Deleted => None,
        }
    }
}

impl ListedVersionCache {
    pub(super) fn new() -> Self {
        Self::with_capacity(MAX_REMEMBERED_LISTED_VERSIONS)
    }

    fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity,
            entries: Mutex::new(ListedVersionEntries::default()),
        }
    }

    /// Returns what a listing showed for `logical_key` when its newest version was
    /// `version_object`, or `None` when no read of that object is remembered.
    fn shown_version(
        &self,
        logical_key: &str,
        version_object: &ObjectMetadata,
    ) -> Option<ShownVersion> {
        let mut entries = self
            .entries
            .lock()
            .expect("listed versions are not poisoned");
        let use_order = entries.next_use;
        let entry = entries.by_logical_key.get_mut(logical_key)?;
        if !is_same_listed_object(version_object, &entry.version_object) {
            return None;
        }
        let previous_use = std::mem::replace(&mut entry.last_use, use_order);
        let shown = entry.shown.clone();
        entries.next_use += 1;
        entries.logical_keys_by_use.remove(&previous_use);
        entries
            .logical_keys_by_use
            .insert(use_order, logical_key.to_owned());
        Some(shown)
    }

    /// Remembers that `logical_key`, whose newest version object is `version_object`, shows as
    /// `shown`.
    fn remember(&self, logical_key: &str, version_object: ObjectMetadata, shown: ShownVersion) {
        let mut entries = self
            .entries
            .lock()
            .expect("listed versions are not poisoned");
        let use_order = entries.next_use;
        entries.next_use += 1;
        let replaced = entries.by_logical_key.insert(
            logical_key.to_owned(),
            ListedVersion {
                version_object,
                shown,
                last_use: use_order,
            },
        );
        if let Some(replaced) = replaced {
            entries.logical_keys_by_use.remove(&replaced.last_use);
        }
        entries
            .logical_keys_by_use
            .insert(use_order, logical_key.to_owned());
        while entries.by_logical_key.len() > self.capacity {
            let Some((_, evicted_key)) = entries.logical_keys_by_use.pop_first() else {
                break;
            };
            entries.by_logical_key.remove(&evicted_key);
        }
    }
}

/// Lists logical keys; a prefix that may hold versioned keys reads all its later objects per page.
pub(super) async fn list_logical_keys(
    locator: &NewestVersionLocator,
    listed_versions: &ListedVersionCache,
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
    read_visible_page(locator, listed_versions, listed_keys, max_keys as usize).await
}

/// Returns the first `max_keys` visible keys in key order, reading newest versions concurrently.
///
/// It reads a key only while fewer than `max_keys + 1` keys may be visible, as a sequential
/// read would. The first error in key order ends the listing.
async fn read_visible_page(
    locator: &NewestVersionLocator,
    listed_versions: &ListedVersionCache,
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
            reads.push_back(read_listed_key(
                locator,
                listed_versions,
                logical_key,
                listed_key,
            ));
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
    listed_versions: &ListedVersionCache,
    logical_key: String,
    listed_key: ListedKey,
) -> ObjectStoreResult<Option<ObjectMetadata>> {
    match (listed_key, locator.discovery) {
        (ListedKey::Plain(metadata), _) => Ok(Some(metadata)),
        (ListedKey::Versioned(listed_version_object), VersionDiscovery::Listing) => {
            read_listed_newest_version(
                locator.inner(),
                listed_versions,
                &logical_key,
                &listed_version_object,
            )
            .await
        }
        (ListedKey::Versioned(_), VersionDiscovery::HeadProbing) => {
            head_versioned(locator, ObjectStoreOperation::List, &logical_key).await
        }
    }
}

/// Returns the metadata of a key found through listings, reusing a remembered read when the
/// physical listing shows the same newest version object.
///
/// Otherwise it reads the key as [`head_versioned`] does and remembers the result.
async fn read_listed_newest_version(
    inner: &dyn ObjectStore,
    listed_versions: &ListedVersionCache,
    logical_key: &str,
    listed_version_object: &ObjectMetadata,
) -> ObjectStoreResult<Option<ObjectMetadata>> {
    if let Some(shown) = listed_versions.shown_version(logical_key, listed_version_object) {
        // A recreated identical body keeps the header but has its own write time.
        return Ok(shown.into_visible().map(|mut metadata| {
            metadata.last_modified_unix_micros = listed_version_object.last_modified_unix_micros;
            metadata
        }));
    }
    let Some((read_version_object, newest)) = read_newest_listed_version_object(
        inner,
        ObjectStoreOperation::List,
        logical_key,
        VersionReadExtent::HeaderOnly,
    )
    .await?
    else {
        return Ok(None);
    };
    let visible = visible_metadata(logical_key, &newest);
    let shown = match &visible {
        Some(metadata) => ShownVersion::Visible(metadata.clone()),
        None => ShownVersion::Deleted,
    };
    listed_versions.remember(logical_key, read_version_object, shown);
    Ok(visible)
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
                        .or_insert(ListedKey::Versioned(object));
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

#[cfg(test)]
mod tests {
    use super::{ListedVersionCache, ShownVersion};
    use crate::ObjectMetadata;

    fn version_object(logical_key: &str, etag: &str) -> ObjectMetadata {
        ObjectMetadata {
            key: format!("{logical_key}.v/18446744073709551614"),
            size: 30,
            etag: etag.to_owned(),
            last_modified_unix_micros: Some(1),
        }
    }

    fn shown(logical_key: &str) -> ShownVersion {
        ShownVersion::Visible(ObjectMetadata {
            key: logical_key.to_owned(),
            size: 2,
            etag: format!("\"g1-{logical_key}\""),
            last_modified_unix_micros: Some(1),
        })
    }

    #[test]
    fn a_full_cache_evicts_the_least_recently_used_key() {
        let cache = ListedVersionCache::with_capacity(2);
        cache.remember("a", version_object("a", "\"ea\""), shown("a"));
        cache.remember("b", version_object("b", "\"eb\""), shown("b"));
        assert_eq!(
            cache.shown_version("a", &version_object("a", "\"ea\"")),
            Some(shown("a"))
        );
        cache.remember("c", version_object("c", "\"ec\""), shown("c"));
        assert_eq!(
            cache.shown_version("b", &version_object("b", "\"eb\"")),
            None
        );
        assert_eq!(
            cache.shown_version("a", &version_object("a", "\"ea\"")),
            Some(shown("a"))
        );
        assert_eq!(
            cache.shown_version("c", &version_object("c", "\"ec\"")),
            Some(shown("c"))
        );
    }

    #[test]
    fn another_version_object_is_not_reused() {
        let cache = ListedVersionCache::with_capacity(2);
        cache.remember("a", version_object("a", "\"ea\""), ShownVersion::Deleted);
        assert_eq!(
            cache.shown_version("a", &version_object("a", "ea")),
            Some(ShownVersion::Deleted)
        );
        assert_eq!(
            cache.shown_version("a", &version_object("a", "\"other\"")),
            None
        );
        let mut resized = version_object("a", "\"ea\"");
        resized.size += 1;
        assert_eq!(cache.shown_version("a", &resized), None);
        let mut newer = version_object("a", "\"ea\"");
        newer.key = "a.v/18446744073709551613".to_owned();
        assert_eq!(cache.shown_version("a", &newer), None);
        // Replacing an entry keeps one use-order record per key.
        cache.remember("a", newer.clone(), shown("a"));
        cache.remember("b", version_object("b", "\"eb\""), shown("b"));
        assert_eq!(cache.shown_version("a", &newer), Some(shown("a")));
    }
}
