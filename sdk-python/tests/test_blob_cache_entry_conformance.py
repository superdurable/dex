# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Blob cache entries every SDK writes and reads: protos/conformance/blob-cache."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from dex import BlobCache, BlobCacheConfig, open_blob_cache
from dex._async_value_hydrator import AsyncValueHydrator
from dex._value_hydrator import ValueHydrator
from dex.dexpb import dex_pb2 as pb

FIXTURE_PATH = (
    Path(__file__).resolve().parents[2]
    / "protos"
    / "conformance"
    / "blob-cache"
    / "entries.json"
)
FIXTURE: dict[str, Any] = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
ENTRIES: list[dict[str, Any]] = FIXTURE["entries"]
FOREIGN_ENTRIES: list[dict[str, Any]] = FIXTURE["foreignEntries"]


def blob_reference(blob: dict[str, Any]) -> pb.Value:
    if blob["blobKind"] == "string":
        return pb.Value(internal_blob_id_for_string_value=blob["blobId"])
    return pb.Value(internal_blob_id_for_obj_value=blob["blobId"])


def hydrated_value(blob: dict[str, Any]) -> pb.Value:
    if blob["blobKind"] == "string":
        return pb.Value(string_value=blob["text"])
    return pb.Value(
        obj_value=pb.EncodedObject(
            encoding=blob["encoding"],
            payload=bytes.fromhex(blob["objectPayloadHex"]),
        )
    )


class FixtureBlobService:
    """Answers LoadBlobs with each fixture blob's Value."""

    def __init__(self, blobs: list[dict[str, Any]]) -> None:
        self.blobs = blobs
        self.load_blobs_calls = 0

    def LoadBlobs(self, request: pb.LoadBlobsRequest) -> pb.LoadBlobsResponse:
        self.load_blobs_calls += 1
        response = pb.LoadBlobsResponse()
        for entry in request.entries:
            kind = entry.blob_value.WhichOneof("kind")
            assert kind is not None
            blob_id = getattr(entry.blob_value, kind)
            matches = [
                blob
                for blob in self.blobs
                if blob["flowId"] == entry.flow_id and blob["blobId"] == blob_id
            ]
            assert matches, f"unexpected LoadBlobs entry {entry.flow_id} {blob_id}"
            response.values[blob_id].CopyFrom(hydrated_value(matches[0]))
        return response


class AsyncFixtureBlobService:
    """Serves the async hydrator from a FixtureBlobService, sharing its call count."""

    def __init__(self, service: FixtureBlobService) -> None:
        self._service = service

    async def LoadBlobs(self, request: pb.LoadBlobsRequest) -> pb.LoadBlobsResponse:
        return self._service.LoadBlobs(request)


HydrateAll = Callable[
    [BlobCache, FixtureBlobService, str, list[pb.Value]], list[pb.Value]
]


def hydrate_sync(
    cache: BlobCache, service: FixtureBlobService, flow_id: str, values: list[pb.Value]
) -> list[pb.Value]:
    return ValueHydrator(service, cache).hydrate_all(flow_id, values)  # type: ignore[arg-type]


def hydrate_async(
    cache: BlobCache, service: FixtureBlobService, flow_id: str, values: list[pb.Value]
) -> list[pb.Value]:
    hydrator = AsyncValueHydrator(AsyncFixtureBlobService(service), cache)  # type: ignore[arg-type]
    return asyncio.run(hydrator.hydrate_all(flow_id, values))


HYDRATORS = [
    pytest.param(hydrate_sync, id="sync"),
    pytest.param(hydrate_async, id="async"),
]


@pytest.fixture
def open_cache(tmp_path: Path) -> Iterator[Callable[[Path], BlobCache]]:
    caches: list[BlobCache] = []

    def opener(directory: Path) -> BlobCache:
        cache = open_blob_cache(BlobCacheConfig(str(directory), 1 << 20))
        caches.append(cache)
        return cache

    yield opener
    for cache in caches:
        cache.close()


def committed_files(directory: Path) -> dict[str, str]:
    return {
        path.relative_to(directory).as_posix(): path.read_bytes().hex()
        for path in (directory / "blobs").rglob("*")
        if path.is_file()
    }


def test_fixture_has_a_string_entry_of_about_120_bytes_and_an_object_entry() -> None:
    assert any(entry["blobKind"] == "object" for entry in ENTRIES)
    assert any(
        entry["blobKind"] == "string" and len(entry["text"].encode("utf-8")) == 120
        for entry in ENTRIES
    )


@pytest.mark.parametrize("hydrate_all", HYDRATORS)
def test_hydration_writes_the_key_payload_and_file_every_sdk_writes(
    tmp_path: Path, open_cache: Callable[[Path], BlobCache], hydrate_all: HydrateAll
) -> None:
    cache = open_cache(tmp_path)
    service = FixtureBlobService(ENTRIES)
    for entry in ENTRIES:
        hydrated = hydrate_all(cache, service, entry["flowId"], [blob_reference(entry)])
        assert hydrated == [hydrated_value(entry)], entry["name"]
        payload = cache.get(entry["cacheKey"])
        assert payload is not None and payload.hex() == entry["cachePayloadHex"]
    assert service.load_blobs_calls == len(ENTRIES)
    assert committed_files(tmp_path) == {
        entry["filePath"]: entry["fileHex"] for entry in ENTRIES
    }


@pytest.mark.parametrize("hydrate_all", HYDRATORS)
def test_files_every_sdk_writes_are_read_as_their_exact_values(
    tmp_path: Path, open_cache: Callable[[Path], BlobCache], hydrate_all: HydrateAll
) -> None:
    for entry in ENTRIES:
        path = tmp_path.joinpath(*entry["filePath"].split("/"))
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_bytes(bytes.fromhex(entry["fileHex"]))
    cache = open_cache(tmp_path)
    service = FixtureBlobService([])
    for entry in ENTRIES:
        hydrated = hydrate_all(cache, service, entry["flowId"], [blob_reference(entry)])
        assert hydrated == [hydrated_value(entry)], entry["name"]
    assert service.load_blobs_calls == 0


@pytest.mark.parametrize("hydrate_all", HYDRATORS)
@pytest.mark.parametrize(
    "entry", FOREIGN_ENTRIES, ids=[entry["name"] for entry in FOREIGN_ENTRIES]
)
def test_foreign_entry_is_a_miss_that_loads_the_value_from_dex(
    tmp_path: Path,
    open_cache: Callable[[Path], BlobCache],
    hydrate_all: HydrateAll,
    entry: dict[str, Any],
) -> None:
    cache = open_cache(tmp_path)
    assert cache.put(entry["seededKey"], bytes.fromhex(entry["seededPayloadHex"]))
    service = FixtureBlobService([entry])
    for _ in range(2):
        hydrated = hydrate_all(cache, service, entry["flowId"], [blob_reference(entry)])
        assert hydrated == [hydrated_value(entry)]
    assert (
        service.load_blobs_calls == 1
    ), "the miss loads once; the rewritten entry hits"
    payload = cache.get(entry["cacheKey"])
    assert payload is not None and payload.hex() == entry["cachePayloadHex"]
    if entry["seededKey"] != entry["cacheKey"]:
        seeded = cache.get(entry["seededKey"])
        assert seeded is not None and seeded.hex() == entry["seededPayloadHex"]
