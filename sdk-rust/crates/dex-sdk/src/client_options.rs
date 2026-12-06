// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::Arc;

use dex_protocol::dex::flow_service_client::FlowServiceClient;
use tonic::transport::Endpoint;

use crate::credential::{CredentialChannel, CredentialInterceptor};
use crate::{Credential, FlowServiceTlsOptions};

#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct GrpcMessageLimits(pub(crate) usize);

impl GrpcMessageLimits {
    pub(crate) fn receive_bytes(self) -> usize {
        match self.0 {
            0 => 32 << 20,
            bytes => bytes,
        }
    }

    pub(crate) fn send_bytes(self) -> usize {
        match self.0 {
            0 => usize::MAX,
            bytes => bytes,
        }
    }

    pub(crate) fn flow_service_client(
        self,
        endpoint: &Endpoint,
        credential: Option<Arc<dyn Credential>>,
    ) -> FlowServiceClient<CredentialChannel> {
        FlowServiceClient::new(CredentialChannel::new(
            endpoint.connect_lazy(),
            CredentialInterceptor::new(credential),
        ))
        .max_decoding_message_size(self.receive_bytes())
        .max_encoding_message_size(self.send_bytes())
    }
}

#[derive(Clone, Debug)]
/// Configures how a [`crate::Client`] reaches Dex.
///
/// [`ClientOptions::new`] connects to `127.0.0.1:8801` over plaintext gRPC and requires no
/// inbound Worker endpoint. All Flows use pull Workers.
pub struct ClientOptions {
    server_address: String,
    credential: Option<Arc<dyn Credential>>,
    flow_service_tls: Option<FlowServiceTlsOptions>,
    grpc_message_limits: GrpcMessageLimits,
}

impl ClientOptions {
    /// Creates options with the local Dex server default and pull Worker routing.
    pub fn new() -> Self {
        Self {
            server_address: "127.0.0.1:8801".to_string(),
            credential: None,
            flow_service_tls: None,
            grpc_message_limits: GrpcMessageLimits::default(),
        }
    }

    /// Sets the FlowService address used for every Client request.
    ///
    /// With TLS, accepts `host:port`, `dns:///host:port`, or `dns://authority/host:port`.
    pub fn server_address(mut self, value: impl Into<String>) -> Self {
        self.server_address = value.into();
        self
    }

    /// Enables TLS for every outbound Client FlowService connection.
    ///
    /// Omitted by default, preserving plaintext gRPC. Takes ownership of `value` and returns
    /// these options with TLS enabled. [`crate::Client::try_new`] validates the address,
    /// additional roots, and server name, returning [`crate::SdkError::InvalidArgument`] for
    /// invalid input. See [`FlowServiceTlsOptions`] for defaults and a complete example.
    pub fn flow_service_tls(mut self, value: FlowServiceTlsOptions) -> Self {
        self.flow_service_tls = Some(value);
        self
    }

    /// Sets the maximum size in bytes of a gRPC message sent or received by the Client.
    ///
    /// Zero is the default. It allows 32 MiB per response, matching the server's default,
    /// and leaves sends bounded by the server's receive limit. A positive `value` limits both
    /// directions, including RPC results, state reads, and blob loads. Leave room for metadata above the
    /// largest application value. To carry larger values, raise this limit and the server's
    /// `api.grpcMaxMessageBytes`. Returns the options with the message limit applied.
    ///
    /// Since 1.45.10.
    ///
    /// ```
    /// use dex_sdk::ClientOptions;
    /// let options = ClientOptions::new().grpc_max_message_bytes(64 << 20);
    /// ```
    pub fn grpc_max_message_bytes(mut self, value: usize) -> Self {
        self.grpc_message_limits = GrpcMessageLimits(value);
        self
    }

    /// Sends a bearer token before every FlowService request.
    ///
    /// The default sends no authorization metadata. The credential may be called concurrently;
    /// its error fails the request locally. The token uses the configured Dex connection. Enable
    /// TLS with [`Self::flow_service_tls`] to protect it. See [`crate::FileCredential`] for file rotation.
    pub fn credential(mut self, value: Arc<dyn Credential>) -> Self {
        self.credential = Some(value);
        self
    }

    pub(crate) fn server_address_value(&self) -> &str {
        &self.server_address
    }

    pub(crate) fn flow_service_tls_value(&self) -> Option<&FlowServiceTlsOptions> {
        self.flow_service_tls.as_ref()
    }

    pub(crate) fn grpc_message_limits(&self) -> GrpcMessageLimits {
        self.grpc_message_limits
    }

    pub(crate) fn credential_value(&self) -> Option<Arc<dyn Credential>> {
        self.credential.clone()
    }
}

impl Default for ClientOptions {
    fn default() -> Self {
        Self::new()
    }
}
