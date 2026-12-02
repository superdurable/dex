// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package dexagents

import (
	"encoding/json"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// MaxSenderNameLength is the most Unicode code points AgentUserMessage.SenderName may have.
// Since 0.6.2.
const MaxSenderNameLength = 64

// IsValidSenderName reports whether a declared sender display name is valid.
//
// send_user_message refuses a message whose SenderName fails this check. Check a name a
// person typed with it before you send it, after you trim it. Every core applies the same
// rule. Since 0.6.2.
//
//	dexagents.IsValidSenderName("Alice")  // true
//	dexagents.IsValidSenderName(" Alice") // false
//
// It returns true when the name is valid UTF-8 with 1 to MaxSenderNameLength code points,
// contains no control character (Unicode category Cc), no format character such as a
// bidirectional override or a zero-width character (Cf), no surrogate (Cs), and no line or
// paragraph separator (Zl, Zp), and neither starts nor ends with a space separator (Zs); it
// returns false otherwise.
func IsValidSenderName(senderName string) bool {
	if !utf8.ValidString(senderName) {
		return false
	}
	runes := []rune(senderName)
	if len(runes) < 1 || len(runes) > MaxSenderNameLength {
		return false
	}
	for _, character := range runes {
		// Format characters can reverse or hide a label.
		if unicode.In(character, unicode.Cc, unicode.Cf, unicode.Cs, unicode.Zl, unicode.Zp) {
			return false
		}
	}
	return !unicode.Is(unicode.Zs, runes[0]) && !unicode.Is(unicode.Zs, runes[len(runes)-1])
}

// wireDeclaredName decodes a declared name field, keeping lone surrogates so IsValidSenderName refuses them.
//
// encoding/json picks the field and the last value as for *string, then calls UnmarshalJSON with that value.
type wireDeclaredName struct {
	name *string
}

// UnmarshalJSON decodes a JSON string or null.
//
// It returns an error when data is neither.
func (declared *wireDeclaredName) UnmarshalJSON(data []byte) error {
	if strings.TrimSpace(string(data)) == "null" {
		declared.name = nil
		return nil
	}
	var name string
	if err := json.Unmarshal(data, &name); err != nil {
		return err
	}
	if restored, hasLoneSurrogate := decodeJSONStringKeepingSurrogates(data); hasLoneSurrogate {
		name = restored
	}
	declared.name = &name
	return nil
}

// decodeJSONStringKeepingSurrogates decodes JSON string text, writing a lone surrogate escape as three bytes.
//
// It returns the decoded bytes and whether the text had a lone surrogate.
func decodeJSONStringKeepingSurrogates(raw []byte) (string, bool) {
	text := strings.TrimSpace(string(raw))
	if len(text) < 2 || text[0] != '"' || text[len(text)-1] != '"' {
		return "", false
	}
	text = text[1 : len(text)-1]
	var decoded []byte
	hasLoneSurrogate := false
	for index := 0; index < len(text); index++ {
		if text[index] != '\\' || index+1 >= len(text) {
			decoded = append(decoded, text[index])
			continue
		}
		index++
		switch text[index] {
		case 'b':
			decoded = append(decoded, '\b')
		case 'f':
			decoded = append(decoded, '\f')
		case 'n':
			decoded = append(decoded, '\n')
		case 'r':
			decoded = append(decoded, '\r')
		case 't':
			decoded = append(decoded, '\t')
		case 'u':
			first, isHex := hexRune(text, index+1)
			if !isHex {
				return "", false
			}
			index += 4
			if utf16.IsSurrogate(first) && first < 0xDC00 && index+6 < len(text) && text[index+1] == '\\' && text[index+2] == 'u' {
				if second, isSecondHex := hexRune(text, index+3); isSecondHex && second >= 0xDC00 && second <= 0xDFFF {
					decoded = utf8.AppendRune(decoded, utf16.DecodeRune(first, second))
					index += 6
					continue
				}
			}
			if utf16.IsSurrogate(first) {
				hasLoneSurrogate = true
				decoded = append(decoded, byte(0xE0|first>>12), byte(0x80|(first>>6)&0x3F), byte(0x80|first&0x3F))
				continue
			}
			decoded = utf8.AppendRune(decoded, first)
		default:
			decoded = append(decoded, text[index])
		}
	}
	return string(decoded), hasLoneSurrogate
}

// hexRune returns the code unit of the four hex digits at text[start:], and whether they are hex.
func hexRune(text string, start int) (rune, bool) {
	if start+4 > len(text) {
		return 0, false
	}
	value, err := strconv.ParseUint(text[start:start+4], 16, 16)
	return rune(value), err == nil
}

// BuildSenderNamedText returns the text the model sees for one user message.
//
// The session prefixes a message that has a sender name with that name, so the model knows
// who speaks when several people use one session. Since 0.6.2.
//
//	dexagents.BuildSenderNamedText(&name, "hello") // "Alice: hello" when name is "Alice"
//
// It returns "<senderName>: <text>" when senderName is non-nil, and text unchanged when it
// is nil.
func BuildSenderNamedText(senderName *string, text string) string {
	if senderName == nil {
		return text
	}
	return *senderName + ": " + text
}
