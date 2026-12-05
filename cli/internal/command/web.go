// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package command

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	dexweb "github.com/superdurable/dex/web"
	"github.com/superdurable/dex/web/assets"
)

const (
	defaultWebBindAddress = "127.0.0.1"
	defaultWebPort        = 8802
	webShutdownTimeout    = 10 * time.Second
	webOperation          = "web"
)

type webOptions struct {
	bindAddress            string
	webPort                int
	historyWaitTimeout     time.Duration
	flowRenderingDirectory string
	// flowDefinitionCacheDirectory defaults empty, a directory under the system temp directory.
	flowDefinitionCacheDirectory string
	flowDefinitionCacheMaxBytes  int64
	// allowedHosts defaults empty; it is the comma-separated --allowed-hosts value.
	allowedHosts      string
	shouldOpenBrowser bool
}

func (a *App) executeWeb(ctx context.Context, args []string, options options) error {
	flags := newFlagSet("dexcli web", a.stderr)
	addCommonFlags(flags, &options)
	parsedWebOptions := webOptions{
		bindAddress:       defaultWebBindAddress,
		webPort:           defaultWebPort,
		shouldOpenBrowser: true,
	}
	flags.StringVar(&parsedWebOptions.bindAddress, "bind-address", parsedWebOptions.bindAddress, "Dex Web bind address")
	flags.IntVar(&parsedWebOptions.webPort, "web-port", parsedWebOptions.webPort, "Dex Web port")
	flags.DurationVar(&parsedWebOptions.historyWaitTimeout, "history-wait-timeout", dexweb.DefaultHistoryWaitTimeout, "maximum wait for new Flow history events")
	flags.StringVar(
		&parsedWebOptions.flowRenderingDirectory,
		"flow-rendering-dir",
		"",
		"directory containing Flow Definition Graph JSON files",
	)
	flags.StringVar(&parsedWebOptions.flowDefinitionCacheDirectory, "flow-definition-cache-dir", "",
		"directory of the uploaded Flow definition disk cache")
	flags.Int64Var(&parsedWebOptions.flowDefinitionCacheMaxBytes, "flow-definition-cache-max-bytes", dexweb.DefaultFlowDefinitionCacheMaxBytes,
		"size cap of the uploaded Flow definition disk cache in bytes; 0 turns the cache off")
	flags.StringVar(&parsedWebOptions.allowedHosts, "allowed-hosts", "", "comma-separated extra host names that /api requests may use")
	flags.BoolVar(&parsedWebOptions.shouldOpenBrowser, "open", parsedWebOptions.shouldOpenBrowser, "open Dex Web after startup")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printWebUsage(a.stdout)
			return nil
		}
		return newUsageError(webOperation, err)
	}
	if flags.NArg() != 0 {
		return newUsageError(webOperation, fmt.Errorf("unexpected arguments: %v", flags.Args()))
	}
	if err := options.validate(); err != nil {
		return newUsageError(webOperation, err)
	}
	if parsedWebOptions.webPort < 0 || parsedWebOptions.webPort > 65535 {
		return newUsageError(webOperation, fmt.Errorf("web-port must be between 0 and 65535"))
	}
	if err := dexweb.ValidateHistoryWaitTimeout(parsedWebOptions.historyWaitTimeout); err != nil {
		return newUsageError(webOperation, err)
	}
	if err := dexweb.ValidateFlowDefinitionCacheMaxBytes(parsedWebOptions.flowDefinitionCacheMaxBytes); err != nil {
		return newUsageError(webOperation, err)
	}
	return a.serveWeb(ctx, options, parsedWebOptions)
}

// flowDefinitionCacheServerIdentity names the Dex Server and the credential settings that pick its tenant.
// A credential or API key given by value contributes only its SHA-256 digest. Pass options from
// withAPIKeyFileRead, so an API key file contributes the digest of the key read, not its path. A credential
// file refreshes while running, so it contributes its path; it must keep one principal while the cache holds entries.
func flowDefinitionCacheServerIdentity(options options) string {
	absolutePath := func(path string) string {
		if absolute, err := filepath.Abs(path); err == nil && path != "" {
			return absolute
		}
		return path
	}
	valueDigest := func(value string) string {
		if value == "" {
			return ""
		}
		digest := sha256.Sum256([]byte(value))
		return hex.EncodeToString(digest[:])
	}
	return strings.Join([]string{
		"dexcli web",
		"server=" + options.server,
		"tls=" + strconv.FormatBool(options.isTLSEnabled),
		"tls-server-name=" + options.tlsServerName,
		"credential-file=" + absolutePath(options.credentialFile),
		"credential-sha256=" + valueDigest(options.credential),
		"api-key-file=" + absolutePath(options.apiKeyFile),
		"api-key-sha256=" + valueDigest(options.apiKey),
		"token-url=" + options.tokenURL,
		"server-id=" + options.serverID,
	}, "\n")
}

// serveWeb keeps the FlowService connection for the server lifetime; --timeout bounds only startup checks.
func (a *App) serveWeb(ctx context.Context, options options, webOptions webOptions) (runErr error) {
	options, err := options.withAPIKeyFileRead()
	if err != nil {
		return newOperationError("connect", err)
	}
	connection, err := newServerConnection(options, "FlowService")
	if err != nil {
		return newOperationError("connect", err)
	}
	defer func() {
		if closeErr := connection.Close(); closeErr != nil {
			runErr = errors.Join(runErr, newOperationError("close", closeErr))
		}
	}()
	client := dexpb.NewFlowServiceClient(connection)
	if err := checkWebFlowServiceHealth(ctx, options, client); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	a.warnIncompatibleServerProtocol(ctx, options, client)
	if ctx.Err() != nil {
		return nil
	}
	server, err := dexweb.NewServer(
		&dexweb.Config{
			BindAddress:            webOptions.bindAddress,
			Port:                   webOptions.webPort,
			HistoryWaitTimeout:     webOptions.historyWaitTimeout,
			FlowRenderingDirectory: webOptions.flowRenderingDirectory,

			FlowDefinitionCacheDirectory:      webOptions.flowDefinitionCacheDirectory,
			FlowDefinitionCacheMaxBytes:       webOptions.flowDefinitionCacheMaxBytes,
			FlowDefinitionCacheServerIdentity: flowDefinitionCacheServerIdentity(options),

			ConnectorSetupEnabled: false,
			AllowedHosts:          dexweb.SplitAllowedHosts(webOptions.allowedHosts),
			WebVersion:            "dexcli " + a.artifactVersion,
		},
		client,
		assets.Files,
	)
	if err != nil {
		return newOperationError(webOperation, err)
	}
	listenAddress := net.JoinHostPort(webOptions.bindAddress, strconv.Itoa(webOptions.webPort))
	listener, err := net.Listen("tcp", listenAddress)
	if err != nil {
		return newOperationError(webOperation, fmt.Errorf("listen for Dex Web on %s: %w", listenAddress, err))
	}
	serverErrors := make(chan error, 1)
	go func() { serverErrors <- server.Serve(listener) }()
	if !isLoopbackHost(webOptions.bindAddress) {
		fmt.Fprintf(
			a.stderr,
			"warning: Dex Web has no authentication and listens on %s; anyone who can reach this port can operate Flows on %s\n",
			listener.Addr().String(),
			options.server,
		)
	}
	webURL := "http://" + listener.Addr().String()
	a.printWebReady(webURL, options.server)
	if webOptions.shouldOpenBrowser {
		if err := a.openBrowser(webURL); err != nil {
			fmt.Fprintf(a.stderr, "warning: open Dex Web in a browser: %v\n", err)
		}
	}
	select {
	case serveErr := <-serverErrors:
		return newOperationError(webOperation, fmt.Errorf("Dex Web stopped unexpectedly: %w", serveErr))
	case <-ctx.Done():
	}
	return shutdownWebServer(server, serverErrors)
}

func checkWebFlowServiceHealth(ctx context.Context, options options, client dexpb.FlowServiceClient) error {
	callCtx, cancel := requestContext(ctx, options)
	defer cancel()
	if _, err := client.HealthCheck(callCtx, emptyRequest()); err != nil {
		return newOperationError(
			webOperation,
			fmt.Errorf("Dex server at --server %s is unreachable or unhealthy; check the server and any SSH tunnel: %w", options.server, err),
		)
	}
	return nil
}

// warnIncompatibleServerProtocol warns instead of failing so Dex Web can still show what the server returns.
func (a *App) warnIncompatibleServerProtocol(ctx context.Context, options options, client dexpb.FlowServiceClient) {
	callCtx, cancel := requestContext(ctx, options)
	defer cancel()
	serverInfo, err := client.GetServerInfo(callCtx, emptyRequest())
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		fmt.Fprintf(a.stderr, "warning: cannot check Server protocol compatibility: GetServerInfo failed: %v\n", err)
		return
	}
	if _, err := negotiateServerProtocol(serverInfo); err != nil {
		fmt.Fprintf(
			a.stderr,
			"warning: dexcli %s may be incompatible with Server %s: %v\n",
			a.artifactVersion,
			serverInfo.GetServerVersion(),
			err,
		)
	}
}

func (a *App) printWebReady(webURL string, serverAddress string) {
	fmt.Fprintln(a.stdout, "Dex Web is ready")
	fmt.Fprintln(a.stdout)
	fmt.Fprintf(a.stdout, "Dex Web:       %s\n", webURL)
	fmt.Fprintf(a.stdout, "Dex Server:    %s\n", serverAddress)
	fmt.Fprintln(a.stdout)
	fmt.Fprintln(a.stdout, "Press Ctrl+C to stop.")
}

func shutdownWebServer(server *dexweb.Server, serverErrors <-chan error) error {
	shutdownCtx, cancel := context.WithTimeout(context.Background(), webShutdownTimeout)
	defer cancel()
	shutdownErr := server.Shutdown(shutdownCtx)
	serveErr := <-serverErrors
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	if err := errors.Join(shutdownErr, serveErr); err != nil {
		return newOperationError(webOperation, fmt.Errorf("stop Dex Web: %w", err))
	}
	return nil
}

func printWebUsage(output io.Writer) {
	fmt.Fprintln(output, "Usage: dexcli [global flags] web [flags]")
	fmt.Fprintln(output)
	fmt.Fprintln(output, "Serve Dex Web against the existing Dex server given by --server.")
	fmt.Fprintln(output, "Dex Web has no authentication; keep it on a loopback address.")
	fmt.Fprintln(output)
	fmt.Fprintln(output, "Flags:")
	fmt.Fprintln(output, "  --bind-address address                   Dex Web bind address (default 127.0.0.1)")
	fmt.Fprintln(output, "  --web-port port                          Dex Web port (default 8802)")
	fmt.Fprintln(output, "  --history-wait-timeout duration          maximum wait for new Flow history events (default 50s)")
	fmt.Fprintln(output, "  --flow-rendering-dir path                directory containing Flow Definition Graph JSON files")
	fmt.Fprintln(output, "  --flow-definition-cache-dir path         directory of the uploaded Flow definition disk cache (default under the system temp directory)")
	fmt.Fprintln(output, "                                           entries follow --credential-file's path: to change its principal, use another directory or clear it; a restart keeps the key")
	fmt.Fprintln(output, "  --flow-definition-cache-max-bytes bytes  size cap of that cache (default 67108864, 64 MiB; 0 turns it off)")
	fmt.Fprintln(output, "  --allowed-hosts names                    comma-separated extra host names that /api requests may use; enables the Host check")
	fmt.Fprintln(output, "  --open                                   open Dex Web in the default browser (default true; --open=false disables)")
	fmt.Fprintln(output)
	fmt.Fprintln(output, "--timeout bounds only the startup checks, not the running Dex Web.")
	fmt.Fprintln(output, "A running dexcli dev also uses port 8802; pass another --web-port to run both.")
}
