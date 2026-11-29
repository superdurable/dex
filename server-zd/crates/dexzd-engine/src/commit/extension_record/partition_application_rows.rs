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
    ColumnFamily, EMBEDDING_APPLICATION_INDEX_KINDS, EMBEDDING_APPLICATION_KEY_TAGS, FlowHash,
    PartitionHasher, PartitionId, partition_key_range,
};

/// One column family's rows of a partition: keys whose fixed-width prefix is in
/// `[first_prefix, last_prefix]`.
struct PartitionRowLayout {
    first_prefix: Vec<u8>,
    last_prefix: Vec<u8>,
    /// Values of the byte after the prefix that an application write must use.
    reserved: RangeInclusive<u8>,
}

/// The inclusive start and exclusive end of a read.
type KeyBounds = (Vec<u8>, Vec<u8>);

/// A read range checked against a partition's rows.
#[derive(Debug, PartialEq)]
enum BoundedReadRange {
    /// The range holds no key.
    Empty,
    /// The range cut to the partition's rows, which holds every row key the request held.
    Bounded { start: Vec<u8>, end: Vec<u8> },
    /// The range holds a row key of another partition.
    OutsidePartitionRows,
}

impl PartitionRowLayout {
    fn prefix_bytes(&self) -> usize {
        self.first_prefix.len()
    }

    fn is_row_key(&self, key: &[u8]) -> bool {
        key.get(..self.prefix_bytes()).is_some_and(|prefix| {
            prefix >= self.first_prefix.as_slice() && prefix <= self.last_prefix.as_slice()
        })
    }

    fn is_application_row_key(&self, key: &[u8]) -> bool {
        self.is_row_key(key)
            && key
                .get(self.prefix_bytes())
                .is_some_and(|byte| self.reserved.contains(byte))
    }

    /// Checks `[start, end)` and cuts it to keys that start with one of this partition's prefixes.
    fn bound_read_range(&self, start: &[u8], end: &[u8]) -> BoundedReadRange {
        if start >= end {
            return BoundedReadRange::Empty;
        }
        // The smallest key at or after `start` that has a whole prefix.
        let first_row_prefix = zero_padded_prefix(start, self.prefix_bytes());
        let is_start_in_rows = first_row_prefix.as_slice() >= self.first_prefix.as_slice();
        let is_end_in_rows =
            fixed_width_successor(&self.last_prefix).is_none_or(|bound| end <= bound.as_slice());
        if !is_start_in_rows || !is_end_in_rows {
            return BoundedReadRange::OutsidePartitionRows;
        }
        let start = start.max(self.first_prefix.as_slice()).to_vec();
        let end = match prefix_successor(&self.last_prefix) {
            Some(bound) if bound.as_slice() < end => bound,
            _ => end.to_vec(),
        };
        if start >= end {
            return BoundedReadRange::Empty;
        }
        BoundedReadRange::Bounded { start, end }
    }
}

/// The rows one partition's extension records may read and write.
///
/// Partition and node metadata belong to server-zd and are neither readable nor writable.
pub(crate) struct PartitionApplicationRows {
    partition: PartitionId,
    flow_scoped: PartitionRowLayout,
    partition_index: PartitionRowLayout,
}

impl PartitionApplicationRows {
    /// Returns the rows of `partition`, or the detail that halts it when the cluster has no such
    /// partition.
    pub(crate) fn new(hasher: &PartitionHasher, partition: PartitionId) -> Result<Self, String> {
        let partition_bits = hasher.partition_bits();
        partition_key_range(partition, partition_bits).map_err(|error| error.to_string())?;
        let (first_hash, last_hash) = match 64_u32.checked_sub(partition_bits) {
            Some(shift) if shift < 64 => {
                let first = u64::from(partition.0) << shift;
                (first, first | (u64::MAX >> partition_bits))
            }
            _ => (0, u64::MAX),
        };
        Ok(Self {
            partition,
            flow_scoped: PartitionRowLayout {
                first_prefix: FlowHash(first_hash).to_be_bytes().to_vec(),
                last_prefix: FlowHash(last_hash).to_be_bytes().to_vec(),
                reserved: EMBEDDING_APPLICATION_KEY_TAGS,
            },
            partition_index: PartitionRowLayout {
                first_prefix: partition.to_be_bytes().to_vec(),
                last_prefix: partition.to_be_bytes().to_vec(),
                reserved: EMBEDDING_APPLICATION_INDEX_KINDS,
            },
        })
    }

    pub(crate) fn partition(&self) -> PartitionId {
        self.partition
    }

    /// Returns the rows of an application column family, or `None` for server-zd's own metadata.
    fn layout_of(&self, column_family: ColumnFamily) -> Option<&PartitionRowLayout> {
        match column_family {
            ColumnFamily::Flow | ColumnFamily::History | ColumnFamily::Value => {
                Some(&self.flow_scoped)
            }
            ColumnFamily::PartitionIndex => Some(&self.partition_index),
            ColumnFamily::PartitionMeta | ColumnFamily::NodeMeta => None,
        }
    }

    /// A point read needs a whole prefix of this partition.
    fn check_read_key(&self, column_family: ColumnFamily, key: &[u8]) -> Result<(), String> {
        match self.layout_of(column_family) {
            Some(layout) if layout.is_row_key(key) => Ok(()),
            _ => Err(self.outside_rows("read", column_family, key)),
        }
    }

    /// Returns the range to read cut to the partition's rows, or `None` when it holds no key.
    ///
    /// Returns the detail that halts the partition when the range holds another partition's row.
    fn bound_read_range(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
    ) -> Result<Option<KeyBounds>, String> {
        match self
            .layout_of(column_family)
            .map(|layout| layout.bound_read_range(start, end))
        {
            Some(BoundedReadRange::Bounded { start, end }) => Ok(Some((start, end))),
            Some(BoundedReadRange::Empty) => Ok(None),
            Some(BoundedReadRange::OutsidePartitionRows) | None => {
                Err(self.outside_rows("scanned", column_family, start))
            }
        }
    }

    /// Returns `write` cut to the partition's application rows, or `None` for an empty range
    /// deletion.
    ///
    /// Returns the detail that halts the partition when `write` leaves those rows. A range
    /// deletion stays under the prefix of its first key: one Flow hash, or this partition's
    /// indexes.
    pub(crate) fn bound_write(&self, write: StateWrite) -> Result<Option<StateWrite>, String> {
        let (column_family, key) = match &write {
            StateWrite::Put {
                column_family, key, ..
            }
            | StateWrite::Delete { column_family, key }
            | StateWrite::SingleDelete { column_family, key } => (*column_family, key),
            StateWrite::DeleteRange {
                column_family,
                start,
                ..
            } => (*column_family, start),
        };
        let Some(layout) = self.layout_of(column_family) else {
            return Err(self.outside_rows("wrote", column_family, key));
        };
        let StateWrite::DeleteRange {
            column_family,
            start,
            end,
        } = write
        else {
            return if layout.is_application_row_key(key) {
                Ok(Some(write))
            } else {
                Err(self.outside_rows("wrote", column_family, key))
            };
        };
        // RocksDB deletes nothing for an empty range, as an empty read reads nothing.
        if end <= start {
            return Ok(None);
        }
        let outside = || self.outside_rows("wrote", column_family, &start);
        if !layout.is_application_row_key(&start) {
            return Err(outside());
        }
        let prefix = &start[..layout.prefix_bytes()];
        if fixed_width_successor(prefix).is_some_and(|bound| end > bound) {
            return Err(outside());
        }
        let end = match prefix_successor(prefix) {
            Some(bound) if bound < end => bound,
            _ => end,
        };
        Ok(Some(StateWrite::DeleteRange {
            column_family,
            start,
            end,
        }))
    }

    fn outside_rows(&self, access: &str, column_family: ColumnFamily, key: &[u8]) -> String {
        format!(
            "extension apply of partition {} {access} {column_family:?} key {key:02x?} outside its application rows",
            self.partition.0
        )
    }
}

/// Returns the first `width` bytes of `key`, padded with zero bytes when `key` is shorter.
fn zero_padded_prefix(key: &[u8], width: usize) -> Vec<u8> {
    let mut prefix = key[..key.len().min(width)].to_vec();
    prefix.resize(width, 0);
    prefix
}

/// Returns the next value of the same width after `prefix`, or `None` when every byte is `0xff`.
fn fixed_width_successor(prefix: &[u8]) -> Option<Vec<u8>> {
    let last_incrementable = prefix.iter().rposition(|byte| *byte != u8::MAX)?;
    let mut successor = prefix.to_vec();
    successor[last_incrementable] += 1;
    successor[last_incrementable + 1..].fill(0);
    Some(successor)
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
    first_store_read_failure: RefCell<Option<String>>,
}

/// Why a record's reads must not commit, even when its apply ignored the read's error.
pub(crate) enum PartitionReadFailure {
    /// A read left the partition's rows; the partition halts.
    Refused(String),
    /// The local store failed a read; the node stops.
    StoreFailed(String),
}

impl<'a> PartitionBoundedReader<'a> {
    pub(crate) fn new(rows: &'a PartitionApplicationRows, state: &'a dyn FlowStateReader) -> Self {
        Self {
            rows,
            state,
            first_refused_read: RefCell::new(None),
            first_store_read_failure: RefCell::new(None),
        }
    }

    /// Returns the first failed read, preferring a store failure to a refused read.
    pub(crate) fn into_first_read_failure(self) -> Option<PartitionReadFailure> {
        self.first_store_read_failure
            .into_inner()
            .map(PartitionReadFailure::StoreFailed)
            .or_else(|| {
                self.first_refused_read
                    .into_inner()
                    .map(PartitionReadFailure::Refused)
            })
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

    fn record_store_failure<T>(
        &self,
        read: Result<T, StateReadError>,
    ) -> Result<T, StateReadError> {
        read.inspect_err(|error| {
            self.first_store_read_failure
                .borrow_mut()
                .get_or_insert_with(|| {
                    format!(
                        "the local store failed a {:?} read: {}",
                        error.column_family, error.detail
                    )
                });
        })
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
        self.record_store_failure(self.state.get(column_family, key))
    }

    fn scan(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        limit: usize,
    ) -> Result<Vec<StateRow>, StateReadError> {
        let bounded = self
            .rows
            .bound_read_range(column_family, start, end)
            .map_err(|detail| self.refuse(column_family, detail))?;
        match bounded {
            Some((start, end)) => {
                self.record_store_failure(self.state.scan(column_family, &start, &end, limit))
            }
            None => Ok(Vec::new()),
        }
    }

    fn seek_first_bounded(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        max_skipped_deletions: u64,
    ) -> Result<BoundedRowSeek, StateReadError> {
        let bounded = self
            .rows
            .bound_read_range(column_family, start, end)
            .map_err(|detail| self.refuse(column_family, detail))?;
        match bounded {
            Some((start, end)) => self.record_store_failure(self.state.seek_first_bounded(
                column_family,
                &start,
                &end,
                max_skipped_deletions,
            )),
            None => Ok(BoundedRowSeek::Exhausted),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARTITION_COUNT: u32 = 4;

    fn rows_of(partition: u16, partition_count: u32) -> PartitionApplicationRows {
        let hasher = PartitionHasher::new(b"partition-bounds", partition_count)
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

    fn delete_range(column_family: ColumnFamily, start: Vec<u8>, end: Vec<u8>) -> StateWrite {
        StateWrite::DeleteRange {
            column_family,
            start,
            end,
        }
    }

    #[test]
    fn writes_stay_in_the_partition_and_the_reserved_tags() {
        let rows = rows_of(1, PARTITION_COUNT);
        for allowed in [
            put(ColumnFamily::Flow, flow_key(1, 0x80)),
            put(ColumnFamily::History, flow_key(1, 0xff)),
            put(ColumnFamily::PartitionIndex, vec![0, 1, 0x85, 7]),
        ] {
            assert_eq!(rows.bound_write(allowed.clone()), Ok(Some(allowed)));
        }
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
            assert!(rows.bound_write(refused.clone()).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn a_range_deletion_stays_under_the_prefix_of_its_first_key() {
        let rows = rows_of(1, PARTITION_COUNT);
        let start = flow_key(1, 0x81);
        let mut hash_successor = start[..8].to_vec();
        hash_successor[7] += 1;
        let within_the_hash =
            delete_range(ColumnFamily::Flow, start.clone(), hash_successor.clone());
        assert_eq!(
            rows.bound_write(within_the_hash.clone()),
            Ok(Some(within_the_hash))
        );
        let mut past_the_hash = hash_successor;
        past_the_hash.push(0);
        for refused in [
            delete_range(ColumnFamily::Flow, start.clone(), past_the_hash),
            delete_range(ColumnFamily::Flow, vec![0x40], vec![0x41]),
            delete_range(ColumnFamily::PartitionIndex, vec![0], vec![0, 2]),
            delete_range(
                ColumnFamily::PartitionIndex,
                vec![0, 1, 0x80],
                vec![0, 2, 0x80],
            ),
        ] {
            assert!(rows.bound_write(refused.clone()).is_err(), "{refused:?}");
        }
        let to_the_next_partition =
            delete_range(ColumnFamily::PartitionIndex, vec![0, 1, 0x80], vec![0, 2]);
        assert_eq!(
            rows.bound_write(to_the_next_partition.clone()),
            Ok(Some(to_the_next_partition))
        );
    }

    #[test]
    fn an_empty_range_deletion_is_dropped_as_an_empty_read_reads_nothing() {
        let rows = rows_of(1, PARTITION_COUNT);
        let start = flow_key(1, 0x81);
        assert_eq!(
            rows.bound_write(delete_range(
                ColumnFamily::Flow,
                start.clone(),
                start.clone()
            )),
            Ok(None)
        );
        assert_eq!(
            rows.bound_write(delete_range(
                ColumnFamily::Flow,
                flow_key(2, 0),
                flow_key(0, 0)
            )),
            Ok(None)
        );
        assert!(
            rows.bound_write(delete_range(
                ColumnFamily::PartitionMeta,
                vec![0, 1],
                vec![0, 1]
            ))
            .is_err(),
            "metadata stays refused"
        );
    }

    /// Ranges whose end carries into the next prefix are equivalent to that fixed-width bound.
    #[test]
    fn a_range_that_ends_at_the_next_fixed_width_prefix_is_accepted_and_cut() {
        let rows = rows_of(255, 512);
        assert_eq!(
            rows.bound_write(delete_range(
                ColumnFamily::PartitionIndex,
                vec![0x00, 0xff, 0x80],
                vec![0x01, 0x00],
            )),
            Ok(Some(delete_range(
                ColumnFamily::PartitionIndex,
                vec![0x00, 0xff, 0x80],
                vec![0x01],
            )))
        );
        let rows = rows_of(1, PARTITION_COUNT);
        assert_eq!(
            rows.bound_read_range(ColumnFamily::Flow, &[0x40], &[0x80]),
            Ok(Some((vec![0x40, 0, 0, 0, 0, 0, 0, 0], vec![0x80])))
        );
        assert_eq!(
            rows.bound_read_range(ColumnFamily::Flow, &[0x40], &[0x80, 0, 0, 0, 0, 0, 0, 0]),
            Ok(Some((vec![0x40, 0, 0, 0, 0, 0, 0, 0], vec![0x80])))
        );
        assert!(
            rows.bound_read_range(ColumnFamily::Flow, &[0x40], &[0x80, 0, 0, 0, 0, 0, 0, 0, 0])
                .is_err(),
            "the end passes the first key of the next partition"
        );
        assert!(
            rows.bound_read_range(ColumnFamily::Flow, &[0x3f, 0xff], &[0x80])
                .is_err(),
            "the start precedes a key of the previous partition"
        );
        assert_eq!(
            rows.bound_read_range(ColumnFamily::PartitionIndex, &[0, 1], &[0, 2]),
            Ok(Some((vec![0, 1], vec![0, 2])))
        );
        assert!(
            rows.bound_read_range(ColumnFamily::PartitionIndex, &[0, 1], &[0, 2, 0])
                .is_err()
        );
    }

    #[test]
    fn the_last_partition_is_unbounded_above() {
        let rows = rows_of(3, PARTITION_COUNT);
        assert!(
            rows.bound_write(put(ColumnFamily::Flow, flow_key(3, 0x80)))
                .is_ok()
        );
        let to_the_end = delete_range(ColumnFamily::Flow, vec![0xff; 9], vec![0xff; 12]);
        assert_eq!(rows.bound_write(to_the_end.clone()), Ok(Some(to_the_end)));
        assert_eq!(
            rows.bound_read_range(ColumnFamily::Flow, &flow_key(3, 0), &[0xff; 16]),
            Ok(Some((flow_key(3, 0), vec![0xff; 16])))
        );
        assert!(
            rows.check_read_key(ColumnFamily::Flow, &flow_key(2, 0x80))
                .is_err()
        );
    }

    #[test]
    fn reads_stay_in_the_partition_and_never_reach_metadata() {
        let rows = rows_of(1, PARTITION_COUNT);
        assert_eq!(
            rows.check_read_key(ColumnFamily::Flow, &flow_key(1, 0x01)),
            Ok(())
        );
        assert_eq!(
            rows.check_read_key(ColumnFamily::PartitionIndex, &[0, 1, 0x01]),
            Ok(())
        );
        for (column_family, refused) in [
            (ColumnFamily::Flow, flow_key(0, 0x80)),
            (ColumnFamily::Flow, vec![0x41, 0x80]),
            (ColumnFamily::PartitionIndex, vec![0, 0, 0x80]),
            (ColumnFamily::PartitionIndex, vec![0]),
            (ColumnFamily::PartitionMeta, vec![0, 1]),
            (ColumnFamily::NodeMeta, b"lineage".to_vec()),
        ] {
            assert!(
                rows.check_read_key(column_family, &refused).is_err(),
                "{column_family:?} {refused:02x?}"
            );
        }
        assert_eq!(
            rows.bound_read_range(ColumnFamily::PartitionIndex, &[0, 1, 0x80], &[0, 1, 0x81]),
            Ok(Some((vec![0, 1, 0x80], vec![0, 1, 0x81])))
        );
        assert!(
            rows.bound_read_range(ColumnFamily::Flow, &flow_key(0, 0x80), &flow_key(1, 0x80))
                .is_err()
        );
        assert_eq!(
            rows.bound_read_range(ColumnFamily::Flow, &flow_key(2, 0), &flow_key(0, 0)),
            Ok(None),
            "an empty range reads nothing"
        );
    }

    /// Fails every read of the underlying store, as an I/O error does.
    struct FailingState;

    impl FlowStateReader for FailingState {
        fn get(
            &self,
            column_family: ColumnFamily,
            _key: &[u8],
        ) -> Result<Option<Vec<u8>>, StateReadError> {
            Err(StateReadError {
                column_family,
                detail: "injected I/O error".to_owned(),
            })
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

    #[test]
    fn a_refused_read_is_remembered_when_the_applier_ignores_it() {
        let rows = rows_of(1, PARTITION_COUNT);
        let reader = PartitionBoundedReader::new(&rows, &FailingState);
        assert!(reader.get(ColumnFamily::PartitionMeta, &[0, 1]).is_err());
        assert!(
            reader
                .seek_first_bounded(ColumnFamily::Flow, &flow_key(2, 0), &flow_key(3, 0), 1)
                .is_err()
        );
        let Some(PartitionReadFailure::Refused(refused)) = reader.into_first_read_failure() else {
            panic!("the metadata read was refused");
        };
        assert!(refused.contains("PartitionMeta"), "{refused}");
    }

    #[test]
    fn a_failed_store_read_is_remembered_when_the_applier_ignores_it() {
        let rows = rows_of(1, PARTITION_COUNT);
        let reader = PartitionBoundedReader::new(&rows, &FailingState);
        assert!(reader.get(ColumnFamily::Flow, &flow_key(1, 0x80)).is_err());
        assert!(reader.get(ColumnFamily::PartitionMeta, &[0, 1]).is_err());
        let Some(PartitionReadFailure::StoreFailed(detail)) = reader.into_first_read_failure()
        else {
            panic!("the store failure is reported first");
        };
        assert!(detail.contains("injected I/O error"), "{detail}");
    }
}
