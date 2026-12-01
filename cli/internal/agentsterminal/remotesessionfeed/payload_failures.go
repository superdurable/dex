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

	"github.com/superdurable/dex/sdk-go/dex"
)

// describeFailure shows a payload failure as describePayloadFailure does,
// and any other error as describeError does.
func (feed *RemoteSessionFeed) describeFailure(err error) string {
	if text, isPayloadFailure := feed.describePayloadFailure(err); isPayloadFailure {
		return text
	}
	return describeError(err)
}

// describePayloadFailure returns the CLI's decryption guidance, without the
// key file's path or a final period, or false for other errors.
func (feed *RemoteSessionFeed) describePayloadFailure(err error) (string, bool) {
	var decodeError *dex.PayloadDecodeError
	switch {
	case feed.launch.Dex.PayloadCodec != nil && errors.As(err, &decodeError):
		keyID := ""
		if decodeError.KeyID != "" {
			keyID = ", key ID " + decodeError.KeyID
		}
		return fmt.Sprintf("the payload key file cannot decrypt or encrypt a session value (%s%s). "+
			"Use the key file that encrypted the session; dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it",
			decodeError.Category, keyID), true
	case feed.launch.Dex.PayloadCodec == nil && errors.Is(err, dex.ErrPayloadCodecNotConfigured):
		return "the session holds encrypted values, but payload encryption is off. " +
			"Set dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE to the key file that encrypted the session", true
	}
	return "", false
}
