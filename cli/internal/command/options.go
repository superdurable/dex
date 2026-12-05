// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package command

import (
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

const defaultServerAddress = "127.0.0.1:8801"

type options struct {
	server         string
	credentialFile string
	credential     string
	hasFile        bool
	hasCredential  bool
	apiKeyFile     string
	apiKey         string
	hasAPIKeyFile  bool
	hasAPIKey      bool
	tokenURL       string
	serverID       string
	isTLSEnabled   bool
	// invalidTLSEnvironmentValue holds an unparsable DEX_TLS value, reported when a command connects.
	invalidTLSEnvironmentValue string
	tlsCAFile                  string
	tlsServerName              string
	output                     string
	timeout                    time.Duration
	// isTimeoutSet records an explicit root --timeout, which overrides a command's own default.
	isTimeoutSet bool
	noHydrate    bool
	// codecKeyFile is a payload key file for in-process encryption and decryption.
	codecKeyFile string
	// codecEndpoint is a codec server base URL.
	codecEndpoint  string
	codecTokenFile string
	// codecToken comes only from DEX_CODEC_TOKEN, never from a flag.
	codecToken string
}

func defaultOptions(lookupEnv func(string) (string, bool)) options {
	serverValue, _ := lookupEnv("DEX_FLOW_SERVICE_ADDRESS")
	server := strings.TrimSpace(serverValue)
	if server == "" {
		server = defaultServerAddress
	}
	credentialFile, hasFile := lookupEnv("DEX_CREDENTIAL_FILE")
	credentialValue, hasCredential := lookupEnv("DEX_CREDENTIAL")
	hasFile = hasFile && strings.TrimSpace(credentialFile) != ""
	hasCredential = hasCredential && strings.TrimSpace(credentialValue) != ""
	if !hasFile {
		credentialFile = ""
	}
	if !hasCredential {
		credentialValue = ""
	}
	apiKeyValue, hasAPIKey := lookupEnv("DEX_API_KEY")
	hasAPIKey = hasAPIKey && strings.TrimSpace(apiKeyValue) != ""
	if !hasAPIKey {
		apiKeyValue = ""
	}
	tokenURL, _ := lookupEnv("DEX_TOKEN_URL")
	serverID, _ := lookupEnv("DEX_SERVER_ID")
	tlsValue, _ := lookupEnv("DEX_TLS")
	tlsValue = strings.TrimSpace(tlsValue)
	isTLSEnabled, invalidTLSEnvironmentValue := false, ""
	if tlsValue != "" {
		parsedTLSValue, err := strconv.ParseBool(tlsValue)
		if err != nil {
			invalidTLSEnvironmentValue = tlsValue
		}
		isTLSEnabled = parsedTLSValue
	}
	tlsCAFile, _ := lookupEnv("DEX_TLS_CA_FILE")
	tlsServerName, _ := lookupEnv("DEX_TLS_SERVER_NAME")
	codecKeyFile, _ := lookupEnv("DEX_CODEC_KEY_FILE")
	codecEndpoint, _ := lookupEnv("DEX_CODEC_ENDPOINT")
	codecTokenFile, _ := lookupEnv("DEX_CODEC_TOKEN_FILE")
	codecToken, _ := lookupEnv("DEX_CODEC_TOKEN")
	return options{
		codecKeyFile:               strings.TrimSpace(codecKeyFile),
		codecEndpoint:              strings.TrimSpace(codecEndpoint),
		codecTokenFile:             strings.TrimSpace(codecTokenFile),
		codecToken:                 strings.TrimSpace(codecToken),
		server:                     server,
		credentialFile:             credentialFile,
		credential:                 credentialValue,
		hasFile:                    hasFile,
		hasCredential:              hasCredential,
		apiKey:                     apiKeyValue,
		hasAPIKey:                  hasAPIKey,
		tokenURL:                   strings.TrimSpace(tokenURL),
		serverID:                   strings.TrimSpace(serverID),
		isTLSEnabled:               isTLSEnabled,
		invalidTLSEnvironmentValue: invalidTLSEnvironmentValue,
		tlsCAFile:                  strings.TrimSpace(tlsCAFile),
		tlsServerName:              strings.TrimSpace(tlsServerName),
		output:                     "json",
		timeout:                    30 * time.Second,
	}
}

// maxSourceDateEpochSeconds is 9999-12-31T23:59:59Z, the last time RFC 3339 can represent.
const maxSourceDateEpochSeconds = 253402300799

// resolveFlowDefinitionGeneratedAt returns the UTC time, in whole seconds, that stamps a
// generated Flow Definition Graph. It returns SOURCE_DATE_EPOCH when that variable is set
// and non-empty, and now otherwise. It returns an error when SOURCE_DATE_EPOCH is not a
// decimal number of seconds from 0 to maxSourceDateEpochSeconds.
func resolveFlowDefinitionGeneratedAt(lookupEnv func(string) (string, bool), now time.Time) (time.Time, error) {
	epochValue, hasEpoch := lookupEnv("SOURCE_DATE_EPOCH")
	epochValue = strings.TrimSpace(epochValue)
	if !hasEpoch || epochValue == "" {
		return now.UTC().Truncate(time.Second), nil
	}
	epochSeconds, err := strconv.ParseInt(epochValue, 10, 64)
	if err != nil || epochSeconds < 0 || epochSeconds > maxSourceDateEpochSeconds {
		return time.Time{}, fmt.Errorf("SOURCE_DATE_EPOCH must be an integer number of seconds from 0 to %d, got %q", maxSourceDateEpochSeconds, epochValue)
	}
	return time.Unix(epochSeconds, 0).UTC(), nil
}

func parseRootOptions(args []string, options *options) ([]string, error) {
	flags := newFlagSet("dexcli", io.Discard)
	addCommonFlags(flags, options)
	if err := flags.Parse(args); err != nil {
		return nil, err
	}
	flags.Visit(func(setFlag *flag.Flag) {
		if setFlag.Name == "timeout" {
			options.isTimeoutSet = true
		}
	})
	return flags.Args(), nil
}

func addCommonFlags(flags *flag.FlagSet, options *options) {
	flags.StringVar(&options.server, "server", options.server, "Dex FlowService host:port")
	flags.Var(credentialFileFlag{options: options}, "credential-file", "bearer token file; use DEX_CREDENTIAL for a token value (no token flag, to avoid shell history and process listings)")
	flags.Var(apiKeyFileFlag{options: options}, "api-key-file", "API key file exchanged at --token-url for access tokens; use DEX_API_KEY for a key value (no key flag, to avoid shell history and process listings)")
	flags.StringVar(&options.tokenURL, "token-url", options.tokenURL, "token endpoint that exchanges the API key; https, or http only for loopback hosts")
	flags.StringVar(&options.serverID, "server-id", options.serverID, "server ID that the token endpoint scopes access tokens to")
	flags.BoolVar(&options.isTLSEnabled, "tls", options.isTLSEnabled, "dial the server with TLS and verify it against the system root CAs; default DEX_TLS, otherwise plaintext")
	flags.StringVar(&options.tlsCAFile, "tls-ca-file", options.tlsCAFile, "PEM file of root CAs trusted in addition to the system roots; default DEX_TLS_CA_FILE; requires --tls")
	flags.StringVar(&options.tlsServerName, "tls-server-name", options.tlsServerName, "name that the server certificate must match, sent as SNI; default DEX_TLS_SERVER_NAME, otherwise the --server host; requires --tls")
	flags.StringVar(&options.output, "output", options.output, "json or table")
	flags.DurationVar(&options.timeout, "timeout", options.timeout, "request timeout; 0 disables")
	flags.BoolVar(&options.noHydrate, "no-hydrate", options.noHydrate, "return blob references")
	flags.StringVar(&options.codecKeyFile, "codec-key-file", options.codecKeyFile, "payload key file that flow commands decrypt and encrypt with in process; default DEX_CODEC_KEY_FILE")
	flags.StringVar(&options.codecEndpoint, "codec-endpoint", options.codecEndpoint, "codec server URL that flow commands decrypt and encrypt through; https, or http only on loopback; default DEX_CODEC_ENDPOINT")
	flags.StringVar(&options.codecTokenFile, "codec-token-file", options.codecTokenFile, "bearer token file for --codec-endpoint; default DEX_CODEC_TOKEN_FILE; use DEX_CODEC_TOKEN for a token value (no token flag, to avoid shell history and process listings)")
}

// readCodecToken returns the codec server token from --codec-token-file, else DEX_CODEC_TOKEN, else "".
func (o options) readCodecToken() (string, error) {
	if o.codecTokenFile == "" {
		return o.codecToken, nil
	}
	data, err := os.ReadFile(o.codecTokenFile)
	if err != nil {
		return "", fmt.Errorf("read codec token file: %w", err)
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", fmt.Errorf("codec token file %s is empty", o.codecTokenFile)
	}
	return token, nil
}

type credentialFileFlag struct{ options *options }

func (c credentialFileFlag) String() string {
	// flag.PrintDefaults calls String on a zero value to detect defaults.
	if c.options == nil {
		return ""
	}
	return c.options.credentialFile
}

func (c credentialFileFlag) Set(path string) error {
	c.options.credentialFile = path
	c.options.hasFile = true
	return nil
}

type apiKeyFileFlag struct{ options *options }

func (c apiKeyFileFlag) String() string {
	// flag.PrintDefaults calls String on a zero value to detect defaults.
	if c.options == nil {
		return ""
	}
	return c.options.apiKeyFile
}

func (c apiKeyFileFlag) Set(path string) error {
	c.options.apiKeyFile = path
	c.options.hasAPIKeyFile = true
	return nil
}

func newFlagSet(name string, output io.Writer) *flag.FlagSet {
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.SetOutput(output)
	return flags
}

func (o options) validate() error {
	if strings.Contains(o.server, "://") {
		return fmt.Errorf("server must be host:port, not a URL")
	}
	if _, _, err := net.SplitHostPort(o.server); err != nil {
		return fmt.Errorf("server must be host:port: %w", err)
	}
	switch o.output {
	case "json", "table":
	default:
		return fmt.Errorf("output must be json or table")
	}
	if o.timeout < 0 {
		return fmt.Errorf("timeout must not be negative")
	}
	return nil
}

func (o options) hasBearerCredentialSettings() bool {
	return o.hasFile || o.credentialFile != "" || o.hasCredential || o.credential != ""
}

func (o options) hasAPIKeySettings() bool {
	return o.hasAPIKeyFile || o.apiKeyFile != "" || o.hasAPIKey || o.apiKey != ""
}

// validateAPIKeySettings runs at connect time because global flags may also follow the subcommand.
func (o options) validateAPIKeySettings() error {
	if !o.hasAPIKeySettings() {
		if o.tokenURL != "" || o.serverID != "" {
			return fmt.Errorf("--token-url and --server-id (DEX_TOKEN_URL, DEX_SERVER_ID) require an API key from --api-key-file or DEX_API_KEY")
		}
		return nil
	}
	if o.hasBearerCredentialSettings() {
		return fmt.Errorf("--api-key-file and DEX_API_KEY cannot be combined with --credential-file, DEX_CREDENTIAL_FILE, or DEX_CREDENTIAL; configure one credential")
	}
	if o.tokenURL == "" {
		return fmt.Errorf("an API key requires --token-url or DEX_TOKEN_URL")
	}
	if o.serverID == "" {
		return fmt.Errorf("an API key requires --server-id or DEX_SERVER_ID")
	}
	if _, err := parseAPIKeyTokenURL(o.tokenURL); err != nil {
		return err
	}
	return nil
}

// validateTLSSettings runs at connect time because global flags may also follow the subcommand.
func (o options) validateTLSSettings() error {
	if o.invalidTLSEnvironmentValue != "" {
		return fmt.Errorf("DEX_TLS must be a boolean such as true or false, not %q", o.invalidTLSEnvironmentValue)
	}
	if !o.isTLSEnabled && (o.tlsCAFile != "" || o.tlsServerName != "") {
		return fmt.Errorf("--tls-ca-file and --tls-server-name (DEX_TLS_CA_FILE, DEX_TLS_SERVER_NAME) require --tls or DEX_TLS=true")
	}
	return nil
}

// withAPIKeyFileRead returns o with the API key file read once into its key value, so the connection and the
// Flow definition cache identity use the same key.
func (o options) withAPIKeyFileRead() (options, error) {
	if !o.hasAPIKeyFile && o.apiKeyFile == "" {
		return o, nil
	}
	apiKey, err := o.readAPIKey()
	if err != nil {
		return o, err
	}
	o.apiKey, o.hasAPIKey, o.apiKeyFile, o.hasAPIKeyFile = apiKey, true, "", false
	return o, nil
}

func (o options) readAPIKey() (string, error) {
	if !o.hasAPIKeyFile && o.apiKeyFile == "" {
		return strings.TrimSpace(o.apiKey), nil
	}
	if o.apiKeyFile == "" {
		return "", fmt.Errorf("API key file path is empty")
	}
	data, err := os.ReadFile(o.apiKeyFile)
	if err != nil {
		return "", fmt.Errorf("read API key file: %w", err)
	}
	apiKey := strings.TrimSpace(string(data))
	if apiKey == "" {
		return "", fmt.Errorf("API key file %s is empty", o.apiKeyFile)
	}
	return apiKey, nil
}
