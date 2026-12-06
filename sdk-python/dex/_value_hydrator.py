# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from typing import cast

import grpc

from dex._message_size import is_grpc_message_size_error
from dex._payload_message_codec import (
    RESERVED_ENCODING_PREFIX,
    PayloadMessageCodec,
    PayloadScope,
)
from dex.blob_cache import BlobCache
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc
from dex.payload_encryption import PayloadContext
from dex.runtime_errors import BlobMessageTooLargeError

# The server rejects more than 1000 entries while history offload is on.
_MAX_LOAD_BLOBS_ENTRIES = 1000

_LOGGER = logging.getLogger(__name__)


def _is_hard_delete_blob_id(blob_id: str) -> bool:
    return blob_id.startswith(("hd/", "hd1|"))


class BlobHydrationError(RuntimeError):
    """SDK-generated blob loading failure; the Server matches its plaintext text."""


# Only exceptions that Worker request hydration raised carry this token.
_SDK_HYDRATION_FAILURE_TOKEN = object()
_SDK_HYDRATION_FAILURE_ATTRIBUTE = "_dex_sdk_hydration_failure"
_SDK_HYDRATION_FAILURE_TYPES = (BlobHydrationError, BlobMessageTooLargeError)


@contextmanager
def sdk_hydration_failures() -> Iterator[None]:
    """Mark blob failures raised inside the block as raised by Worker request hydration."""
    try:
        yield
    except _SDK_HYDRATION_FAILURE_TYPES as failure:
        with suppress(Exception):
            vars(failure)[
                _SDK_HYDRATION_FAILURE_ATTRIBUTE
            ] = _SDK_HYDRATION_FAILURE_TOKEN
        raise


def is_sdk_hydration_failure(failure: BaseException) -> bool:
    """Return whether Worker request hydration raised ``failure``, never raising.

    A handler can raise the same types, but it cannot hold the token.
    """
    if not issubclass(type(failure), _SDK_HYDRATION_FAILURE_TYPES):
        return False
    try:
        marker = vars(failure).get(_SDK_HYDRATION_FAILURE_ATTRIBUTE)
    except BaseException:
        return False
    return marker is _SDK_HYDRATION_FAILURE_TOKEN


def worker_request_payload_scope(flow_type: str, context: pb.Context) -> PayloadScope:
    return PayloadScope(
        PayloadContext(flow_type, context.flow_id), context.step_execution_id
    )


@dataclass
class _PendingBlob:
    flow_id: str
    blob_id: str
    is_object: bool
    request: pb.Value
    indexes: list[int] = field(default_factory=list)
    hydrated: pb.Value | None = None


class ValueHydrator:
    def __init__(
        self,
        service: dex_pb2_grpc.FlowServiceStub,
        cache: BlobCache,
        payloads: PayloadMessageCodec | None = None,
    ) -> None:
        self._service = service
        self._cache = cache
        self._payloads = payloads or PayloadMessageCodec(None)

    def hydrate(
        self,
        flow_id: str,
        value: pb.Value,
        payload_context: PayloadContext | None = None,
    ) -> pb.Value:
        return self.hydrate_all(flow_id, [value], payload_context)[0]

    def hydrate_all(
        self,
        flow_id: str,
        values: list[pb.Value],
        payload_context: PayloadContext | None = None,
    ) -> list[pb.Value]:
        """Load blobs, then decrypt envelopes; the blob cache keeps ciphertext.

        ``payload_context`` defaults to ``flow_id`` with an unknown Flow type.
        """
        hydrated = self._hydrate_blobs(flow_id, values)
        decoded = self._payloads.decode_values(
            hydrated, payload_context or PayloadContext("", flow_id)
        )
        for value in decoded:
            self._validate_concrete(value)
        return decoded

    def flow_result(
        self,
        flow_id: str,
        result: pb.FlowResult,
        payload_context: PayloadContext,
    ) -> pb.FlowResult:
        values = [output.completed_step_output for output in result.results]
        hydrated = self._hydrate_blobs(flow_id, values)
        mapped = pb.FlowResult()
        mapped.CopyFrom(result)
        for output, value in zip(mapped.results, hydrated):
            output.completed_step_output.CopyFrom(value)
        return self._payloads.decode_message(mapped, PayloadScope(payload_context))

    def _hydrate_blobs(self, flow_id: str, values: list[pb.Value]) -> list[pb.Value]:
        return self.hydrate_all_for_flows([(flow_id, value) for value in values])

    def hydrate_all_for_flows(
        self,
        flow_values: list[tuple[str, pb.Value]],
    ) -> list[pb.Value]:
        values = [value for _, value in flow_values]
        hydrated = list(values)
        pending: dict[tuple[str, str, bool], _PendingBlob] = {}
        for index, (flow_id, value) in enumerate(flow_values):
            if not flow_id:
                raise ValueError(f"Flow ID at index {index} is required")
            key = self._blob_key(value)
            if key is None:
                self._validate_concrete(value)
                continue
            flow_blob_key = (flow_id, key[0], key[1])
            blob = pending.get(flow_blob_key)
            if blob is None:
                blob = _PendingBlob(flow_id, key[0], key[1], value)
                pending[flow_blob_key] = blob
            blob.indexes.append(index)

        misses: list[_PendingBlob] = []
        for blob in pending.values():
            concrete = self._read_cache(blob)
            if concrete is None:
                misses.append(blob)
            else:
                blob.hydrated = concrete
        self._load_misses(misses)

        for blob in pending.values():
            if blob.hydrated is None:
                raise BlobHydrationError(f"blob was not hydrated: {blob.blob_id}")
            for index in blob.indexes:
                hydrated[index] = blob.hydrated
        return hydrated

    def wait_for_request(
        self,
        request: pb.InvokeWaitForMethodRequest,
    ) -> pb.InvokeWaitForMethodRequest:
        result = pb.InvokeWaitForMethodRequest()
        result.CopyFrom(request)
        has_heartbeat = request.context.HasField("last_heartbeat_value")
        values = [request.step_input]
        if has_heartbeat:
            values.append(request.context.last_heartbeat_value)
        values.extend(entry.value for entry in request.attributes)
        channel_messages = [
            message
            for channel_values in request.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        values.extend(message.value for message in channel_messages)
        hydrated = iter(self._hydrate_blobs(request.context.flow_id, values))
        result.step_input.CopyFrom(next(hydrated))
        if has_heartbeat:
            result.context.last_heartbeat_value.CopyFrom(next(hydrated))
        for entry in result.attributes:
            entry.value.CopyFrom(next(hydrated))
        result_messages = [
            message
            for channel_values in result.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        for message in result_messages:
            message.value.CopyFrom(next(hydrated))
        return self._payloads.decode_message(
            result, worker_request_payload_scope(request.flow_type, request.context)
        )

    def execute_request(
        self,
        request: pb.InvokeExecuteMethodRequest,
    ) -> pb.InvokeExecuteMethodRequest:
        result = pb.InvokeExecuteMethodRequest()
        result.CopyFrom(request)
        has_step_input = request.HasField("step_input")
        has_heartbeat = request.context.HasField("last_heartbeat_value")
        values = [request.step_input] if has_step_input else []
        if has_heartbeat:
            values.append(request.context.last_heartbeat_value)
        values.extend(entry.value for entry in request.attributes)
        values.extend(entry.value for entry in request.step_exe_locals)
        channel_messages = [
            message
            for channel_values in request.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        values.extend(message.value for message in channel_messages)
        for channel_result in request.condition_results.channel_results:
            values.extend(channel_result.values)
        for flow_result in request.condition_results.sub_flow_results:
            values.extend(
                completion.completed_step_output for completion in flow_result.results
            )
        hydrated = iter(self._hydrate_blobs(request.context.flow_id, values))
        if has_step_input:
            result.step_input.CopyFrom(next(hydrated))
        if has_heartbeat:
            result.context.last_heartbeat_value.CopyFrom(next(hydrated))
        for entry in result.attributes:
            entry.value.CopyFrom(next(hydrated))
        for entry in result.step_exe_locals:
            entry.value.CopyFrom(next(hydrated))
        result_messages = [
            message
            for channel_values in result.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        for message in result_messages:
            message.value.CopyFrom(next(hydrated))
        for channel_result in result.condition_results.channel_results:
            for value in channel_result.values:
                value.CopyFrom(next(hydrated))
        for flow_result in result.condition_results.sub_flow_results:
            for completion in flow_result.results:
                completion.completed_step_output.CopyFrom(next(hydrated))
        return self._payloads.decode_message(
            result, worker_request_payload_scope(request.flow_type, request.context)
        )

    def rpc_request(
        self,
        request: pb.InvokeWorkerRPCRequest,
    ) -> pb.InvokeWorkerRPCRequest:
        result = pb.InvokeWorkerRPCRequest()
        result.CopyFrom(request)
        # Released TypeScript Clients leave the input of an input-free RPC unset.
        has_input = request.HasField("input")
        values = [request.input] if has_input else []
        values.extend(entry.value for entry in request.attributes)
        channel_messages = [
            message
            for channel_values in request.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        values.extend(message.value for message in channel_messages)
        hydrated_entries = iter(self._hydrate_blobs(request.context.flow_id, values))
        if has_input:
            result.input.CopyFrom(next(hydrated_entries))
        for entry in result.attributes:
            entry.value.CopyFrom(next(hydrated_entries))
        result_messages = [
            message
            for channel_values in result.loaded_channel_messages.values()
            for message in channel_values.messages
        ]
        for message in result_messages:
            message.value.CopyFrom(next(hydrated_entries))
        return self._payloads.decode_message(
            result, worker_request_payload_scope(request.flow_type, request.context)
        )

    def _load_misses(self, misses: list[_PendingBlob]) -> None:
        if not misses:
            return
        values = self._load_blob_values(misses)
        for miss in misses:
            concrete = values.get(miss.blob_id)
            if concrete is None:
                raise BlobHydrationError(f"LoadBlobs omitted blob {miss.blob_id}")
            self._validate_hydrated(miss, concrete)
            miss.hydrated = concrete
            self._write_cache(miss, concrete)

    def _load_blob_values(self, misses: list[_PendingBlob]) -> dict[str, pb.Value]:
        """Load blobs, halving a batch whose response exceeds a gRPC size limit."""
        if len(misses) > _MAX_LOAD_BLOBS_ENTRIES:
            values: dict[str, pb.Value] = {}
            for start in range(0, len(misses), _MAX_LOAD_BLOBS_ENTRIES):
                values.update(
                    self._load_blob_values(
                        misses[start : start + _MAX_LOAD_BLOBS_ENTRIES]
                    )
                )
            return values
        try:
            response = self._service.LoadBlobs(
                pb.LoadBlobsRequest(
                    entries=[
                        pb.LoadBlobRequestEntry(
                            flow_id=miss.flow_id,
                            blob_value=miss.request,
                        )
                        for miss in misses
                    ]
                )
            )
        except grpc.RpcError as error:
            if not is_grpc_message_size_error(error):
                raise
            if len(misses) == 1:
                raise BlobMessageTooLargeError(
                    misses[0].flow_id,
                    misses[0].blob_id,
                    cast(grpc.Call, error).details() or str(error),
                ) from error
            half = len(misses) // 2
            values = self._load_blob_values(misses[:half])
            values.update(self._load_blob_values(misses[half:]))
            return values
        return dict(response.values)

    def _read_cache(self, blob: _PendingBlob) -> pb.Value | None:
        if _is_hard_delete_blob_id(blob.blob_id):
            return None
        try:
            payload = self._cache.get(self._cache_key(blob))
            if payload is None:
                return None
            if blob.is_object:
                concrete = pb.Value(obj_value=pb.EncodedObject.FromString(payload))
            else:
                concrete = pb.Value(string_value=payload.decode("utf-8"))
            self._validate_hydrated(blob, concrete)
            return concrete
        except Exception:
            _LOGGER.warning("cannot read cached blob %s", blob.blob_id, exc_info=True)
            try:
                self._cache.delete(self._cache_key(blob))
            except Exception:
                _LOGGER.warning(
                    "cannot delete cached blob %s",
                    blob.blob_id,
                    exc_info=True,
                )
            return None

    def _write_cache(self, blob: _PendingBlob, concrete: pb.Value) -> None:
        if _is_hard_delete_blob_id(blob.blob_id):
            return
        try:
            payload = (
                concrete.obj_value.SerializeToString()
                if blob.is_object
                else concrete.string_value.encode("utf-8")
            )
            self._cache.put(self._cache_key(blob), payload)
        except Exception:
            _LOGGER.warning("cannot cache blob %s", blob.blob_id, exc_info=True)

    @staticmethod
    def _blob_key(value: pb.Value) -> tuple[str, bool] | None:
        kind = value.WhichOneof("kind")
        if kind == "internal_blob_id_for_string_value":
            blob_id = value.internal_blob_id_for_string_value
            if not blob_id:
                raise ValueError("blob ID is required")
            return blob_id, False
        if kind == "internal_blob_id_for_obj_value":
            blob_id = value.internal_blob_id_for_obj_value
            if not blob_id:
                raise ValueError("blob ID is required")
            return blob_id, True
        return None

    @staticmethod
    def _cache_key(blob: _PendingBlob) -> str:
        return f"{len(blob.flow_id)}:{blob.flow_id}{blob.blob_id}"

    @staticmethod
    def _validate_hydrated(blob: _PendingBlob, value: pb.Value) -> None:
        expected = "obj_value" if blob.is_object else "string_value"
        if value.WhichOneof("kind") != expected:
            raise BlobHydrationError(
                f"blob {blob.blob_id} hydrated to {value.WhichOneof('kind')}"
            )
        ValueHydrator._validate_concrete(value)

    @staticmethod
    def _validate_concrete(value: pb.Value) -> None:
        kind = value.WhichOneof("kind")
        if kind in ("string_value", "int_value", "bool_value", "null_value"):
            return
        if kind == "double_value":
            import math

            if not math.isfinite(value.double_value):
                raise ValueError("non-finite numbers are unsupported")
            return
        if kind == "obj_value":
            encoding = value.obj_value.encoding
            # Envelopes pass through so the payload codec can decrypt them.
            if encoding not in ("json", "raw") and not encoding.startswith(
                RESERVED_ENCODING_PREFIX
            ):
                raise ValueError(
                    f"unsupported object encoding {value.obj_value.encoding}"
                )
            return
        raise ValueError("Value has no concrete kind")
