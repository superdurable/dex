// Portions of this file are derived from indeedeng/iwf-java-sdk.
// Those portions are licensed under the Apache License, Version 2.0.
// See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
//
// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications are licensed under the Sustainable Use License 1.0.
// Third-Party Materials remain under the Apache License, Version 2.0.
// See LICENSE and LEGACY_NOTICES.md.

use std::sync::Arc;

use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, Registry, StopFlowOptions};

use crate::grpc_message_size_workflow::{
    ATTRIBUTE_BYTES, FIRST, GrpcMessageSizeFlow, SECOND, THIRD,
};
use crate::support::{self, DexDevTestEnvironment};

#[test]
#[ignore = "requires dexcli dev"]
fn client_and_worker_hydrate_three_twelve_mebibyte_attributes() {
    let flow_id = support::flow_id("rust-grpc-size");
    {
        let writer = DexDevTestEnvironment::start(Registry::new().register(GrpcMessageSizeFlow));
        writer
            .client
            .start_flow(&GrpcMessageSizeFlow, &flow_id, ())
            .expect("start message size Flow");
        let measured = writer
            .client
            .invoke_rpc(
                &flow_id,
                GrpcMessageSizeFlow::MEASURE_PAYLOAD,
                "x".repeat(5 << 20),
            )
            .expect("send a task payload above 4 MiB to the Worker");
        assert_eq!(measured, 5 << 20);
        for index in 0..3 {
            writer
                .client
                .invoke_rpc(&flow_id, GrpcMessageSizeFlow::WRITE_LARGE_ATTRIBUTE, index)
                .expect("write large Attribute separately");
        }
    }

    let directory = tempfile::tempdir().expect("fresh Client cache directory");
    let cache = Arc::new(
        BlobCache::open(BlobCacheConfig::new(directory.path(), 1 << 20, 0).unwrap()).unwrap(),
    );
    let registry = Registry::new().register(GrpcMessageSizeFlow).unwrap();
    let options = ClientOptions::new().server_address(support::server_address());
    let client = Client::new(registry.clone(), Arc::clone(&cache), options.clone());
    let (first, second, third) = client
        .get_attributes(&flow_id, (&FIRST, &SECOND, &THIRD))
        .expect("hydrate three large Attributes in one read");
    for (value, marker) in [(first, 'a'), (second, 'b'), (third, 'c')] {
        let value = value.expect("Attribute is present");
        assert_eq!(value.len(), ATTRIBUTE_BYTES);
        assert!(value.starts_with(marker));
    }

    let limited = Client::new(registry, cache, options.grpc_max_message_bytes(4 << 20));
    let oversized = limited
        .get_attributes(&flow_id, (&FIRST,))
        .expect_err("one blob exceeds the configured receive limit");
    let detail = oversized.service_error().expect("gRPC failure").detail();
    assert!(detail.contains(&flow_id), "{detail}");
    assert!(detail.contains("blob \""), "{detail}");
    assert!(detail.contains("4194304"), "{detail}");

    let reader = DexDevTestEnvironment::start(Registry::new().register(GrpcMessageSizeFlow));
    let total = reader
        .client
        .invoke_rpc_without_input(&flow_id, GrpcMessageSizeFlow::SUM_ATTRIBUTE_LENGTHS)
        .expect("hydrate three large Attributes on a fresh Worker");
    assert_eq!(total, 3 * ATTRIBUTE_BYTES);
    client
        .stop_flow(&flow_id, StopFlowOptions::cancel())
        .expect("stop message size Flow");
}
