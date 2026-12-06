// Portions of this file are derived from indeedeng/iwf-java-sdk.
// Those portions are licensed under the Apache License, Version 2.0.
// See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
//
// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications are licensed under the Sustainable Use License 1.0.
// Third-Party Materials remain under the Apache License, Version 2.0.
// See LICENSE and LEGACY_NOTICES.md.

use std::sync::LazyLock;

use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, RpcResult,
};

pub(crate) const ATTRIBUTE_BYTES: usize = 12 << 20;
pub(crate) static FIRST: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("message-size-first"));
pub(crate) static SECOND: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("message-size-second"));
pub(crate) static THIRD: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("message-size-third"));

pub(crate) struct GrpcMessageSizeFlow;

impl GrpcMessageSizeFlow {
    pub(crate) const WRITE_LARGE_ATTRIBUTE: Rpc<u32, ()> = Rpc::new("write_large_attribute");
    pub(crate) const SUM_ATTRIBUTE_LENGTHS: Rpc<(), usize> = Rpc::new("sum_attribute_lengths");
    pub(crate) const MEASURE_PAYLOAD: Rpc<String, usize> = Rpc::new("measure_payload");

    fn write_large_attribute(&self, context: &mut Context, index: u32) -> HandlerResult<()> {
        let (attribute, marker) = [(&*FIRST, "a"), (&*SECOND, "b"), (&*THIRD, "c")][index as usize];
        attribute.set(context, marker.repeat(ATTRIBUTE_BYTES))
    }

    fn sum_attribute_lengths(&self, context: &mut Context) -> HandlerResult<RpcResult<usize>> {
        let mut total = 0;
        for attribute in [&*FIRST, &*SECOND, &*THIRD] {
            total += attribute.get(context)?.expect("Attribute is present").len();
        }
        Ok(RpcResult::new(total))
    }

    fn measure_payload(
        &self,
        _context: &mut Context,
        payload: String,
    ) -> HandlerResult<RpcResult<usize>> {
        Ok(RpcResult::new(payload.len()))
    }
}

impl Flow for GrpcMessageSizeFlow {
    type StartInput = ();

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&FIRST)
            .attribute(&SECOND)
            .attribute(&THIRD)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(Self::WRITE_LARGE_ATTRIBUTE, Self::write_large_attribute)
            .function_without_input(Self::SUM_ATTRIBUTE_LENGTHS, Self::sum_attribute_lengths)
            .function(Self::MEASURE_PAYLOAD, Self::measure_payload)
    }
}
