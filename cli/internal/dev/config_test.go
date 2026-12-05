// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package dev

import (
	"bytes"
	"errors"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

func TestServerLogFolderFlag(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	directory := filepath.Join(t.TempDir(), "logs")
	cfg, err := parseConfig([]string{"--server-log-folder", directory}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LogDirectory != directory {
		t.Fatalf("unexpected server log folder: %q", cfg.LogDirectory)
	}
}

func TestFlowRenderingDirectoryFlag(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	directory := t.TempDir()
	cfg, err := parseConfig([]string{"--flow-rendering-dir", directory}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.FlowRenderingDirectory != directory {
		t.Fatalf("unexpected Flow rendering directory: %q", cfg.FlowRenderingDirectory)
	}
}

func TestFlowDefinitionCacheFlags(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	defaults, err := parseConfig(nil, &bytes.Buffer{})
	if err != nil || defaults.FlowDefinitionCacheMaxBytes != 64<<20 || defaults.FlowDefinitionCacheDirectory != "" {
		t.Fatalf("default config: %+v, %v", defaults, err)
	}
	cfg, err := parseConfig([]string{"--flow-definition-cache-dir", "/tmp/dex-cache", "--flow-definition-cache-max-bytes", "0"}, &bytes.Buffer{})
	if err != nil || cfg.FlowDefinitionCacheDirectory != "/tmp/dex-cache" || cfg.FlowDefinitionCacheMaxBytes != 0 {
		t.Fatalf("flag config: %+v, %v", cfg, err)
	}
	if _, err := parseConfig([]string{"--flow-definition-cache-max-bytes=-1"}, &bytes.Buffer{}); err == nil ||
		!strings.Contains(err.Error(), "flow-definition-cache-max-bytes must not be negative") {
		t.Fatalf("negative size: %v", err)
	}
}

func TestHistoryWaitTimeoutFlag(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	for _, timeout := range []time.Duration{time.Second, 5 * time.Minute} {
		cfg, err := parseConfig([]string{"--history-wait-timeout=" + timeout.String()}, &bytes.Buffer{})
		if err != nil || cfg.HistoryWaitTimeout != timeout {
			t.Fatalf("flag config: %+v, %v", cfg, err)
		}
	}
	for _, value := range []string{"0s", "-1s", "999ms", "5m1ns"} {
		_, err := parseConfig([]string{"--history-wait-timeout=" + value}, &bytes.Buffer{})
		if err == nil || !strings.Contains(err.Error(), "history-wait-timeout must be at least 1s and at most 5m") {
			t.Fatalf("history-wait-timeout=%s: %v", value, err)
		}
	}
}

func TestConnectorConfigDirectoryFlagResolvesAbsolutePath(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	directory := filepath.Join("testdata", "connector-secrets")
	cfg, err := parseConfig([]string{"--connector-config-dir", directory}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	expected, err := filepath.Abs(directory)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ConnectorConfigDirectory != expected {
		t.Fatalf("connector config directory = %q, want %q", cfg.ConnectorConfigDirectory, expected)
	}
}

func TestConnectorConfigDirectoryDefaultsUnderDexHome(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	cfg, err := parseConfig(nil, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	homeDirectory, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	expected := filepath.Join(homeDirectory, ".dex", "connectors")
	if cfg.ConnectorConfigDirectory != expected {
		t.Fatalf("connector config directory = %q, want %q", cfg.ConnectorConfigDirectory, expected)
	}
}

func TestConnectorReleaseOverrideFlagResolvesRepeatableDirectories(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	firstDirectory := filepath.Join("testdata", "slack-release")
	secondDirectory := filepath.Join("testdata", "gmail-release")
	cfg, err := parseConfig([]string{
		"--connector-release-override", "slack=" + firstDirectory,
		"--connector-release-override", "gmail=" + secondDirectory,
	}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	firstAbsolute, _ := filepath.Abs(firstDirectory)
	secondAbsolute, _ := filepath.Abs(secondDirectory)
	if cfg.ConnectorReleaseOverrides["slack"] != firstAbsolute || cfg.ConnectorReleaseOverrides["gmail"] != secondAbsolute {
		t.Fatalf("Connector release overrides = %+v", cfg.ConnectorReleaseOverrides)
	}
}

func TestConnectorReleaseOverrideFlagRejectsInvalidAndDuplicateIDs(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	for _, arguments := range [][]string{
		{"--connector-release-override", "Slack=/tmp/release"},
		{"--connector-release-override", "slack"},
		{"--connector-release-override", "slack=/tmp/one", "--connector-release-override", "slack=/tmp/two"},
	} {
		if _, err := parseConfig(arguments, &bytes.Buffer{}); err == nil {
			t.Fatalf("parseConfig(%v) succeeded", arguments)
		}
	}
}

func TestHelpListsFlagsInOrder(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", filepath.Join(t.TempDir(), "missing"))
	var output bytes.Buffer
	_, err := parseConfig([]string{"-h"}, &output)
	if err != nil && !errors.Is(err, flag.ErrHelp) {
		t.Fatal(err)
	}
	text := output.String()
	last := -1
	for _, name := range flagOrder {
		idx := strings.Index(text, "-"+name)
		if idx < 0 {
			t.Fatalf("missing flag %s in help:\n%s", name, text)
		}
		if idx < last {
			t.Fatalf("flag %s is out of order in help:\n%s", name, text)
		}
		last = idx
	}
	for _, name := range []string{
		"-temporal-port",
		"-temporal-ui-port",
		"-temporal-address",
		"-temporal-db-filename",
		"-temporal-namespace",
		"-temporal-log-file",
		"-log-dir",
		"-external-temporal-address",
		"-external-temporal-namespace",
		"-sqlite-db-filename",
		"-verbose-engine-log",
		"-blob-store-dir",
	} {
		if strings.Contains(text, "  "+name+" ") || strings.Contains(text, "  "+name+"\n") {
			t.Fatalf("removed flag %s still documented:\n%s", name, text)
		}
	}
	if !strings.Contains(text, "open Dex Web after startup; when omitted, only if stdout is a terminal and CI is unset or empty (default true)") {
		t.Fatalf("missing --open default in help:\n%s", text)
	}
}

func TestOpenBrowserDefaultsTrue(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	cfg, err := parseConfig(nil, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.OpenBrowser {
		t.Fatal("expected --open to default true")
	}
}

func TestOpenFalseDisablesBrowser(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	cfg, err := parseConfig([]string{"--open=false"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.OpenBrowser {
		t.Fatal("expected --open=false to disable Dex Web")
	}
}

func TestLaunchEnvironmentDecidesWhetherToOpenBrowser(t *testing.T) {
	for _, testCase := range []struct {
		name              string
		args              []string
		isStdoutTerminal  bool
		ciValue           *string
		shouldOpenBrowser bool
	}{
		{name: "terminal opens", isStdoutTerminal: true, shouldOpenBrowser: true},
		{name: "empty CI is unset", isStdoutTerminal: true, ciValue: ptr.Any(""), shouldOpenBrowser: true},
		{name: "non-terminal stays closed", isStdoutTerminal: false, shouldOpenBrowser: false},
		{name: "CI stays closed", isStdoutTerminal: true, ciValue: ptr.Any("true"), shouldOpenBrowser: false},
		{name: "CI=false is non-empty and stays closed", isStdoutTerminal: true, ciValue: ptr.Any("false"), shouldOpenBrowser: false},
		{name: "-open opens outside a terminal in CI", args: []string{"-open"}, ciValue: ptr.Any("1"), shouldOpenBrowser: true},
		{name: "--open opens outside a terminal in CI", args: []string{"--open"}, ciValue: ptr.Any("1"), shouldOpenBrowser: true},
		{name: "-open=true opens outside a terminal in CI", args: []string{"-open=true"}, ciValue: ptr.Any("1"), shouldOpenBrowser: true},
		{name: "--open=true opens outside a terminal in CI", args: []string{"--open=true"}, ciValue: ptr.Any("1"), shouldOpenBrowser: true},
		{name: "-open=false stays closed in a terminal", args: []string{"-open=false"}, isStdoutTerminal: true, shouldOpenBrowser: false},
		{name: "--open=false stays closed in a terminal", args: []string{"--open=false"}, isStdoutTerminal: true, shouldOpenBrowser: false},
		{name: "last repeated true wins outside a terminal in CI", args: []string{"-open=false", "-open=true"}, ciValue: ptr.Any("1"), shouldOpenBrowser: true},
		{name: "last repeated false wins in a terminal", args: []string{"-open=true", "-open=false"}, isStdoutTerminal: true, shouldOpenBrowser: false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
			cfg, err := parseConfig(testCase.args, &bytes.Buffer{})
			if err != nil {
				t.Fatal(err)
			}
			cfg.applyLaunchEnvironment(LaunchEnvironment{
				IsStdoutTerminal: testCase.isStdoutTerminal,
				LookupEnvironmentVariable: func(name string) (string, bool) {
					if name != "CI" || testCase.ciValue == nil {
						return "", false
					}
					return *testCase.ciValue, true
				},
			})
			if cfg.OpenBrowser != testCase.shouldOpenBrowser {
				t.Fatalf("OpenBrowser = %t, want %t", cfg.OpenBrowser, testCase.shouldOpenBrowser)
			}
		})
	}
}

func TestOpenFalseSeparateTokenIsRejected(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	_, err := parseConfig([]string{"--open", "false"}, &bytes.Buffer{})
	if err == nil {
		t.Fatal("expected --open false to fail")
	}
}

func TestRemovedTemporalPortFlagsAreRejected(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	for _, name := range []string{
		"temporal-port",
		"temporal-ui-port",
		"temporal-address",
		"temporal-db-filename",
		"temporal-namespace",
		"temporal-log-file",
		"log-dir",
	} {
		if _, err := parseConfig([]string{"--" + name, "1"}, &bytes.Buffer{}); err == nil {
			t.Fatalf("expected unknown flag %s to fail", name)
		}
	}
}

func TestAttributeStoreConfigPathIsPassedToServerZD(t *testing.T) {
	t.Setenv("DEX_SERVER_ZD_BINARY", writeFakeExecutable(t, t.TempDir(), "dex-server-zd"))
	path := filepath.Join(t.TempDir(), "attributes.yaml")
	if err := os.WriteFile(path, []byte("attributeStore: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := parseConfig([]string{"--attribute-store-config", "  " + path + "  "}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AttributeStoreConfigPath != path {
		t.Fatalf("Attribute Store path = %q", cfg.AttributeStoreConfigPath)
	}
}
