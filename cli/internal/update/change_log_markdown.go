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
	content, err := io.ReadAll(io.LimitReader(response.Body, changeLogMarkdownMaxBytes))
	if err != nil {
		return "", fmt.Errorf("read docs change log: %w", err)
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

// changeLogReleaseSections returns the non-empty sections of one release in the docs change-log export.
// Each section line is one bullet prefixed "- ", in plain text.
// It returns nil when the release is missing or its entry does not have the expected shape.
//
// An entry starts at its anchor line, such as `<a id="v1-48-2"></a>`, followed by `### 1.48.2 (date)`.
// Sections are `**Title**` lines with "- " bullets; indented lines continue a bullet.
// The entry ends at the next anchor or at a level 1 or 2 heading.
func changeLogReleaseSections(changeLogMarkdown string, tagName string) []releaseNotesSection {
	parts, isValid := releaseVersionParts(tagName)
	if !isValid {
		return nil
	}
	anchorLine := `<a id="` + changeLogAnchor(tagName) + `"></a>`
	versionHeading := fmt.Sprintf("### %d.%d.%d ", parts[0], parts[1], parts[2])
	lines := strings.Split(strings.ReplaceAll(changeLogMarkdown, "\r\n", "\n"), "\n")
	startIndex := -1
	for index, line := range lines {
		if strings.TrimSpace(line) == anchorLine {
			startIndex = index + 1
			break
		}
	}
	if startIndex < 0 {
		return nil
	}
	var entry changeLogEntryBuilder
	hasVersionHeading := false
	for _, line := range lines[startIndex:] {
		trimmedLine := strings.TrimSpace(line)
		if strings.HasPrefix(trimmedLine, "<a id=") || strings.HasPrefix(trimmedLine, "# ") || strings.HasPrefix(trimmedLine, "## ") {
			break
		}
		if strings.HasPrefix(trimmedLine, "### ") {
			if hasVersionHeading || !strings.HasPrefix(trimmedLine+" ", versionHeading) {
				break
			}
			hasVersionHeading = true
			continue
		}
		switch titleMatch := changeLogSectionTitlePattern.FindStringSubmatch(trimmedLine); {
		case titleMatch != nil:
			entry.flushBullet()
			entry.sections = append(entry.sections, releaseNotesSection{title: strings.TrimSpace(titleMatch[1])})
		case strings.HasPrefix(trimmedLine, "- ") || strings.HasPrefix(trimmedLine, "* "):
			entry.flushBullet()
			entry.bullet = []string{strings.TrimSpace(trimmedLine[2:])}
		case trimmedLine == "":
			entry.flushBullet()
		case entry.bullet != nil:
			entry.bullet = append(entry.bullet, trimmedLine)
		}
	}
	entry.flushBullet()
	if !hasVersionHeading {
		return nil
	}
	var nonEmptySections []releaseNotesSection
	for _, section := range entry.sections {
		if !isEmptySection(section) {
			nonEmptySections = append(nonEmptySections, section)
		}
	}
	if len(nonEmptySections) == 0 {
		return nil
	}
	return nonEmptySections
}

// changeLogEntryBuilder collects the sections of one change-log entry while its lines are read.
type changeLogEntryBuilder struct {
	sections []releaseNotesSection
	// bullet holds the source lines of the bullet being read, or nil between bullets.
	bullet []string
}

// flushBullet adds the bullet being read to the last section. A bullet before any section title is dropped.
func (entry *changeLogEntryBuilder) flushBullet() {
	if len(entry.bullet) > 0 && len(entry.sections) > 0 {
		lastSection := &entry.sections[len(entry.sections)-1]
		lastSection.lines = append(lastSection.lines, "- "+plainChangeLogText(strings.Join(entry.bullet, " ")))
	}
	entry.bullet = nil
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
