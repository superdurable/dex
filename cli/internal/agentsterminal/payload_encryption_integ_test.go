// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//go:build integration

package agentsterminal

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/superdurable/dex/agents/go/core/agentstest"
	"github.com/superdurable/dex/agents/go/core/remotesession"
	"github.com/superdurable/dex/sdk-go/dex"
)

// dexcli chats in an encrypted session with dex.payload_codec and names undecryptable values.
func TestChatWithAnEncryptedPythonWorker(t *testing.T) {
	keyDirectory := t.TempDir()
	keyFile := writeTestPayloadKeyFile(t, filepath.Join(keyDirectory, "payload-keys.json"))
	wrongKeyFile := writeTestPayloadKeyFile(t, filepath.Join(keyDirectory, "wrong-keys.json"))
	stack := newRealWorkerStackWithOptions(t, realWorkerStackOptions{payloadKeyFile: keyFile})
	sessionID := "terminal-ui-encrypted"
	stack.startSession(t, sessionID)

	t.Run("ChatsInAnEncryptedSession", func(t *testing.T) {
		chat := stack.openChatWithLaunch(t, sessionID, false, chatLaunch{methods: []string{}, payloadKeyFile: keyFile})
		chat.waitForScreen("Super Durable")
		chat.typeText("say secret apple\r")
		finished := stack.waitForSnapshot(t, sessionID, isIdleAfterTurns(1))
		require.Equal(t, "said: secret apple", lastAssistantText(finished))
		chat.waitForScreen("said: secret apple")
		chat.exit()
		stack.requireStoredEncrypted(t, sessionID)
	})

	t.Run("ResumeShowsTheDecryptedHistory", func(t *testing.T) {
		chat := stack.openChatWithLaunch(t, sessionID, true, chatLaunch{methods: []string{}, payloadKeyFile: keyFile})
		chat.waitForScreen("say secret apple")
		chat.waitForScreen("said: secret apple")
		chat.exit()
	})

	t.Run("AWrongKeyFileIsNamed", func(t *testing.T) {
		chat := stack.openChatWithLaunch(t, sessionID, true, chatLaunch{methods: []string{}, payloadKeyFile: wrongKeyFile})
		// The snapshot or the live event read may hit the wrong key first.
		chat.waitForScreen(": the payload key file cannot decrypt or encrypt a session value")
		chat.waitForScreen("authentication_failed, key ID k1")
		require.NotContains(t, chat.screen(), "secret apple")
		require.NotContains(t, chat.screen(), "wrong-keys.json")
		chat.exit()
	})

	t.Run("NoPayloadCodecIsNamed", func(t *testing.T) {
		chat := stack.openChatWithLaunch(t, sessionID, true, chatLaunch{methods: []string{}})
		chat.waitForScreen("the session holds encrypted values, but payload encryption is off")
		require.NotContains(t, chat.screen(), "secret apple")
		chat.exit()
	})
}

// requireStoredEncrypted checks that a client without the key file cannot
// read the session: the server holds only ciphertext.
func (stack *realWorkerStack) requireStoredEncrypted(t *testing.T, sessionID string) {
	t.Helper()
	flow, err := remotesession.NewRemoteSessionFlow(realWorkerFlowType)
	require.NoError(t, err)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	require.NoError(t, err)
	cache, err := agentstest.OpenTestBlobCache(filepath.Join(stack.stateDirectory, "plaintext-blob-cache"))
	require.NoError(t, err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: stack.address})
	require.NoError(t, err)
	defer func() { require.NoError(t, client.Close()) }()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, err = remotesession.NewRemoteSessionClient(client, flow).GetAgentSnapshot(ctx, sessionID)
	require.ErrorIs(t, err, dex.ErrPayloadCodecNotConfigured)
	// The history holds the message dexcli sent, as the server stores it.
	history, err := exec.CommandContext(ctx, stack.dexcli, "flow", "history", "-server", stack.address, sessionID).CombinedOutput()
	require.NoError(t, err, string(history))
	require.Contains(t, string(history), "encrypted value shown without decryption")
	require.NotContains(t, string(history), "secret apple")
}

// writeTestPayloadKeyFile writes a payload key file with one random key, k1.
func writeTestPayloadKeyFile(t *testing.T, path string) string {
	t.Helper()
	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)
	encoded, err := json.Marshal(map[string]any{
		"current_key_id": "k1",
		"keys":           map[string]string{"k1": base64.StdEncoding.EncodeToString(key)},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, encoded, 0o600))
	return path
}

// newTestPayloadEncryption returns the AES-GCM codec of a payload key file.
func newTestPayloadEncryption(t *testing.T, keyFile string) dex.PayloadEncryptionOptions {
	t.Helper()
	keys, err := dex.NewFilePayloadEncryptionKeyProvider(keyFile)
	require.NoError(t, err)
	codec, err := dex.NewAESGCMPayloadCodec(keys, dex.AESGCMPayloadCodecOptions{})
	require.NoError(t, err)
	return dex.PayloadEncryptionOptions{Codec: codec}
}
