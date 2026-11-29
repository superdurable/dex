// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Blob cache entries every SDK writes and reads: `protos/conformance/blob-cache/entries.json`.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use dex_blob_cache::{BlobCache, BlobCacheConfig};
use dex_protocol::dex::flow_service_client::FlowServiceClient;
use dex_protocol::dex::{EncodedObject, LoadBlobsRequest, LoadBlobsResponse, Value, value};
use serde_json::Value as JsonValue;
use tonic::transport::Endpoint;

use super::ValueHydrator;
use crate::credential::{CredentialChannel, CredentialInterceptor};

fn fixture() -> JsonValue {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../protos/conformance/blob-cache/entries.json"
    );
    serde_json::from_slice(&std::fs::read(path).expect("read blob cache fixture"))
        .expect("parse blob cache fixture")
}

fn cases(name: &str) -> Vec<JsonValue> {
    let cases = fixture()[name]
        .as_array()
        .expect("blob cache case list")
        .clone();
    assert!(!cases.is_empty());
    cases
}

fn text(case: &JsonValue, field: &str) -> String {
    case[field]
        .as_str()
        .unwrap_or_else(|| panic!("{field} in {case}"))
        .to_owned()
}

fn bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).expect("hex byte"))
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut encoded, byte| {
        write!(encoded, "{byte:02x}").expect("writing to a String cannot fail");
        encoded
    })
}

fn blob_reference(blob: &JsonValue) -> Value {
    let blob_id = text(blob, "blobId");
    Value {
        kind: Some(if text(blob, "blobKind") == "string" {
            value::Kind::InternalBlobIdForStringValue(blob_id)
        } else {
            value::Kind::InternalBlobIdForObjValue(blob_id)
        }),
    }
}

fn hydrated_value(blob: &JsonValue) -> Value {
    Value {
        kind: Some(if text(blob, "blobKind") == "string" {
            value::Kind::StringValue(text(blob, "text"))
        } else {
            value::Kind::ObjValue(EncodedObject {
                encoding: text(blob, "encoding"),
                payload: bytes(&text(blob, "objectPayloadHex")),
            })
        }),
    }
}

fn open_cache(directory: &Path) -> Arc<BlobCache> {
    Arc::new(
        BlobCache::open(BlobCacheConfig::new(directory, 1 << 20, 0).expect("cache configuration"))
            .expect("open cache"),
    )
}

fn cached_payload_hex(cache: &BlobCache, key: &str) -> Option<String> {
    cache
        .get(key)
        .expect("read cache")
        .map(|payload| hex(&payload))
}

fn committed_files(directory: &Path) -> BTreeMap<String, String> {
    fn visit(root: &Path, directory: &Path, files: &mut BTreeMap<String, String>) {
        for entry in std::fs::read_dir(directory).expect("list cache directory") {
            let path = entry.expect("cache directory entry").path();
            if path.is_dir() {
                visit(root, &path, files);
            } else {
                let relative = path.strip_prefix(root).expect("path under the cache");
                let relative = relative
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                files.insert(
                    relative,
                    hex(&std::fs::read(&path).expect("read cache file")),
                );
            }
        }
    }
    let mut files = BTreeMap::new();
    visit(directory, &directory.join("blobs"), &mut files);
    files
}

/// Answers LoadBlobs with each fixture blob's Value.
#[derive(Clone)]
struct FixtureBlobService {
    blobs: Arc<Mutex<Vec<JsonValue>>>,
    load_blobs_calls: Arc<AtomicUsize>,
}

impl tonic::server::NamedService for FixtureBlobService {
    const NAME: &'static str = "dex.FlowService";
}

impl<RequestBody> tonic::codegen::Service<tonic::codegen::http::Request<RequestBody>>
    for FixtureBlobService
where
    RequestBody: tonic::codegen::Body + Send + 'static,
    RequestBody::Error: Into<tonic::codegen::StdError> + Send + 'static,
{
    type Response = tonic::codegen::http::Response<tonic::body::Body>;
    type Error = std::convert::Infallible;
    type Future = tonic::codegen::BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(
        &mut self,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: tonic::codegen::http::Request<RequestBody>) -> Self::Future {
        let service = self.clone();
        Box::pin(async move {
            let mut grpc = tonic::server::Grpc::new(tonic_prost::ProstCodec::default());
            Ok(grpc.unary(service, request).await)
        })
    }
}

impl tonic::server::UnaryService<LoadBlobsRequest> for FixtureBlobService {
    type Response = LoadBlobsResponse;
    type Future = tonic::codegen::BoxFuture<tonic::Response<Self::Response>, tonic::Status>;

    fn call(&mut self, request: tonic::Request<LoadBlobsRequest>) -> Self::Future {
        self.load_blobs_calls.fetch_add(1, Ordering::SeqCst);
        let blobs = self.blobs.lock().unwrap().clone();
        let mut values = std::collections::HashMap::new();
        for entry in request.into_inner().entries {
            let blob_id = match entry.blob_value.and_then(|value| value.kind) {
                Some(value::Kind::InternalBlobIdForStringValue(blob_id))
                | Some(value::Kind::InternalBlobIdForObjValue(blob_id)) => blob_id,
                unexpected => panic!("unexpected LoadBlobs entry {unexpected:?}"),
            };
            if let Some(blob) = blobs.iter().find(|blob| {
                text(blob, "flowId") == entry.flow_id && text(blob, "blobId") == blob_id
            }) {
                values.insert(blob_id, hydrated_value(blob));
            }
        }
        Box::pin(async move { Ok(tonic::Response::new(LoadBlobsResponse { values })) })
    }
}

/// Serves FixtureBlobService on a local port until `stop`.
struct FixtureServer {
    service: FixtureBlobService,
    channel: tonic::transport::Channel,
    stop: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<Result<(), tonic::transport::Error>>,
}

impl FixtureServer {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let service = FixtureBlobService {
            blobs: Arc::new(Mutex::new(Vec::new())),
            load_blobs_calls: Arc::new(AtomicUsize::new(0)),
        };
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(service.clone())
                .serve_with_incoming_shutdown(
                    tokio_stream::wrappers::TcpListenerStream::new(listener),
                    async {
                        stopped.await.unwrap();
                    },
                ),
        );
        let channel = Endpoint::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        Self {
            service,
            channel,
            stop,
            task,
        }
    }

    fn hydrator(&self, cache: &Arc<BlobCache>) -> ValueHydrator {
        ValueHydrator::new(
            FlowServiceClient::new(CredentialChannel::new(
                self.channel.clone(),
                CredentialInterceptor::new(None),
            )),
            Arc::clone(cache),
        )
    }

    fn serve(&self, blobs: Vec<JsonValue>) {
        *self.service.blobs.lock().unwrap() = blobs;
        self.service.load_blobs_calls.store(0, Ordering::SeqCst);
    }

    fn load_blobs_calls(&self) -> usize {
        self.service.load_blobs_calls.load(Ordering::SeqCst)
    }

    async fn stop(self) {
        self.stop.send(()).unwrap();
        self.task.await.unwrap().unwrap();
    }
}

#[tokio::test]
async fn hydration_writes_the_key_payload_and_file_every_sdk_writes() {
    let entries = cases("entries");
    let server = FixtureServer::start().await;
    server.serve(entries.clone());
    let directory = tempfile::tempdir().unwrap();
    let cache = open_cache(directory.path());
    let hydrator = server.hydrator(&cache);
    let mut expected_files = BTreeMap::new();
    for entry in &entries {
        let hydrated = hydrator
            .hydrate(&text(entry, "flowId"), blob_reference(entry))
            .await
            .unwrap();
        assert_eq!(hydrated, hydrated_value(entry), "{}", entry["name"]);
        assert_eq!(
            cached_payload_hex(&cache, &text(entry, "cacheKey")),
            Some(text(entry, "cachePayloadHex")),
            "{}",
            entry["name"]
        );
        expected_files.insert(text(entry, "filePath"), text(entry, "fileHex"));
    }
    assert_eq!(server.load_blobs_calls(), entries.len());
    assert_eq!(committed_files(directory.path()), expected_files);
    cache.close().unwrap();
    server.stop().await;
}

#[tokio::test]
async fn files_every_sdk_writes_are_read_as_their_exact_values() {
    let entries = cases("entries");
    let directory = tempfile::tempdir().unwrap();
    for entry in &entries {
        let path = text(entry, "filePath")
            .split('/')
            .fold(directory.path().to_path_buf(), |path, part| path.join(part));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes(&text(entry, "fileHex"))).unwrap();
    }
    let server = FixtureServer::start().await;
    let cache = open_cache(directory.path());
    let hydrator = server.hydrator(&cache);
    for entry in &entries {
        let hydrated = hydrator
            .hydrate(&text(entry, "flowId"), blob_reference(entry))
            .await
            .unwrap();
        assert_eq!(hydrated, hydrated_value(entry), "{}", entry["name"]);
    }
    assert_eq!(server.load_blobs_calls(), 0);
    cache.close().unwrap();
    server.stop().await;
}

#[tokio::test]
async fn foreign_entries_are_misses_that_load_the_value_from_dex() {
    let server = FixtureServer::start().await;
    for entry in cases("foreignEntries") {
        let name = text(&entry, "name");
        let seeded_key = text(&entry, "seededKey");
        let cache_key = text(&entry, "cacheKey");
        server.serve(vec![entry.clone()]);
        let directory = tempfile::tempdir().unwrap();
        let cache = open_cache(directory.path());
        assert!(
            cache
                .put(&seeded_key, &bytes(&text(&entry, "seededPayloadHex")))
                .unwrap(),
            "{name}"
        );
        let hydrator = server.hydrator(&cache);
        for _ in 0..2 {
            let hydrated = hydrator
                .hydrate(&text(&entry, "flowId"), blob_reference(&entry))
                .await
                .unwrap();
            assert_eq!(hydrated, hydrated_value(&entry), "{name}");
        }
        assert_eq!(
            server.load_blobs_calls(),
            1,
            "{name}: the miss loads once; the rewritten entry hits"
        );
        assert_eq!(
            cached_payload_hex(&cache, &cache_key),
            Some(text(&entry, "cachePayloadHex")),
            "{name}"
        );
        if seeded_key != cache_key {
            assert_eq!(
                cached_payload_hex(&cache, &seeded_key),
                Some(text(&entry, "seededPayloadHex")),
                "{name}"
            );
        }
        cache.close().unwrap();
    }
    server.stop().await;
}
