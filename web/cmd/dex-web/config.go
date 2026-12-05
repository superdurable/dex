// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/superdurable/dex/web"
)

type commandConfig struct {
	// web defaults to HTTP on 127.0.0.1:8802, without definitions or Worker routing overrides.
	web web.Config
	// flowServiceAddress defaults to 127.0.0.1:8801, the gRPC target this process connects to.
	flowServiceAddress string
	// isTLSEnabled defaults false and enables verified TLS for the FlowService connection.
	isTLSEnabled bool
	// tlsCAFile defaults empty, using system trust roots without additional PEM certificates.
	tlsCAFile string
	// tlsServerName defaults empty, verifying the FlowService target host.
	tlsServerName string
	// credentialFile defaults empty, sending no bearer credential.
	credentialFile string
	// allowedHosts defaults empty; it is the comma-separated list behind web.AllowedHosts.
	allowedHosts string
	// frameAncestors defaults empty; it is the comma- or space-separated list behind web.FrameAncestors.
	frameAncestors string
	// shouldPrintVersion defaults false and exits after printing the build version when enabled.
	shouldPrintVersion bool
}

type commandEnvironmentDefaults struct {
	flags *flag.FlagSet
	err   error
}

func parseCommandConfig(arguments []string, output io.Writer) (*commandConfig, error) {
	cfg := &commandConfig{}
	flags := flag.NewFlagSet("dex-web", flag.ContinueOnError)
	flags.SetOutput(output)
	flags.StringVar(&cfg.web.BindAddress, "bind-address", "127.0.0.1", "HTTP bind address")
	flags.IntVar(&cfg.web.Port, "port", web.DefaultPort, "HTTP bind port")
	flags.DurationVar(&cfg.web.HistoryWaitTimeout, "history-wait-timeout", web.DefaultHistoryWaitTimeout, "maximum wait for new Flow history events")
	flags.StringVar(&cfg.flowServiceAddress, "flow-service-address", "127.0.0.1:8801", "FlowService gRPC target")
	flags.StringVar(&cfg.web.FlowRenderingDirectory, "flow-rendering-dir", "", "Flow Definition Graph JSON directory")
	flags.StringVar(&cfg.web.FlowDefinitionCacheDirectory, "flow-definition-cache-dir", "",
		"directory of the uploaded Flow definition disk cache (default: a directory under the system temp directory); "+
			"entries are keyed by --flow-service-credential-file's path; to change the principal behind it, use another directory or clear this one, since a restart keeps the same key")
	flags.Int64Var(&cfg.web.FlowDefinitionCacheMaxBytes, "flow-definition-cache-max-bytes", web.DefaultFlowDefinitionCacheMaxBytes,
		"size cap of the uploaded Flow definition disk cache in bytes; 0 turns the cache off")
	flags.Bool("start-flow-worker-target-headless", false, "deprecated: has no effect; Dex Web starts Flows on pull Workers")
	flags.Bool("start-flow-worker-target-pull", false, "deprecated: has no effect; Dex Web starts Flows on pull Workers")
	flags.BoolVar(&cfg.isTLSEnabled, "tls", false, "enable FlowService TLS")
	flags.StringVar(&cfg.tlsCAFile, "tls-ca-file", "", "additional PEM CA certificates (requires TLS)")
	flags.StringVar(&cfg.tlsServerName, "tls-server-name", "", "TLS server name override (requires TLS)")
	flags.StringVar(&cfg.credentialFile, "flow-service-credential-file", "", "rotating bearer token file")
	flags.StringVar(&cfg.web.BasePath, "base-path", "/", "URL path prefix that serves Dex Web, such as /dex")
	flags.StringVar(&cfg.frameAncestors, "frame-ancestors", "", "comma-separated CSP sources that may frame Dex Web, such as 'self' or https://host.example")
	flags.StringVar(&cfg.allowedHosts, "allowed-hosts", "", "comma-separated extra host names that /api requests may use; enables the Host check")
	flags.BoolVar(&cfg.shouldPrintVersion, "version", false, "print version and exit")
	environmentDefaults := &commandEnvironmentDefaults{flags: flags}
	flags.VisitAll(environmentDefaults.applyDefault)
	if environmentDefaults.err != nil {
		return nil, environmentDefaults.err
	}
	if err := flags.Parse(arguments); err != nil {
		return nil, err
	}
	if flags.NArg() != 0 {
		return nil, fmt.Errorf("unexpected arguments: %s", strings.Join(flags.Args(), " "))
	}
	for _, name := range []string{"start-flow-worker-target-headless", "start-flow-worker-target-pull"} {
		if isDeprecatedRoutingOptionProvided(arguments, name) {
			if _, err := fmt.Fprintf(output, "warning: --%s and its environment variable are deprecated and have no effect; Dex Web starts Flows on pull Workers\n", name); err != nil {
				return nil, err
			}
		}
	}
	if cfg.shouldPrintVersion {
		return cfg, nil
	}
	if err := web.ValidateHistoryWaitTimeout(cfg.web.HistoryWaitTimeout); err != nil {
		return nil, err
	}
	cfg.web.AllowedHosts = web.SplitAllowedHosts(cfg.allowedHosts)
	basePath, err := web.ValidateBasePath(cfg.web.BasePath)
	if err != nil {
		return nil, err
	}
	cfg.web.BasePath = basePath
	cfg.web.FrameAncestors = web.SplitFrameAncestors(cfg.frameAncestors)
	if err := web.ValidateFrameAncestors(cfg.web.FrameAncestors); err != nil {
		return nil, err
	}
	if cfg.web.Port < 1 || cfg.web.Port > 65535 {
		return nil, fmt.Errorf("port must be between 1 and 65535: %s", strconv.Itoa(cfg.web.Port))
	}
	if strings.TrimSpace(cfg.flowServiceAddress) == "" {
		return nil, fmt.Errorf("FlowService address must not be empty")
	}
	if !cfg.isTLSEnabled && (cfg.tlsCAFile != "" || cfg.tlsServerName != "") {
		return nil, fmt.Errorf("TLS CA file and server name require --tls")
	}
	if err := web.ValidateFlowDefinitionCacheMaxBytes(cfg.web.FlowDefinitionCacheMaxBytes); err != nil {
		return nil, err
	}
	if cfg.web.FlowDefinitionCacheMaxBytes > 0 {
		cfg.web.FlowDefinitionCacheServerIdentity = cfg.flowDefinitionCacheServerIdentity()
	}
	return cfg, nil
}

// flowDefinitionCacheServerIdentity names the Dex Server and the credential that picks its tenant.
// The credential file refreshes while running, so its path, not its token, names it.
func (cfg *commandConfig) flowDefinitionCacheServerIdentity() string {
	credentialFile := cfg.credentialFile
	if absolute, err := filepath.Abs(credentialFile); err == nil && credentialFile != "" {
		credentialFile = absolute
	}
	return strings.Join([]string{
		"dex-web",
		"flow-service-address=" + strings.TrimSpace(cfg.flowServiceAddress),
		"tls=" + strconv.FormatBool(cfg.isTLSEnabled),
		"tls-server-name=" + cfg.tlsServerName,
		"flow-service-credential-file=" + credentialFile,
	}, "\n")
}

func (defaults *commandEnvironmentDefaults) applyDefault(option *flag.Flag) {
	if option.Name == "version" {
		return
	}
	environmentName := map[string]string{
		"bind-address":                      "DEX_WEB_BIND_ADDRESS",
		"port":                              "DEX_WEB_HTTP_PORT_NUMBER",
		"history-wait-timeout":              "DEX_WEB_HISTORY_WAIT_TIMEOUT",
		"flow-service-address":              "DEX_WEB_FLOW_SERVICE_ADDRESS",
		"flow-rendering-dir":                "DEX_WEB_FLOW_RENDERING_DIRECTORY",
		"flow-definition-cache-dir":         "DEX_WEB_FLOW_DEFINITION_CACHE_DIR",
		"flow-definition-cache-max-bytes":   "DEX_WEB_FLOW_DEFINITION_CACHE_MAX_BYTES",
		"start-flow-worker-target-headless": "DEX_WEB_START_FLOW_WORKER_TARGET_HEADLESS",
		"start-flow-worker-target-pull":     "DEX_WEB_START_FLOW_WORKER_TARGET_PULL",
		"tls":                               "DEX_WEB_TLS",
		"tls-ca-file":                       "DEX_WEB_TLS_CA_FILE",
		"tls-server-name":                   "DEX_WEB_TLS_SERVER_NAME",
		"flow-service-credential-file":      "DEX_WEB_FLOW_SERVICE_CREDENTIAL_FILE",
		"allowed-hosts":                     "DEX_WEB_ALLOWED_HOSTS",
		"base-path":                         "DEX_WEB_BASE_PATH",
		"frame-ancestors":                   "DEX_WEB_FRAME_ANCESTORS",
	}[option.Name]
	if value, exists := os.LookupEnv(environmentName); exists {
		if err := defaults.flags.Set(option.Name, value); err != nil {
			defaults.err = fmt.Errorf("%s: %w", environmentName, err)
		}
	}
}

func isDeprecatedRoutingOptionProvided(arguments []string, name string) bool {
	environmentName := "DEX_WEB_" + strings.ToUpper(strings.ReplaceAll(name, "-", "_"))
	if _, exists := os.LookupEnv(environmentName); exists {
		return true
	}
	for _, argument := range arguments {
		if argument == "--" {
			break
		}
		if strings.TrimLeft(strings.SplitN(argument, "=", 2)[0], "-") == name {
			return true
		}
	}
	return false
}
