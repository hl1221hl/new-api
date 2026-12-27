package service

import (
	"encoding/json"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testPasswordPluginSource = `
export const meta = {
  apiVersion: 1,
  key: "secret-test-plugin",
  name: { en: "Secret test" },
  description: { en: "Tests password field encryption" },
  version: "1.0.0",
  author: { name: "Test" },
  configSchema: {
    type: "object",
    properties: {
      url: { type: "string", format: "url", title: "URL" },
      note: { type: "string", title: "Note" },
      password: { type: "string", format: "password", title: "Password", default: "" },
      nested: {
        type: "object",
        title: "Nested",
        properties: {
          token: { type: "string", format: "password", title: "Token" },
        },
      },
      keys: {
        type: "array",
        title: "Keys",
        items: { type: "string", format: "password", title: "Key" },
      },
    },
  },
};
export function report() {}
`

func TestRequestPluginSecretEncryptionLifecycle(t *testing.T) {
	prev := common.CryptoSecret
	common.CryptoSecret = "unit-test-request-plugin-secret-key"
	t.Cleanup(func() { common.CryptoSecret = prev })

	reg := jsplugin.NewRegistry()
	plugin, err := reg.Register(testPasswordPluginSource, jsplugin.Options{Key: "secret-test-plugin"})
	require.NoError(t, err)

	plain := json.RawMessage(`{"url":"http://127.0.0.1:9200","password":"es-super-secret","nested":{"token":"tok-1"},"keys":["k1","","k2"]}`)

	// Encrypt
	encrypted, err := EncryptRequestPluginConfig(plugin, plain)
	require.NoError(t, err)
	assert.NotContains(t, string(encrypted), "es-super-secret")
	assert.NotContains(t, string(encrypted), "tok-1")
	assert.NotContains(t, string(encrypted), "\"k1\"")
	assert.Contains(t, string(encrypted), RequestPluginSecretPrefix)

	var encMap map[string]any
	require.NoError(t, common.Unmarshal(encrypted, &encMap))
	assert.Equal(t, "http://127.0.0.1:9200", encMap["url"])
	assert.True(t, IsEncryptedRequestPluginSecret(encMap["password"].(string)))
	keysArr := encMap["keys"].([]any)
	assert.True(t, IsEncryptedRequestPluginSecret(keysArr[0].(string)))
	assert.Equal(t, "", keysArr[1].(string))
	assert.True(t, IsEncryptedRequestPluginSecret(keysArr[2].(string)))

	// Decrypt round-trip
	decrypted, err := DecryptRequestPluginConfig(plugin, encrypted)
	require.NoError(t, err)
	assert.JSONEq(t, string(plain), string(decrypted))

	// Masking hides both schema password fields and encrypted values
	masked := MaskRequestPluginConfig(plugin, encrypted)
	assert.JSONEq(t, `{"url":"http://127.0.0.1:9200","password":"••••••••","nested":{"token":"••••••••"},"keys":["••••••••","","••••••••"]}`, string(masked))

	// Masking even when plugin is nil (missing/disabled) still hides enc:v1: values
	maskedNoPlugin := MaskRequestPluginConfig(nil, encrypted)
	assert.JSONEq(t, string(masked), string(maskedNoPlugin))

	// Resolving masks restores decrypted values for validation, allows clearing, and allows replacing
	incoming := json.RawMessage(`{"url":"http://127.0.0.2:9200","password":"••••••••","nested":{"token":"new-tok"},"keys":["••••••••","",""]}`)
	resolved, err := ResolveRequestPluginSecretMasks(plugin, incoming, encrypted)
	require.NoError(t, err)
	assert.JSONEq(t, `{"url":"http://127.0.0.2:9200","password":"es-super-secret","nested":{"token":"new-tok"},"keys":["k1","",""]}`, string(resolved))

	// JSON clients that escape non-ASCII runes as \u2022 must also restore the saved secret
	unicodeEscaped := json.RawMessage(`{"url":"http://127.0.0.2:9200","password":"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022","nested":{"token":"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022"},"keys":["\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022","",""]}`)
	resolvedEscaped, err := ResolveRequestPluginSecretMasks(plugin, unicodeEscaped, encrypted)
	require.NoError(t, err)
	assert.JSONEq(t, `{"url":"http://127.0.0.2:9200","password":"es-super-secret","nested":{"token":"tok-1"},"keys":["k1","",""]}`, string(resolvedEscaped))

	// Resolving masks when plugin is nil keeps saved ciphertext untouched
	resolvedNoPlugin, err := ResolveRequestPluginSecretMasks(nil, maskedNoPlugin, encrypted)
	require.NoError(t, err)
	assert.JSONEq(t, string(encrypted), string(resolvedNoPlugin))

	// Legacy plaintext passthrough
	legacyPlain, err := DecryptRequestPluginConfig(plugin, plain)
	require.NoError(t, err)
	assert.JSONEq(t, string(plain), string(legacyPlain))

	// Cached decrypt returns identical plaintext on repeated calls
	decryptedAgain, err := DecryptRequestPluginConfig(plugin, encrypted)
	require.NoError(t, err)
	assert.JSONEq(t, string(plain), string(decryptedAgain))
}

func TestRequestPluginSecretEdgeCases(t *testing.T) {
	prev := common.CryptoSecret
	common.CryptoSecret = "edge-case-request-plugin-secret-key"
	t.Cleanup(func() { common.CryptoSecret = prev })

	reg := jsplugin.NewRegistry()
	plugin, err := reg.Register(testPasswordPluginSource, jsplugin.Options{Key: "secret-edge-plugin"})
	require.NoError(t, err)

	// 1. Non-password field starting with enc:v1: is NOT masked when plugin schema is known
	nonPasswordPrefix := json.RawMessage(`{"url":"http://127.0.0.1:9200","note":"enc:v1:not-a-secret","password":"real-pass"}`)
	encrypted, err := ValidateAndEncryptRequestPluginConfig(plugin, nonPasswordPrefix, nil)
	require.NoError(t, err)
	masked := MaskRequestPluginConfig(plugin, encrypted)
	assert.JSONEq(t, `{"url":"http://127.0.0.1:9200","note":"enc:v1:not-a-secret","password":"••••••••"}`, string(masked))

	// 2. Password literally starting with enc:v1: is still encrypted and round-trips safely
	literalPrefix := json.RawMessage(`{"url":"http://127.0.0.1:9200","password":"enc:v1:literal-pass"}`)
	encLiteral, err := ValidateAndEncryptRequestPluginConfig(plugin, literalPrefix, nil)
	require.NoError(t, err)
	assert.NotContains(t, string(encLiteral), "literal-pass")
	decLiteral, err := DecryptRequestPluginConfig(plugin, encLiteral)
	require.NoError(t, err)
	assert.JSONEq(t, string(literalPrefix), string(decLiteral))

	// 3. Undecryptable ciphertext at runtime is scrubbed to empty string (never leaks enc:v1:)
	corrupted := json.RawMessage(`{"url":"http://127.0.0.1:9200","password":"enc:v1:corrupted-payload"}`)
	scrubbed, decErr := DecryptRequestPluginConfig(plugin, corrupted)
	require.Error(t, decErr)
	assert.JSONEq(t, `{"url":"http://127.0.0.1:9200","password":""}`, string(scrubbed))

	// 4. Undecryptable saved ciphertext preserved verbatim when untouched, and replaceable with new password
	untouched := json.RawMessage(`{"url":"http://127.0.0.2:9200","password":"••••••••"}`)
	preserved, err := ValidateAndEncryptRequestPluginConfig(plugin, untouched, corrupted)
	require.NoError(t, err)
	assert.JSONEq(t, `{"url":"http://127.0.0.2:9200","password":"enc:v1:corrupted-payload"}`, string(preserved))

	replaced := json.RawMessage(`{"url":"http://127.0.0.2:9200","password":"brand-new-pass"}`)
	encReplaced, err := ValidateAndEncryptRequestPluginConfig(plugin, replaced, corrupted)
	require.NoError(t, err)
	decReplaced, err := DecryptRequestPluginConfig(plugin, encReplaced)
	require.NoError(t, err)
	assert.JSONEq(t, string(replaced), string(decReplaced))

	// 5. Without persistent secret, config stays plaintext at rest while API masking still works
	common.CryptoSecret = ""
	assert.False(t, common.HasPersistentCryptoSecret())
	plainSaved, err := ValidateAndEncryptRequestPluginConfig(plugin, json.RawMessage(`{"url":"http://127.0.0.1:9200","password":"plain-fallback"}`), nil)
	require.NoError(t, err)
	assert.JSONEq(t, `{"url":"http://127.0.0.1:9200","password":"plain-fallback"}`, string(plainSaved))
	assert.JSONEq(t, `{"url":"http://127.0.0.1:9200","password":"••••••••"}`, string(MaskRequestPluginConfig(plugin, plainSaved)))
}
