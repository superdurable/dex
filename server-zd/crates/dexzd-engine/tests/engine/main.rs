// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Engine tests with paused time, in-memory object storage, and a counting applier.

mod application_version_seal;
mod application_version_seal_outcomes;
mod clone_fork;
mod commit_path;
mod embedding_application;
mod eventual_snapshot_retention;
mod extension_record_fencing;
mod extension_record_partition_rows;
mod extension_records;
mod fake_embedding_application;
mod harness;
mod history_offload_mode;
mod hot_standby;
mod hot_standby_faults;
mod hot_standby_takeover;
mod lease_lifecycle;
mod lease_validity_gate;
mod log_replay;
mod node_identity;
mod recovery;
mod restart_replay;
mod search_outbox;
mod snapshot_fencing;
mod snapshot_node_meta;
mod snapshots;
mod standby_takeover;
mod startup_read_retry;
mod time_travel;
