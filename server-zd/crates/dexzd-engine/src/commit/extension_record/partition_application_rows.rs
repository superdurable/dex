// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Keeps an embedding application's apply inside its partition's rows.

use std::cell::RefCell;
use std::ops::RangeInclusive;

use dexzd_apply::{BoundedRowSeek, FlowStateReader, StateReadError, StateRow, StateWrite};
use dexzd_keyspace::{
    ColumnFamily, EMBEDDING_APPLICATION_INDEX_KINDS, EMBEDDING_APPLICATION_KEY_TAGS,
    PartitionHasher, PartitionId, partition_key_range,
};

/// Bytes of the Flow hash that starts every Flow-scoped key.
const FLOW_HASH_BYTES: usize = 8;
/// Bytes of the partition number that starts every partition index key.
const PARTITION_BYTES: usize = 2;

/// Keys in `[start, end)`; `end` is `None` when the range is unbounded above.
struct KeyRange {
    start: Vec<u8>,
    end: Option<Vec<u8>>,
}

impl KeyRange {
    fn contains(&self, key: &[u8]) -> bool {
        key >= self.start.as_slice() && self.end.as_ref().is_none_or(|end| key < end.as_slice())
    }

    fn covers(&self, start: &[u8], end: &[u8]) -> bool {
        start >= self.start.as_slice()
            && self
                .end
                .as_ref()
                .is_none_or(|bound| end <= bound.as_slice())
    }
}

/// The rows one partition's extension records may read and write.
///
/// Reads stay in the partition's Flow-scoped keys and partition indexes. Writes also need the
/// tag or index kind byte in the range reserved for embedding applications. Partition and node
/// metadata belong to server-zd and are neither readable nor writable.
pub(crate) struct PartitionApplicationRows {
    partition: PartitionId,
    flow_scoped: KeyRange,
    partition_index: KeyRange,
}

impl PartitionApplicationRows {
    /// Returns the rows of `partition`, or the detail that halts it when the cluster has no such
    /// partition.
    pub(crate) fn new(hasher: &PartitionHasher, partition: PartitionId) -> Result<Self, String> {
        let (start, end) = partition_key_range(partition, hasher.partition_bits())
            .map_err(|error| error.to_string())?;
        let partition_index = KeyRange {
            start: partition.to_be_bytes().to_vec(),
            end: partition
                .0
                .checked_add(1)
                .map(|next| PartitionId(next).to_be_bytes().to_vec()),
        };
        Ok(Self {
            partition,
            flow_scoped: KeyRange { start, end },
            partition_index,
        })
    }

    pub(crate) fn partition(&self) -> PartitionId {
        self.partition
    }

    /// Returns `(range, position of the reserved byte, reserved values)` of an application column
    /// family, or `None` for server-zd's own metadata.
    fn layout_of(
        &self,
        column_family: ColumnFamily,
    ) -> Option<(&KeyRange, usize, RangeInclusive<u8>)> {
        match column_family {
            ColumnFamily::Flow | ColumnFamily::History | ColumnFamily::Value => Some((
                &self.flow_scoped,
                FLOW_HASH_BYTES,
                EMBEDDING_APPLICATION_KEY_TAGS,
            )),
            ColumnFamily::PartitionIndex => Some((
                &self.partition_index,
                PARTITION_BYTES,
                EMBEDDING_APPLICATION_INDEX_KINDS,
            )),
            ColumnFamily::PartitionMeta | ColumnFamily::NodeMeta => None,
        }
    }

    fn check_read_key(&self, column_family: ColumnFamily, key: &[u8]) -> Result<(), String> {
        match self.layout_of(column_family) {
            Some((range, _, _)) if range.contains(key) => Ok(()),
            _ => Err(self.outside_rows("read", column_family, key)),
        }
    }

    /// An empty range reads nothing, so it passes.
    fn check_read_range(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
    ) -> Result<(), String> {
        match self.layout_of(column_family) {
            Some(_) if start >= end => Ok(()),
            Some((range, _, _)) if range.covers(start, end) => Ok(()),
            _ => Err(self.outside_rows("scanned", column_family, start)),
        }
    }

    /// Returns the detail that halts the partition when `write` leaves its application rows.
    ///
    /// A range deletion stays under the prefix of its first key: one Flow hash, or this
    /// partition's indexes.
    pub(crate) fn check_write(&self, write: &StateWrite) -> Result<(), String> {
        let (column_family, key, end) = match write {
            StateWrite::Put {
                column_family, key, ..
            }
            | StateWrite::Delete { column_family, key }
            | StateWrite::SingleDelete { column_family, key } => (*column_family, key, None),
            StateWrite::DeleteRange {
                column_family,
                start,
                end,
            } => (*column_family, start, Some(end)),
        };
        let Some((range, reserved_position, reserved)) = self.layout_of(column_family) else {
            return Err(self.outside_rows("wrote", column_family, key));
        };
        let is_reserved = key
            .get(reserved_position)
            .is_some_and(|byte| reserved.contains(byte));
        let is_end_in_prefix = end.is_none_or(|end| {
            end.as_slice() > key.as_slice()
                && key.get(..reserved_position).is_some_and(|prefix| {
                    prefix_successor(prefix).is_none_or(|bound| end.as_slice() <= bound.as_slice())
                })
        });
        if range.contains(key) && is_reserved && is_end_in_prefix {
            Ok(())
        } else {
            Err(self.outside_rows("wrote", column_family, key))
        }
    }

    fn outside_rows(&self, access: &str, column_family: ColumnFamily, key: &[u8]) -> String {
        format!(
            "extension apply of partition {} {access} {column_family:?} key {key:02x?} outside its application rows",
            self.partition.0
        )
    }
}

/// Returns the first key after every key that starts with `prefix`, or `None` when no key is.
fn prefix_successor(prefix: &[u8]) -> Option<Vec<u8>> {
    let last_incrementable = prefix.iter().rposition(|byte| *byte != u8::MAX)?;
    let mut successor = prefix[..=last_incrementable].to_vec();
    successor[last_incrementable] += 1;
    Some(successor)
}

/// Reads state for one record's apply and refuses reads outside its partition's rows.
pub(crate) struct PartitionBoundedReader<'a> {
    rows: &'a PartitionApplicationRows,
    state: &'a dyn FlowStateReader,
    first_refused_read: RefCell<Option<String>>,
}

impl<'a> PartitionBoundedReader<'a> {
    pub(crate) fn new(rows: &'a PartitionApplicationRows, state: &'a dyn FlowStateReader) -> Self {
        Self {
            rows,
            state,
            first_refused_read: RefCell::new(None),
        }
    }

    /// Returns the first refused read, even when the applier ignored its error.
    pub(crate) fn into_first_refused_read(self) -> Option<String> {
        self.first_refused_read.into_inner()
    }

    fn refuse(&self, column_family: ColumnFamily, detail: String) -> StateReadError {
        self.first_refused_read
            .borrow_mut()
            .get_or_insert_with(|| detail.clone());
        StateReadError {
            column_family,
            detail,
        }
    }
}

impl FlowStateReader for PartitionBoundedReader<'_> {
    fn get(
        &self,
        column_family: ColumnFamily,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, StateReadError> {
        self.rows
            .check_read_key(column_family, key)
            .map_err(|detail| self.refuse(column_family, detail))?;
        self.state.get(column_family, key)
    }

    fn scan(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        limit: usize,
    ) -> Result<Vec<StateRow>, StateReadError> {
        self.rows
            .check_read_range(column_family, start, end)
            .map_err(|detail| self.refuse(column_family, detail))?;
        self.state.scan(column_family, start, end, limit)
    }

    fn seek_first_bounded(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        max_skipped_deletions: u64,
    ) -> Result<BoundedRowSeek, StateReadError> {
        self.rows
            .check_read_range(column_family, start, end)
            .map_err(|detail| self.refuse(column_family, detail))?;
        self.state
            .seek_first_bounded(column_family, start, end, max_skipped_deletions)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARTITION_COUNT: u32 = 4;

    fn rows_of(partition: u16) -> PartitionApplicationRows {
        let hasher = PartitionHasher::new(b"partition-bounds", PARTITION_COUNT)
            .expect("the key has 16 bytes and the partition count is a power of two");
        PartitionApplicationRows::new(&hasher, PartitionId(partition))
            .expect("the partition exists")
    }

    /// A Flow-scoped key whose hash's top bits select `partition` of four.
    fn flow_key(partition: u8, tag: u8) -> Vec<u8> {
        vec![partition << 6, 0, 0, 0, 0, 0, 0, 1, tag, b'k']
    }

    fn put(column_family: ColumnFamily, key: Vec<u8>) -> StateWrite {
        StateWrite::Put {
            column_family,
            key,
            value: Vec::new(),
        }
    }

    #[test]
    fn writes_stay_in_the_partition_and_the_reserved_tags() {
        let rows = rows_of(1);
        assert_eq!(
            rows.check_write(&put(ColumnFamily::Flow, flow_key(1, 0x80))),
            Ok(())
        );
        assert_eq!(
            rows.check_write(&put(ColumnFamily::History, flow_key(1, 0xff))),
            Ok(())
        );
        assert_eq!(
            rows.check_write(&put(ColumnFamily::PartitionIndex, vec![0, 1, 0x85, 7])),
            Ok(())
        );
        for refused in [
            put(ColumnFamily::Flow, flow_key(2, 0x80)),
            put(ColumnFamily::Flow, flow_key(1, 0x01)),
            put(ColumnFamily::Flow, flow_key(1, 0x80)[..8].to_vec()),
            put(ColumnFamily::PartitionIndex, vec![0, 2, 0x80]),
            put(ColumnFamily::PartitionIndex, vec![0, 1, 0x01]),
            put(ColumnFamily::PartitionMeta, vec![0, 1]),
            put(ColumnFamily::NodeMeta, b"lineage".to_vec()),
            StateWrite::Delete {
                column_family: ColumnFamily::PartitionMeta,
                key: vec![0, 1],
            },
        ] {
            assert!(rows.check_write(&refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn a_range_deletion_stays_under_the_prefix_of_its_first_key() {
        let rows = rows_of(1);
        let start = flow_key(1, 0x81);
        let mut hash_successor = start[..8].to_vec();
        hash_successor[7] += 1;
        let delete_range = |start: Vec<u8>, end: Vec<u8>| StateWrite::DeleteRange {
            column_family: ColumnFamily::Flow,
            start,
            end,
        };
        assert_eq!(
            rows.check_write(&delete_range(start.clone(), hash_successor.clone())),
            Ok(())
        );
        let mut past_the_hash = hash_successor;
        past_the_hash.push(0);
        assert!(
            rows.check_write(&delete_range(start.clone(), past_the_hash))
                .is_err()
        );
        assert!(
            rows.check_write(&delete_range(start.clone(), start.clone()))
                .is_err()
        );
        assert!(
            rows.check_write(&delete_range(vec![0x40], vec![0x41]))
                .is_err(),
            "a start shorter than a Flow hash is refused"
        );
        assert!(
            rows.check_write(&StateWrite::DeleteRange {
                column_family: ColumnFamily::PartitionIndex,
                start: vec![0],
                end: vec![0, 2],
            })
            .is_err(),
            "a start shorter than a partition number is refused"
        );
        assert_eq!(
            rows.check_write(&StateWrite::DeleteRange {
                column_family: ColumnFamily::PartitionIndex,
                start: vec![0, 1, 0x80],
                end: vec![0, 2],
            }),
            Ok(())
        );
        assert!(
            rows.check_write(&StateWrite::DeleteRange {
                column_family: ColumnFamily::PartitionIndex,
                start: vec![0, 1, 0x80],
                end: vec![0, 2, 0x80],
            })
            .is_err()
        );
    }

    #[test]
    fn the_last_partition_is_unbounded_above() {
        let rows = rows_of(3);
        assert_eq!(
            rows.check_write(&put(ColumnFamily::Flow, flow_key(3, 0x80))),
            Ok(())
        );
        assert_eq!(
            rows.check_write(&StateWrite::DeleteRange {
                column_family: ColumnFamily::Flow,
                start: vec![0xff; 9],
                end: vec![0xff; 12],
            }),
            Ok(())
        );
        assert_eq!(
            rows.check_read_range(ColumnFamily::Flow, &flow_key(3, 0), &[0xff; 16]),
            Ok(())
        );
        assert!(
            rows.check_read_key(ColumnFamily::Flow, &flow_key(2, 0x80))
                .is_err()
        );
    }

    #[test]
    fn reads_stay_in_the_partition_and_never_reach_metadata() {
        let rows = rows_of(1);
        assert_eq!(
            rows.check_read_key(ColumnFamily::Flow, &flow_key(1, 0x01)),
            Ok(())
        );
        assert_eq!(
            rows.check_read_key(ColumnFamily::PartitionIndex, &[0, 1, 0x01]),
            Ok(())
        );
        assert!(
            rows.check_read_key(ColumnFamily::Flow, &flow_key(0, 0x80))
                .is_err()
        );
        assert!(
            rows.check_read_key(ColumnFamily::PartitionIndex, &[0, 0, 0x80])
                .is_err()
        );
        assert!(
            rows.check_read_key(ColumnFamily::PartitionMeta, &[0, 1])
                .is_err()
        );
        assert!(
            rows.check_read_key(ColumnFamily::NodeMeta, b"lineage")
                .is_err()
        );
        assert_eq!(
            rows.check_read_range(ColumnFamily::PartitionIndex, &[0, 1, 0x80], &[0, 1, 0x81]),
            Ok(())
        );
        assert_eq!(
            rows.check_read_range(ColumnFamily::PartitionIndex, &[0, 1], &[0, 2]),
            Ok(())
        );
        assert!(
            rows.check_read_range(ColumnFamily::PartitionIndex, &[0, 1], &[0, 2, 0])
                .is_err()
        );
        assert!(
            rows.check_read_range(ColumnFamily::Flow, &flow_key(0, 0x80), &flow_key(1, 0x80))
                .is_err()
        );
        assert_eq!(
            rows.check_read_range(ColumnFamily::Flow, &flow_key(2, 0), &flow_key(0, 0)),
            Ok(()),
            "an empty range reads nothing"
        );
    }

    #[test]
    fn a_refused_read_is_remembered_when_the_applier_ignores_it() {
        struct EmptyState;
        impl FlowStateReader for EmptyState {
            fn get(
                &self,
                _column_family: ColumnFamily,
                _key: &[u8],
            ) -> Result<Option<Vec<u8>>, StateReadError> {
                Ok(None)
            }

            fn scan(
                &self,
                _column_family: ColumnFamily,
                _start: &[u8],
                _end: &[u8],
                _limit: usize,
            ) -> Result<Vec<StateRow>, StateReadError> {
                Ok(Vec::new())
            }
        }
        let rows = rows_of(1);
        let reader = PartitionBoundedReader::new(&rows, &EmptyState);
        assert_eq!(reader.get(ColumnFamily::Flow, &flow_key(1, 0x80)), Ok(None));
        assert!(reader.get(ColumnFamily::PartitionMeta, &[0, 1]).is_err());
        assert!(
            reader
                .seek_first_bounded(ColumnFamily::Flow, &flow_key(2, 0), &flow_key(3, 0), 1)
                .is_err()
        );
        let refused = reader
            .into_first_refused_read()
            .expect("the metadata read was refused");
        assert!(refused.contains("PartitionMeta"), "{refused}");
    }
}
