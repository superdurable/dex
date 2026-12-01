// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"errors"
	"fmt"
	"strings"

	"github.com/superdurable/dex/sdk-go/dex"
)

// describePayloadFailure returns the agents CLI's fixed sentence, without
// its final period, for a value the launch document's key file cannot
// decrypt, or for an encrypted value read without one. It returns false for
// any other error.
func (feed *RemoteSessionFeed) describePayloadFailure(err error) (string, bool) {
	var sentence string
	var decodeError *dex.PayloadDecodeError
	switch {
	case feed.launch.Dex.PayloadCodec != nil && errors.As(err, &decodeError):
		keyID := ""
		if decodeError.KeyID != "" {
			keyID = ", key ID " + decodeError.KeyID
		}
		sentence = fmt.Sprintf("the payload key file %s cannot decrypt or encrypt a session value (%s%s). "+
			"Use the key file that encrypted the session; dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it.",
			feed.launch.Dex.PayloadCodec.KeyFile, decodeError.Category, keyID)
	case feed.launch.Dex.PayloadCodec == nil && errors.Is(err, dex.ErrPayloadCodecNotConfigured):
		sentence = "the session holds encrypted values, but payload encryption is off. " +
			"Set dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE to the key file that encrypted the session."
	default:
		return "", false
	}
	return strings.TrimSuffix(sentence, "."), true
}

// describeFailure shows err as describePayloadFailure does, else as
// describeError does.
func (feed *RemoteSessionFeed) describeFailure(err error) string {
	if text, isPayloadFailure := feed.describePayloadFailure(err); isPayloadFailure {
		return text
	}
	return describeError(err)
}
