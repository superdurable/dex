// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package update

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// docsReleasesJSON mirrors dexcli release bodies that hold only a change-log link.
// cli-v1.48.3 has no entry in testdata/cli_changelog.md, as when the docs are not deployed yet.
const docsReleasesJSON = `[
	{"tag_name":"cli-v1.48.3","published_at":"2026-12-02T08:00:00Z","body":"Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-3\n"},
	{"tag_name":"cli-v1.48.2","published_at":"2026-12-01T20:01:37Z","body":"Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-2\n"},
	{"tag_name":"agents-v0.9.0","published_at":"2026-12-01T10:00:00Z","body":"agents"},
	{"tag_name":"cli-v1.48.1","published_at":"2026-11-30T00:05:13Z","body":"Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-1\n"},
	{"tag_name":"cli-v1.48.0","published_at":"2026-11-24T07:27:32Z","body":"Change log: https://docs.superdurable.io/reference/cli/changelog/#v1-48-0\n"},
	{"tag_name":"cli-v1.47.22","published_at":"2026-11-21T08:31:51Z","body":"Change log: https://docs.superdurable.io/reference/cli/changelog/#v1-47-22\n"}
]`

func readChangeLogFixture(t *testing.T) string {
	t.Helper()
	content, err := os.ReadFile(filepath.Join("testdata", "cli_changelog.md"))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

// docsRequestLog records the requests the docs server received.
type docsRequestLog struct {
	count          int
	authorizations []string
}

// newReleaseAndDocsChecker serves releasesJSON as the GitHub release list and changeLogMarkdown as the docs change log.
func newReleaseAndDocsChecker(t *testing.T, releasesJSON string, changeLogMarkdown string) *releaseChecker {
	t.Helper()
	checker, _ := newRecordingReleaseAndDocsChecker(t, releasesJSON, changeLogMarkdown)
	return checker
}

func newRecordingReleaseAndDocsChecker(t *testing.T, releasesJSON string, changeLogMarkdown string) (*releaseChecker, *docsRequestLog) {
	t.Helper()
	requests := &docsRequestLog{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := releasesJSON
		if request.URL.Path == "/reference/cli/changelog.md" {
			requests.count++
			requests.authorizations = append(requests.authorizations, request.Header.Get("Authorization"))
			body = changeLogMarkdown
		}
		if _, err := writer.Write([]byte(body)); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)
	return &releaseChecker{
		httpClient:           server.Client(),
		releasesURL:          server.URL + "/releases?per_page=100",
		githubToken:          "test-token",
		changeLogMarkdownURL: server.URL + "/reference/cli/changelog.md",
	}, requests
}

func TestChangeLogReleaseSectionsParsesDocsEntries(t *testing.T) {
	changeLogMarkdown := readChangeLogFixture(t)
	testCases := []struct {
		name     string
		tagName  string
		sections []releaseNotesSection
	}{
		{
			name:    "breaking section",
			tagName: "cli-v1.48.0",
			sections: []releaseNotesSection{
				{title: "Breaking", lines: []string{"- **dexcli visualize** generates only Flow Definition Graph 2.0. Remove **--schema-version 1.0** from scripts to avoid a usage error."}},
				{title: "Added", lines: []string{"- Use **dexcli visualize --flow** to select a Flow by its registered type when a source file defines multiple Flows."}},
				{title: "Changed", lines: []string{"- **dexcli dev** and **dexcli web** bundle **Dex Web** 1.45.19. See the Dex Web change log (https://docs.superdurable.io/reference/web/changelog/#v1-45)."}},
			},
		},
		{
			name:    "escapes and links",
			tagName: "cli-v1.48.1",
			sections: []releaseNotesSection{
				{title: "Added", lines: []string{"- **dexcli dev** adds flags to test how applications handle lost Worker results and requires server-zd 0.1.38 or later. Reference (https://docs.superdurable.io/reference/cli/#start-locally)"}},
				{title: "Changed", lines: []string{"- The Flow Definition Graph schema accepts the diagnostic severity **info**. Diagnostics sort as error, warning, then info."}},
				{title: "Fixed", lines: []string{"- **dexcli visualize** accepts a TypeScript **Wait.allOf** or **Wait.anyOf** argument that spreads a map of **SubFlow.run** calls, as in the Parallel SubFlows example, and draws one SubFlow condition for it, as for Python, instead of reporting **dynamic_wait_condition**."}},
			},
		},
		{
			name:    "indented continuation lines",
			tagName: "cli-v1.47.10",
			sections: []releaseNotesSection{
				{title: "Added", lines: []string{"- **dexcli version check** also reports **serverEngine**, and **dexcli dev** prints the **Server version** line with the version and protocol range of server-zd once it is ready. See Check protocol compatibility (https://docs.superdurable.io/reference/cli/#check-protocol-compatibility)."}},
				{title: "Changed", lines: []string{"- **dexcli dev** opens Dex Web by default only when stdout is a terminal and **CI** is empty or unset. Set **--open=true** to always open it or **--open=false** to keep it closed. Reference (https://docs.superdurable.io/reference/cli/#start-locally)."}},
			},
		},
		{
			name:    "last entry ignores the trailing paragraph",
			tagName: "cli-v1.33.0",
			sections: []releaseNotesSection{
				{title: "Changed", lines: []string{"- **dexcli dev** now bundles server-zd 0.1.15, which supports hot standby takeover and administrative step-down. Reference (https://docs.superdurable.io/reference/cli/#start-locally)."}},
			},
		},
		{name: "missing entry", tagName: "cli-v1.47.22"},
		{name: "not a version", tagName: "cli-vnext"},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			sections := changeLogReleaseSections(changeLogMarkdown, testCase.tagName)
			if !reflect.DeepEqual(sections, testCase.sections) {
				t.Fatalf("sections = %#v, want %#v", sections, testCase.sections)
			}
		})
	}
}

func TestChangeLogReleaseSectionsRejectsUnexpectedShapes(t *testing.T) {
	testCases := []struct {
		name              string
		changeLogMarkdown string
	}{
		{name: "empty sections only", changeLogMarkdown: "<a id=\"v1-48-2\"></a>\n\n### 1.48.2 (2026-12-01)\n\n**Added**\n\n**Fixed**\n\nNone.\n"},
		{name: "heading of another version", changeLogMarkdown: "<a id=\"v1-48-2\"></a>\n\n### 1.48.20 (2026-12-01)\n\n**Added**\n\n- Something.\n"},
		{name: "no version heading", changeLogMarkdown: "<a id=\"v1-48-2\"></a>\n\n**Added**\n\n- Something.\n"},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			if sections := changeLogReleaseSections(testCase.changeLogMarkdown, "cli-v1.48.2"); sections != nil {
				t.Fatalf("sections = %#v, want nil", sections)
			}
		})
	}
	sections := changeLogReleaseSections("<a id=\"v1-48-2\"></a>\n\n### 1.48.2 (2026-12-01)\n\n**Added**\n\n**Fixed**\n\n- Kept.\n", "cli-v1.48.2")
	if len(sections) != 1 || sections[0].title != "Fixed" {
		t.Fatalf("empty section was not dropped: %#v", sections)
	}
}

func TestPlainChangeLogTextKeepsBoldAndRewritesDocsLinks(t *testing.T) {
	testCases := map[string]string{
		"**NODE\\_** and \\~ and `code`":                                                          "**NODE_** and ~ and code",
		"[Docs](https://docs.superdurable.io/reference/web/flow-visualization.md).":               "Docs (https://docs.superdurable.io/reference/web/flow-visualization/).",
		"[GitHub](https://github.com/superdurable/dex/releases/tag/cli-v1.48.2)":                  "GitHub (https://github.com/superdurable/dex/releases/tag/cli-v1.48.2)",
		"[https://example.test/a](https://example.test/a)":                                        "https://example.test/a",
		"See [**Locks**](https://docs.superdurable.io/reference/web/flow-visualization.md#locks)": "See **Locks** (https://docs.superdurable.io/reference/web/flow-visualization/#locks)",
	}
	for markdown, expected := range testCases {
		if plain := plainChangeLogText(markdown); plain != expected {
			t.Errorf("plainChangeLogText(%q) = %q, want %q", markdown, plain, expected)
		}
	}
}

func TestReleaseNotesShowDocsChangeLogEntries(t *testing.T) {
	checker, docsRequests := newRecordingReleaseAndDocsChecker(t, docsReleasesJSON, readChangeLogFixture(t))
	var output bytes.Buffer
	if err := executeReleaseNotes(context.Background(), []string{"v1.47.22"}, &output, "v1.47.22", false, checker); err != nil {
		t.Fatal(err)
	}
	expected := `dexcli release notes since v1.47.22, through v1.48.3 (4 releases)

v1.48.3  (2026-12-02)
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-3

v1.48.2  (2026-12-01)
  Added
  - dexcli agents-tui reads and writes encrypted agent sessions. It takes the payload key file's
    path from the launch document's dex.payload_codec, lists the payload_codec capability in
    --describe, and names a key file that cannot decrypt the session.
  Changed
  - dexcli dev and dexcli web bundle Dex Web 1.45.20. See the Dex Web change log
    (https://docs.superdurable.io/reference/web/changelog/#v1-45).
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-2

v1.48.1  (2026-11-30)
  Added
  - dexcli dev adds flags to test how applications handle lost Worker results and requires server-zd
    0.1.38 or later. Reference (https://docs.superdurable.io/reference/cli/#start-locally)
  Changed
  - The Flow Definition Graph schema accepts the diagnostic severity info. Diagnostics sort as
    error, warning, then info.
  Fixed
  - dexcli visualize accepts a TypeScript Wait.allOf or Wait.anyOf argument that spreads a map of
    SubFlow.run calls, as in the Parallel SubFlows example, and draws one SubFlow condition for it,
    as for Python, instead of reporting dynamic_wait_condition.
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-1

v1.48.0  (2026-11-24)
  Breaking
  - dexcli visualize generates only Flow Definition Graph 2.0. Remove --schema-version 1.0 from
    scripts to avoid a usage error.
  Added
  - Use dexcli visualize --flow to select a Flow by its registered type when a source file defines
    multiple Flows.
  Changed
  - dexcli dev and dexcli web bundle Dex Web 1.45.19. See the Dex Web change log
    (https://docs.superdurable.io/reference/web/changelog/#v1-45).
  Change log: https://docs.superdurable.io/reference/cli/changelog/#v1-48-0

Note: the docs change log has no details yet for v1.48.3; see the change-log link.
`
	if output.String() != expected {
		t.Fatalf("release notes =\n%s\nwant\n%s", output.String(), expected)
	}
	if docsRequests.count != 1 || docsRequests.authorizations[0] != "" {
		t.Fatalf("docs requests = %d, Authorization headers %q", docsRequests.count, docsRequests.authorizations)
	}
	for _, line := range strings.Split(output.String(), "\n") {
		if len(line) > releaseNotesWidth && !strings.Contains(line, "https://") {
			t.Fatalf("line is wider than %d columns: %q", releaseNotesWidth, line)
		}
	}
}

func TestReleaseNotesHighlightTheDocsBreakingSection(t *testing.T) {
	var output bytes.Buffer
	checker := newReleaseAndDocsChecker(t, docsReleasesJSON, readChangeLogFixture(t))
	if err := executeReleaseNotes(context.Background(), []string{"v1.47.22"}, &output, "v1.47.22", true, checker); err != nil {
		t.Fatal(err)
	}
	notes := output.String()
	if !strings.Contains(notes, ansiBreaking+"Breaking"+ansiReset) || !strings.Contains(notes, ansiBold+"dexcli agents-tui"+ansiReset) {
		t.Fatalf("docs sections are not styled: %q", notes)
	}
	if strings.Index(notes, "Breaking") > strings.Index(notes, "Use "+ansiBold+"dexcli visualize --flow") {
		t.Fatalf("breaking section is not first: %q", notes)
	}
}

func TestReleaseNotesFallBackToLinksWhenTheDocsFetchFails(t *testing.T) {
	failingDocsServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusInternalServerError)
	}))
	defer failingDocsServer.Close()
	closedDocsServer := httptest.NewServer(http.NotFoundHandler())
	closedDocsServer.Close()
	testCases := map[string]struct {
		changeLogMarkdownURL string
		noteSuffix           string
	}{
		"server error":       {changeLogMarkdownURL: failingDocsServer.URL + "/changelog.md", noteSuffix: "(fetch docs change log: unexpected status 500 Internal Server Error).\n"},
		"unreachable server": {changeLogMarkdownURL: closedDocsServer.URL + "/changelog.md", noteSuffix: "connection refused).\n"},
	}
	for name, testCase := range testCases {
		t.Run(name, func(t *testing.T) {
			checker := newReleaseAndDocsChecker(t, docsReleasesJSON, "")
			checker.changeLogMarkdownURL = testCase.changeLogMarkdownURL
			var output bytes.Buffer
			if err := executeReleaseNotes(context.Background(), []string{"v1.48.0"}, &output, "v1.48.0", false, checker); err != nil {
				t.Fatal(err)
			}
			expectedPrefix := `dexcli release notes since v1.48.0, through v1.48.3 (3 releases)

v1.48.3  (2026-12-02)
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-3

v1.48.2  (2026-12-01)
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-2

v1.48.1  (2026-11-30)
  Change log: https://docs.superdurable.io/reference/cli/changelog#v1-48-1

Note: could not read the docs change log, so releases show their GitHub notes (`
			notes := output.String()
			if !strings.HasPrefix(notes, expectedPrefix) || !strings.HasSuffix(notes, testCase.noteSuffix) || strings.Count(notes, "Note:") != 1 {
				t.Fatalf("release notes =\n%s", notes)
			}
		})
	}
}
