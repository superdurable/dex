// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package update

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

const (
	// cliChangeLogMarkdownURL is the Markdown export of the dexcli docs change log.
	cliChangeLogMarkdownURL = "https://docs.superdurable.io/reference/cli/changelog.md"
	docsSiteHost            = "docs.superdurable.io"
	// changeLogMarkdownMaxBytes bounds the download; the page is about 50 KB.
	changeLogMarkdownMaxBytes = 4 << 20
)

var changeLogSectionTitlePattern = regexp.MustCompile(`^\*\*([^*]+)\*\*$`)

// ChangeLogMarkdown downloads the Markdown export of the dexcli docs change log.
// It sends no GitHub token, because the docs site is not GitHub's API.
func (checker *releaseChecker) ChangeLogMarkdown(ctx context.Context) (_ string, returnErr error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, checker.changeLogMarkdownURL, nil)
	if err != nil {
		return "", fmt.Errorf("create docs change log request: %w", err)
	}
	request.Header.Set("Accept", "text/markdown")
	request.Header.Set("User-Agent", "dexcli")
	response, err := checker.httpClient.Do(request)
	if err != nil {
		return "", fmt.Errorf("fetch docs change log: %w", err)
	}
	defer func() {
		returnErr = errors.Join(returnErr, response.Body.Close())
	}()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fetch docs change log: unexpected status %s", response.Status)
	}
	// Reading one byte past the cap detects a larger page instead of parsing a truncated entry.
	content, err := io.ReadAll(io.LimitReader(response.Body, changeLogMarkdownMaxBytes+1))
	if err != nil {
		return "", fmt.Errorf("read docs change log: %w", err)
	}
	if len(content) > changeLogMarkdownMaxBytes {
		return "", fmt.Errorf("read docs change log: larger than %d bytes", changeLogMarkdownMaxBytes)
	}
	return string(content), nil
}

// changeLogAnchor returns the docs anchor of a release, such as "v1-48-2" for cli-v1.48.2.
func changeLogAnchor(tagName string) string {
	parts, isValid := releaseVersionParts(tagName)
	if !isValid {
		return ""
	}
	return fmt.Sprintf("v%d-%d-%d", parts[0], parts[1], parts[2])
}

// releaseChangeLogURL returns the docs change-log link of one release.
func releaseChangeLogURL(tagName string) string {
	return cliChangeLogURL + "/#" + changeLogAnchor(tagName)
}

// changeLogEntryState says whether the docs change log has a usable entry for a release.
type changeLogEntryState int

const (
	changeLogEntryFound changeLogEntryState = iota
	// changeLogEntryMissing means the change log has no anchor for the release, as before its docs deploy.
	changeLogEntryMissing
	// changeLogEntryMalformed means the anchor exists but the entry does not have the expected shape.
	changeLogEntryMalformed
)

// changeLogVersionHeadingPattern matches a release heading such as "### 1.48.2 (2026-12-01)".
var changeLogVersionHeadingPattern = regexp.MustCompile(`^### (\d+\.\d+\.\d+) \(\d{4}-\d{2}-\d{2}\)$`)

// changeLogReleaseSections returns the non-empty sections of one release in the docs change-log export.
// A titled section holds bullets prefixed "- "; an untitled first section holds paragraphs,
// such as "No user-visible changes.". All text is plain except for "**" bold markers.
// The sections are nil unless the state is changeLogEntryFound.
//
// An entry starts at its anchor line, such as `<a id="v1-48-2"></a>`. Its first non-blank line must be
// `### 1.48.2 (2026-12-01)`. Paragraphs may follow; then `**Title**` lines with "- " bullets, where
// indented lines continue a bullet. The entry ends at the next anchor or heading.
func changeLogReleaseSections(changeLogMarkdown string, tagName string) ([]releaseNotesSection, changeLogEntryState) {
	parts, isValid := releaseVersionParts(tagName)
	if !isValid {
		return nil, changeLogEntryMissing
	}
	anchorLine := `<a id="` + changeLogAnchor(tagName) + `"></a>`
	version := fmt.Sprintf("%d.%d.%d", parts[0], parts[1], parts[2])
	lines := strings.Split(strings.ReplaceAll(changeLogMarkdown, "\r\n", "\n"), "\n")
	startIndex := -1
	for index, line := range lines {
		if strings.TrimSpace(line) == anchorLine {
			startIndex = index + 1
			break
		}
	}
	if startIndex < 0 {
		return nil, changeLogEntryMissing
	}
	var entry changeLogEntryBuilder
	hasVersionHeading := false
	for _, line := range lines[startIndex:] {
		trimmedLine := strings.TrimSpace(line)
		if !hasVersionHeading {
			if trimmedLine == "" {
				continue
			}
			headingMatch := changeLogVersionHeadingPattern.FindStringSubmatch(trimmedLine)
			if headingMatch == nil || headingMatch[1] != version {
				return nil, changeLogEntryMalformed
			}
			hasVersionHeading = true
			continue
		}
		if strings.HasPrefix(trimmedLine, "<a id=") || strings.HasPrefix(trimmedLine, "#") {
			break
		}
		if !entry.addLine(trimmedLine) {
			return nil, changeLogEntryMalformed
		}
	}
	entry.flushPending()
	var nonEmptySections []releaseNotesSection
	for _, section := range entry.sections {
		if !isEmptySection(section) {
			nonEmptySections = append(nonEmptySections, section)
		}
	}
	if !hasVersionHeading || len(nonEmptySections) == 0 {
		return nil, changeLogEntryMalformed
	}
	return nonEmptySections, changeLogEntryFound
}

// changeLogEntryBuilder collects the sections of one change-log entry while its lines are read.
type changeLogEntryBuilder struct {
	sections []releaseNotesSection
	// hasSectionTitle is true after the first "**Title**" line; later paragraphs are not release notes.
	hasSectionTitle bool
	// pending holds the source lines of the bullet or paragraph being read, or nil between them.
	pending         []string
	pendingIsBullet bool
}

// addLine reads one trimmed line after the version heading. It returns false for a bullet outside a section.
func (entry *changeLogEntryBuilder) addLine(trimmedLine string) bool {
	switch titleMatch := changeLogSectionTitlePattern.FindStringSubmatch(trimmedLine); {
	case titleMatch != nil:
		entry.flushPending()
		entry.hasSectionTitle = true
		entry.sections = append(entry.sections, releaseNotesSection{title: strings.TrimSpace(titleMatch[1])})
	case strings.HasPrefix(trimmedLine, "- ") || strings.HasPrefix(trimmedLine, "* "):
		if !entry.hasSectionTitle {
			return false
		}
		entry.flushPending()
		entry.pending, entry.pendingIsBullet = []string{strings.TrimSpace(trimmedLine[2:])}, true
	case trimmedLine == "":
		entry.flushPending()
	case entry.pending != nil:
		entry.pending = append(entry.pending, trimmedLine)
	case !entry.hasSectionTitle:
		entry.pending, entry.pendingIsBullet = []string{trimmedLine}, false
	}
	return true
}

// flushPending adds the bullet being read to the last section, or the paragraph to the untitled first section.
func (entry *changeLogEntryBuilder) flushPending() {
	if len(entry.pending) == 0 {
		return
	}
	text := plainChangeLogText(strings.Join(entry.pending, " "))
	entry.pending = nil
	if entry.pendingIsBullet {
		lastSection := &entry.sections[len(entry.sections)-1]
		lastSection.lines = append(lastSection.lines, "- "+text)
		return
	}
	if len(entry.sections) == 0 {
		entry.sections = append(entry.sections, releaseNotesSection{})
	} else {
		// A blank line keeps paragraphs apart when sectionItems joins lines into items.
		entry.sections[0].lines = append(entry.sections[0].lines, "")
	}
	entry.sections[0].lines = append(entry.sections[0].lines, text)
}

// plainChangeLogText removes Markdown escapes and code spans, and writes links as "text (url)".
// It keeps "**" bold markers, which the release notes style renders.
func plainChangeLogText(text string) string {
	text = strings.ReplaceAll(unescapeMarkdownPunctuation(text), "`", "")
	return markdownLinkPattern.ReplaceAllStringFunc(text, func(link string) string {
		match := markdownLinkPattern.FindStringSubmatch(link)
		linkText, target := match[1], docsPageURL(match[2])
		if linkText == target || linkText == match[2] {
			return target
		}
		return linkText + " (" + target + ")"
	})
}

// unescapeMarkdownPunctuation drops the backslash of a Markdown escape such as "SubFlow\.run" or "NODE\_".
func unescapeMarkdownPunctuation(text string) string {
	if !strings.Contains(text, `\`) {
		return text
	}
	var unescaped strings.Builder
	for index := 0; index < len(text); index++ {
		if text[index] == '\\' && index+1 < len(text) && isASCIIPunctuation(text[index+1]) {
			index++
		}
		unescaped.WriteByte(text[index])
	}
	return unescaped.String()
}

func isASCIIPunctuation(character byte) bool {
	return strings.IndexByte("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~", character) >= 0
}

// docsPageURL turns a docs Markdown export link, such as ".../reference/cli.md#start-locally",
// into the web page link ".../reference/cli/#start-locally". Other links are returned unchanged.
func docsPageURL(target string) string {
	parsed, err := url.Parse(target)
	if err != nil || parsed.Host != docsSiteHost || !strings.HasSuffix(parsed.Path, ".md") {
		return target
	}
	parsed.Path = strings.TrimSuffix(parsed.Path, ".md") + "/"
	return parsed.String()
}
