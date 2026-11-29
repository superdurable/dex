// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use bytes::Bytes;
use dexzd_keyspace::{FlowHash, PartitionHasher, PartitionId};
use dexzd_protocol::dexzd::v1::{LogRecord, log_record};
use prost::Message;
use uuid::Uuid;

use crate::commit::commit_state::{
    CommitState, FramePublication, PendingCommand, PublicationRefusal,
};
use crate::commit::extension_record::partition_application_rows::{
    PartitionApplicationRows, PartitionBoundedReader, PartitionReadFailure,
};
use crate::commit::extension_record::{
    ExtensionApplied, ExtensionCommitTicketSender, ExtensionCommitted, ExtensionRecordApplier,
    ExtensionRecordOutcome, ExtensionRecordSink, ExtensionStamp, PublishedExtensionRecord,
};
use crate::commit::partition_applier::{FrameFailure, PartitionFrame};
use crate::commit::staged_state_reader::StagedStateReader;

/// Applies and publishes the extension records of a node's partition frames.
pub(crate) struct ExtensionFrameApplier {
    applier: Arc<dyn ExtensionRecordApplier>,
    sink: Arc<dyn ExtensionRecordSink>,
}

/// An applied extension record whose writes are staged in its frame's batch.
pub(crate) struct AppliedExtensionRecord {
    pub(crate) stamp: ExtensionStamp,
    outcome: ExtensionRecordOutcome,
    pending: Option<PendingCommand<ExtensionCommitTicketSender>>,
}

impl ExtensionFrameApplier {
    pub(crate) fn new(
        applier: Arc<dyn ExtensionRecordApplier>,
        sink: Arc<dyn ExtensionRecordSink>,
    ) -> Self {
        Self { applier, sink }
    }

    /// Applies the frame's records in order, staging each record's writes in `reader`.
    ///
    /// Returns the applied records, or why the frame is not written.
    ///
    /// The partition halts for an undecodable or misrouted record, a Flow command, or an apply
    /// that halted or panicked.
    ///
    /// It also halts when a repeated apply returns other writes while `is_checking_replay`.
    ///
    /// The node stops when the local store failed a read.
    pub(crate) fn apply_records(
        &self,
        hasher: &PartitionHasher,
        frame: &PartitionFrame,
        reader: &mut StagedStateReader<'_>,
        is_checking_replay: bool,
    ) -> Result<Vec<AppliedExtensionRecord>, FrameFailure> {
        let rows =
            PartitionApplicationRows::new(hasher, frame.partition).map_err(FrameFailure::Halt)?;
        let mut applied_records = Vec::with_capacity(frame.records.len());
        for record in &frame.records {
            let (stamp, payload) = decode_extension_record(hasher, frame.partition, record)
                .map_err(FrameFailure::Halt)?;
            let applied = self.apply_in_partition_rows(&rows, &stamp, &payload, reader)?;
            if is_checking_replay {
                let repeated = self.apply_in_partition_rows(&rows, &stamp, &payload, reader)?;
                if repeated.writes != applied.writes {
                    return Err(FrameFailure::Halt(format!(
                        "repeated apply of extension record {} at log seq {} returned different writes",
                        stamp.command_id, frame.position.seq
                    )));
                }
            }
            reader.stage(&applied.writes);
            applied_records.push(AppliedExtensionRecord {
                stamp,
                outcome: applied.outcome,
                pending: None,
            });
        }
        Ok(applied_records)
    }

    /// Takes the waiting tickets of `records`; call it under the frame's write admission.
    pub(crate) fn take_waiters(state: &CommitState, records: &mut [AppliedExtensionRecord]) {
        for record in records {
            record.pending = state.take_extension_record(record.stamp.command_id.as_bytes());
        }
    }

    /// Publishes a written frame to the sink, then resolves its waiting tickets.
    ///
    /// The sink's delivery is checked only once the frame is assembled.
    ///
    /// Returns the refusal that withheld the sink's frame or a ticket; every later ticket fails.
    pub(crate) fn publish(
        &self,
        frame: &PartitionFrame,
        records: Vec<AppliedExtensionRecord>,
        is_replayed: bool,
        publication: &FramePublication<'_>,
    ) -> Result<(), PublicationRefusal> {
        let mut published = Vec::with_capacity(records.len());
        let mut waiters = Vec::with_capacity(records.len());
        for AppliedExtensionRecord {
            stamp,
            outcome,
            pending,
        } in records
        {
            published.push(PublishedExtensionRecord {
                stamp,
                outcome,
                has_waiter: pending
                    .as_ref()
                    .is_some_and(|pending| !pending.responder.is_waiter_gone()),
            });
            waiters.push(pending);
        }
        // The sink sees the whole frame before any submitter, so reads after a commit observe it.
        let sink_delivery = publication.check_delivery(is_replayed);
        if sink_delivery.is_ok() {
            self.sink
                .publish_frame(frame.partition, &frame.position, is_replayed, &published);
        }
        let acknowledgements = published
            .into_iter()
            .zip(waiters)
            .filter_map(|(record, pending)| {
                pending.map(|pending| {
                    let committed = ExtensionCommitted {
                        position: frame.position.clone(),
                        stamp: record.stamp,
                        outcome: record.outcome,
                    };
                    (pending, committed)
                })
            })
            .collect();
        match sink_delivery {
            Ok(()) => publication.acknowledge(acknowledgements),
            Err(refusal) => {
                publication.fail(acknowledgements, &refusal);
                Err(refusal)
            }
        }
    }

    /// Applies one record and returns its writes cut to the partition's application rows.
    ///
    /// Returns a halt when apply fails, panics, or reads or writes outside those rows, and a
    /// store failure when the local store failed one of its reads.
    fn apply_in_partition_rows(
        &self,
        rows: &PartitionApplicationRows,
        stamp: &ExtensionStamp,
        payload: &[u8],
        reader: &StagedStateReader<'_>,
    ) -> Result<ExtensionApplied, FrameFailure> {
        let bounded_reader = PartitionBoundedReader::new(rows, reader);
        let applied = self.apply_catching_panics(rows.partition(), stamp, payload, &bounded_reader);
        match bounded_reader.into_first_read_failure() {
            Some(PartitionReadFailure::StoreFailed(detail)) => {
                return Err(FrameFailure::StoreFailed(detail));
            }
            Some(PartitionReadFailure::Refused(detail)) => return Err(FrameFailure::Halt(detail)),
            None => {}
        }
        let ExtensionApplied { writes, outcome } = applied.map_err(FrameFailure::Halt)?;
        let mut bounded_writes = Vec::with_capacity(writes.len());
        for write in writes {
            if let Some(write) = rows.bound_write(write).map_err(FrameFailure::Halt)? {
                bounded_writes.push(write);
            }
        }
        Ok(ExtensionApplied {
            writes: bounded_writes,
            outcome,
        })
    }

    fn apply_catching_panics(
        &self,
        partition: PartitionId,
        stamp: &ExtensionStamp,
        payload: &[u8],
        reader: &PartitionBoundedReader<'_>,
    ) -> Result<ExtensionApplied, String> {
        match catch_unwind(AssertUnwindSafe(|| {
            self.applier.apply_record(partition, stamp, payload, reader)
        })) {
            Ok(Ok(applied)) => Ok(applied),
            Ok(Err(halt)) => Err(format!(
                "apply of extension record {} failed: {halt}",
                stamp.command_id
            )),
            Err(_) => Err(format!(
                "apply of extension record {} panicked",
                stamp.command_id
            )),
        }
    }
}

/// Returns the record's stamp and payload, or the detail that halts the partition.
fn decode_extension_record(
    hasher: &PartitionHasher,
    partition: PartitionId,
    record: &Bytes,
) -> Result<(ExtensionStamp, Bytes), String> {
    let record = LogRecord::decode(record.clone())
        .map_err(|error| format!("undecodable log record: {error}"))?;
    let extension_record = match record.body {
        Some(log_record::Body::ExtensionRecord(extension_record)) => extension_record,
        Some(log_record::Body::Flow(_)) => {
            return Err("a node that applies extension records read a Flow command".to_owned());
        }
        None => return Err("log record has no command".to_owned()),
    };
    let routing_hash = FlowHash(extension_record.routing_hash);
    let routed_partition = hasher.partition_of(routing_hash);
    if record.partition != u32::from(partition.0) || routed_partition != partition {
        return Err(format!(
            "extension record whose envelope names partition {} and whose routing hash selects \
             partition {} is in the frame of partition {}",
            record.partition, routed_partition.0, partition.0
        ));
    }
    let command_id = Uuid::from_slice(&extension_record.command_id)
        .map_err(|error| format!("extension record has an invalid command ID: {error}"))?;
    let stamp = ExtensionStamp {
        epoch: extension_record.epoch,
        command_id,
        proposed_at_micros: extension_record.proposed_at_micros,
        routing_hash,
    };
    Ok((stamp, extension_record.payload))
}

#[cfg(test)]
mod tests {
    use dexzd_keyspace::TenantId;
    use dexzd_protocol::dexzd::v1::{ExtensionRecord, FlowCommand};

    use super::*;

    const EPOCH: u64 = 3;

    fn hasher() -> PartitionHasher {
        PartitionHasher::new(b"extension-decode", 4)
            .expect("the key has 16 bytes and the partition count is a power of two")
    }

    fn routed_partition(hasher: &PartitionHasher, routing_key: &str) -> PartitionId {
        hasher.partition_of(hasher.flow_hash(TenantId::DEFAULT, routing_key))
    }

    fn next_partition(hasher: &PartitionHasher, partition: PartitionId) -> PartitionId {
        let next = (u32::from(partition.0) + 1) % hasher.partition_count();
        PartitionId(u16::try_from(next).expect("test partitions fit in u16"))
    }

    fn encoded_extension_record(
        hasher: &PartitionHasher,
        envelope_partition: PartitionId,
        routing_key: &str,
        command_id: Vec<u8>,
    ) -> Bytes {
        let record = LogRecord {
            partition: u32::from(envelope_partition.0),
            body: Some(log_record::Body::ExtensionRecord(ExtensionRecord {
                epoch: EPOCH,
                command_id,
                proposed_at_micros: 11,
                routing_hash: hasher.flow_hash(TenantId::DEFAULT, routing_key).0,
                payload: Bytes::from_static(b"payload"),
            })),
        };
        Bytes::from(record.encode_to_vec())
    }

    fn encoded_log_record(body: Option<log_record::Body>) -> Bytes {
        Bytes::from(LogRecord { partition: 0, body }.encode_to_vec())
    }

    #[test]
    fn decodes_a_record_of_its_own_partition() {
        let hasher = hasher();
        let partition = routed_partition(&hasher, "own");
        let command_id = Uuid::now_v7();
        let bytes =
            encoded_extension_record(&hasher, partition, "own", command_id.as_bytes().to_vec());
        let (stamp, payload) =
            decode_extension_record(&hasher, partition, &bytes).expect("the record decodes");
        assert_eq!(
            stamp,
            ExtensionStamp {
                epoch: EPOCH,
                command_id,
                proposed_at_micros: 11,
                routing_hash: hasher.flow_hash(TenantId::DEFAULT, "own"),
            }
        );
        assert_eq!(payload, Bytes::from_static(b"payload"));
    }

    #[test]
    fn rejects_a_record_whose_envelope_names_another_partition() {
        let hasher = hasher();
        let partition = routed_partition(&hasher, "envelope");
        let bytes = encoded_extension_record(
            &hasher,
            next_partition(&hasher, partition),
            "envelope",
            Uuid::now_v7().as_bytes().to_vec(),
        );
        let error = decode_extension_record(&hasher, partition, &bytes)
            .expect_err("the envelope partition differs from the frame");
        let envelope_partition = next_partition(&hasher, partition);
        assert_eq!(
            error,
            format!(
                "extension record whose envelope names partition {} and whose routing hash \
                 selects partition {} is in the frame of partition {}",
                envelope_partition.0, partition.0, partition.0
            )
        );
    }

    #[test]
    fn rejects_a_record_whose_routing_hash_selects_another_partition() {
        let hasher = hasher();
        let frame_partition = next_partition(&hasher, routed_partition(&hasher, "routed"));
        let bytes = encoded_extension_record(
            &hasher,
            frame_partition,
            "routed",
            Uuid::now_v7().as_bytes().to_vec(),
        );
        let error = decode_extension_record(&hasher, frame_partition, &bytes)
            .expect_err("the routing hash selects another partition");
        assert_eq!(
            error,
            format!(
                "extension record whose envelope names partition {} and whose routing hash \
                 selects partition {} is in the frame of partition {}",
                frame_partition.0,
                routed_partition(&hasher, "routed").0,
                frame_partition.0
            )
        );
    }

    #[test]
    fn rejects_a_flow_command() {
        let bytes = encoded_log_record(Some(log_record::Body::Flow(FlowCommand::default())));
        let error = decode_extension_record(&hasher(), PartitionId(0), &bytes)
            .expect_err("a Flow command is not an extension record");
        assert!(error.contains("read a Flow command"), "{error}");
    }

    #[test]
    fn rejects_a_record_without_a_body() {
        let error = decode_extension_record(&hasher(), PartitionId(0), &encoded_log_record(None))
            .expect_err("a record needs a body");
        assert!(error.contains("has no command"), "{error}");
    }

    #[test]
    fn rejects_a_command_id_that_is_not_sixteen_bytes() {
        let hasher = hasher();
        let partition = routed_partition(&hasher, "short-id");
        let bytes = encoded_extension_record(&hasher, partition, "short-id", vec![1, 2, 3]);
        let error = decode_extension_record(&hasher, partition, &bytes)
            .expect_err("the command ID has three bytes");
        assert!(error.contains("invalid command ID"), "{error}");
    }

    #[test]
    fn rejects_undecodable_bytes() {
        let bytes = Bytes::from_static(&[0xff, 0xff, 0xff]);
        let error = decode_extension_record(&hasher(), PartitionId(0), &bytes)
            .expect_err("the bytes are no log record");
        assert!(error.contains("undecodable log record"), "{error}");
    }
}
