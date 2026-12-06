/*
 * Legacy Materials in this file remain under their original licenses.
 * See LEGACY_NOTICES.md.
 */

/*
 * Modifications Copyright (c) 2026 Super Durable, Inc.
 *
 * Modifications after the Legacy Cutoff are licensed under the
 * Sustainable Use License 1.0.
 * Legacy Materials remain under their original licenses.
 * See LICENSE and LEGACY_NOTICES.md.
 */

package io.superdurable.dex;

import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Configures a synchronous {@link Client} connection and value mapper.
 *
 * <p>The client connects to the Dex server over plaintext gRPC unless flowServiceTls is set.
 * Its default server address is {@code localhost:8801}. Flow invocations route to pull Workers automatically.
 * The default Jackson mapper discovers installed modules; pass a configured mapper when
 * application values require custom serialization.
 * A credential sends a bearer token with each FlowService call. By default no token is sent.
 *
 * <pre>{@code
 * ClientOptions options = new ClientOptions(
 *         "dex.example.com:8801",
 *         applicationObjectMapper);
 * }</pre>
 */
public final class ClientOptions {
    private final String serverAddress;
    private final ObjectMapper objectMapper;
    private final Credential credential;
    private final FlowServiceTlsOptions flowServiceTls;
    private final int grpcMaxMessageBytes;

    /** Creates options for {@code localhost:8801} with the default Jackson mapper. */
    public ClientOptions() {
        this("localhost:8801", new ObjectMapper().findAndRegisterModules());
    }

    /**
     * Creates options for a Dex server with default worker routing and serialization.
     *
     * @param serverAddress the gRPC target understood by {@code ManagedChannelBuilder}
     */
    public ClientOptions(final String serverAddress) {
        this(serverAddress, new ObjectMapper().findAndRegisterModules());
    }

    /**
     * Creates options with explicit transport and serialization settings.
     *
     * @param serverAddress the Dex gRPC target
     * @param objectMapper the nonnull Jackson mapper used for application values
     * @throws IllegalArgumentException if {@code objectMapper} is {@code null}
     */
    public ClientOptions(
            final String serverAddress,
            final ObjectMapper objectMapper) {
        this(serverAddress, objectMapper, null, null, 0);
    }

    private ClientOptions(
            final String serverAddress,
            final ObjectMapper objectMapper,
            final Credential credential,
            final FlowServiceTlsOptions flowServiceTls,
            final int grpcMaxMessageBytes) {
        if (objectMapper == null) {
            throw new IllegalArgumentException("objectMapper is required");
        }
        this.serverAddress = serverAddress;
        this.objectMapper = objectMapper;
        this.credential = credential;
        this.flowServiceTls = flowServiceTls;
        this.grpcMaxMessageBytes = grpcMaxMessageBytes;
    }

    /**
     * Creates a builder with local development defaults.
     *
     * <p>Use the builder to attach a {@link Credential} without changing existing constructor
     * call sites. No credential is sent unless one is configured.
     *
     * <pre>{@code
     * ClientOptions options = ClientOptions.newBuilder()
     *         .serverAddress("dex:8801")
     *         .credential(new FileCredential("/var/run/secrets/dex/token"))
     *         .build();
     * }</pre>
     *
     * @return a new mutable builder
     */
    public static Builder newBuilder() {
        return new Builder();
    }

    String getServerAddress() {
        return serverAddress;
    }

    ObjectMapper getObjectMapper() {
        return objectMapper;
    }

    Credential getCredential() {
        return credential;
    }

    FlowServiceTlsOptions getFlowServiceTls() {
        return flowServiceTls;
    }

    int getGrpcMaxMessageBytes() {
        return grpcMaxMessageBytes;
    }

    /** Builds immutable Client options. */
    public static final class Builder {
        private String serverAddress = "localhost:8801";
        private ObjectMapper objectMapper = new ObjectMapper().findAndRegisterModules();
        private Credential credential;
        private FlowServiceTlsOptions flowServiceTls;
        private int grpcMaxMessageBytes;

        private Builder() {
        }

        /**
         * Sets the Dex gRPC server target.
         *
         * @param value the server target; the default is {@code localhost:8801}
         * @return this builder
         */
        public Builder serverAddress(final String value) {
            this.serverAddress = value;
            return this;
        }

        /**
         * Enables verified TLS for the outbound FlowService connection.
         *
         * <p>The default null keeps plaintext. An empty TLS builder uses JDK default trust roots.
         * See {@link FlowServiceTlsOptions} for supported addresses, additional roots, server name
         * overrides, connection errors, and a complete Client and Worker example.
         *
         * @param value the immutable TLS settings, or null for plaintext
         * @return this builder
         */
        public Builder flowServiceTls(final FlowServiceTlsOptions value) {
            this.flowServiceTls = value;
            return this;
        }

        /**
         * Sets the maximum size in bytes of a gRPC message sent or received by the Client.
         *
         * <p>Zero is the default. It allows 32 MiB per response, matching the server's default,
         * and leaves sends bounded by the server's receive limit. A positive value limits both
         * directions, including RPC results, state reads, and blob loads. Leave room for metadata above the largest
         * application value. To carry larger values, raise this limit and the server's
         * {@code api.grpcMaxMessageBytes}.
         *
         * <pre>{@code
         * ClientOptions options = ClientOptions.newBuilder()
         *         .grpcMaxMessageBytes(64 << 20)
         *         .build();
         * }</pre>
         *
         * @param value zero for the default, or a positive limit in bytes
         * @return this builder
         * @throws IllegalArgumentException if value is negative
         * @since 1.45.3
         */
        public Builder grpcMaxMessageBytes(final int value) {
            this.grpcMaxMessageBytes = GrpcMessageLimits.validateConfiguredBytes(value);
            return this;
        }

        /**
         * Sets the Jackson mapper for application values.
         *
         * @param value a nonnull mapper
         * @return this builder
         * @throws IllegalArgumentException if value is null
         */
        public Builder objectMapper(final ObjectMapper value) {
            if (value == null) {
                throw new IllegalArgumentException("objectMapper is required");
            }
            this.objectMapper = value;
            return this;
        }

        /**
         * Sets the token source for every Client FlowService call.
         *
         * <p>The source can be called concurrently and must not block. A failure prevents Dex
         * contact and throws {@link io.superdurable.dex.exceptions.DexServiceException} with gRPC
         * {@code UNAUTHENTICATED}. The default {@code null} sends no authorization metadata. See
         * the builder example above.
         *
         * @param value the credential, or {@code null} to send no token
         * @return this builder
         */
        public Builder credential(final Credential value) {
            this.credential = value;
            return this;
        }

        /**
         * Builds immutable options for a Client.
         *
         * @return the configured options
         * @throws IllegalArgumentException if the mapper is null
         */
        public ClientOptions build() {
            return new ClientOptions(serverAddress, objectMapper, credential, flowServiceTls, grpcMaxMessageBytes);
        }
    }
}
