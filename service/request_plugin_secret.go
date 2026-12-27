package service

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
)

const (
	// RequestPluginSecretPrefix marks an AES-256-GCM encrypted request plugin secret.
	RequestPluginSecretPrefix = "enc:v1:"
	// RequestPluginSecretMask is returned by admin APIs in place of stored password fields.
	RequestPluginSecretMask = "••••••••"

	maxPluginSecretSchemaCacheEntries  = 256
	maxPluginSecretDecryptCacheEntries = 512
)

var (
	pluginSecretSchemaCacheMu sync.RWMutex
	pluginSecretSchemaCache   = map[string]*pluginSecretSchemaNode{}

	pluginSecretDecryptCacheMu sync.RWMutex
	pluginSecretDecryptCache   = map[[sha256.Size]byte]json.RawMessage{}

	ephemeralPluginSecretWarnOnce sync.Once
)

type pluginSecretSchemaNode struct {
	Type       string                             `json:"type"`
	Format     string                             `json:"format"`
	Items      *pluginSecretSchemaNode            `json:"items"`
	Properties map[string]*pluginSecretSchemaNode `json:"properties"`
	hasSecret  bool
}

func (n *pluginSecretSchemaNode) computeHasPasswordField() bool {
	if n == nil {
		return false
	}
	if n.Type == "string" && n.Format == "password" {
		n.hasSecret = true
		return true
	}
	found := false
	if n.Items != nil && n.Items.computeHasPasswordField() {
		found = true
	}
	for _, prop := range n.Properties {
		if prop.computeHasPasswordField() {
			found = true
		}
	}
	n.hasSecret = found
	return found
}

func (n *pluginSecretSchemaNode) hasPasswordField() bool {
	return n != nil && n.hasSecret
}

func loadPluginSecretSchema(plugin *jsplugin.LoadedPlugin) (*pluginSecretSchemaNode, []byte) {
	if plugin == nil {
		return nil, nil
	}
	raw := plugin.Meta.ConfigSchemaJSON()
	if len(raw) == 0 {
		return nil, nil
	}
	key := string(raw)
	pluginSecretSchemaCacheMu.RLock()
	if cached, ok := pluginSecretSchemaCache[key]; ok {
		pluginSecretSchemaCacheMu.RUnlock()
		return cached, raw
	}
	pluginSecretSchemaCacheMu.RUnlock()

	var root pluginSecretSchemaNode
	if err := common.Unmarshal(raw, &root); err != nil {
		return nil, raw
	}
	root.computeHasPasswordField()
	node := &root

	pluginSecretSchemaCacheMu.Lock()
	if len(pluginSecretSchemaCache) >= maxPluginSecretSchemaCacheEntries {
		clear(pluginSecretSchemaCache)
	}
	pluginSecretSchemaCache[key] = node
	pluginSecretSchemaCacheMu.Unlock()
	return node, raw
}

func requestPluginSecretKey() []byte {
	sum := sha256.Sum256([]byte("new-api:request-plugin-secret:v1:" + common.CryptoSecret))
	return sum[:]
}

func requestPluginDecryptCacheKey(schemaRaw, config []byte) [sha256.Size]byte {
	h := sha256.New()
	_, _ = h.Write([]byte(common.CryptoSecret))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(schemaRaw)
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(config)
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return sum
}

// IsEncryptedRequestPluginSecret reports whether value carries the encrypted prefix.
func IsEncryptedRequestPluginSecret(value string) bool {
	return strings.HasPrefix(value, RequestPluginSecretPrefix)
}

// EncryptRequestPluginSecret encrypts a non-empty plaintext string using AES-256-GCM.
// Callers must pass plaintext (never already-encrypted values) so passwords literally
// starting with RequestPluginSecretPrefix are still encrypted and round-trip safely.
func EncryptRequestPluginSecret(plaintext string) (string, error) {
	if plaintext == "" {
		return "", nil
	}
	block, err := aes.NewCipher(requestPluginSecretKey())
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return RequestPluginSecretPrefix + base64.StdEncoding.EncodeToString(sealed), nil
}

// DecryptRequestPluginSecret decrypts an encrypted secret, or returns legacy plaintext untouched.
func DecryptRequestPluginSecret(value string) (string, error) {
	encoded, ok := strings.CutPrefix(value, RequestPluginSecretPrefix)
	if !ok {
		return value, nil
	}
	payload, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", fmt.Errorf("invalid encrypted plugin secret: %w", err)
	}
	block, err := aes.NewCipher(requestPluginSecretKey())
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(payload) < gcm.NonceSize() {
		return "", errors.New("invalid encrypted plugin secret: truncated payload")
	}
	plain, err := gcm.Open(nil, payload[:gcm.NonceSize()], payload[gcm.NonceSize():], nil)
	if err != nil {
		return "", fmt.Errorf("decrypt plugin secret: %w", err)
	}
	return string(plain), nil
}

// EncryptRequestPluginConfig encrypts every non-empty format:"password" field in config
// when a persistent CryptoSecret/SESSION_SECRET is configured. When only an ephemeral
// per-process secret exists, it logs a one-time warning and keeps plaintext so restarts
// do not permanently invalidate saved plugin configurations.
func EncryptRequestPluginConfig(plugin *jsplugin.LoadedPlugin, config json.RawMessage) (json.RawMessage, error) {
	return encryptRequestPluginConfigWithPreserved(plugin, config, nil)
}

func encryptRequestPluginConfigWithPreserved(plugin *jsplugin.LoadedPlugin, config json.RawMessage, preserved map[string]string) (json.RawMessage, error) {
	if len(bytes.TrimSpace(config)) == 0 {
		return config, nil
	}
	schema, _ := loadPluginSecretSchema(plugin)
	if !schema.hasPasswordField() {
		return config, nil
	}
	persistent := common.HasPersistentCryptoSecret()
	if !persistent && len(preserved) == 0 {
		ephemeralPluginSecretWarnOnce.Do(func() {
			logger.LogWarn(context.Background(), common.LogText("SESSION_SECRET/CRYPTO_SECRET is not explicitly configured; request plugin password fields are stored without encryption at rest so restarts remain readable"))
		})
		return config, nil
	}
	var parsed any
	if err := common.Unmarshal(config, &parsed); err != nil {
		return nil, err
	}
	changed, err := transformPluginConfigPasswords(schema, parsed, "", func(path, v string) (string, error) {
		if rawSaved, keep := preserved[path]; keep {
			return rawSaved, nil
		}
		if v == "" || !persistent {
			return v, nil
		}
		return EncryptRequestPluginSecret(v)
	})
	if err != nil {
		return nil, err
	}
	if !changed {
		return config, nil
	}
	encoded, err := common.Marshal(parsed)
	if err != nil {
		return nil, err
	}
	return encoded, nil
}

// ValidateAndEncryptRequestPluginConfig resolves masked secret placeholders against saved,
// runs plugin.ValidateConfig on the real values, and encrypts password fields for storage.
// If an untouched saved ciphertext cannot be decrypted (e.g. after a key change), its raw
// ciphertext is preserved verbatim so saving other instances is not blocked.
func ValidateAndEncryptRequestPluginConfig(plugin *jsplugin.LoadedPlugin, incoming, saved json.RawMessage) (json.RawMessage, error) {
	forValidate := incoming
	var preserved map[string]string
	if len(bytes.TrimSpace(saved)) > 0 {
		resolved, undecryptable, err := resolveRequestPluginSecretMasks(plugin, incoming, saved, true)
		if err != nil {
			return nil, err
		}
		forValidate = resolved
		preserved = undecryptable
	}
	validated, err := plugin.ValidateConfig(forValidate)
	if err != nil {
		return nil, err
	}
	return encryptRequestPluginConfigWithPreserved(plugin, validated, preserved)
}

// DecryptRequestPluginConfig decrypts encrypted format:"password" fields for runtime execution.
// If any encrypted field fails to decrypt, it is scrubbed to "" in the returned config (so
// ciphertext is never sent to external endpoints) and the first decryption error is returned.
func DecryptRequestPluginConfig(plugin *jsplugin.LoadedPlugin, config json.RawMessage) (json.RawMessage, error) {
	if !bytes.Contains(config, []byte(RequestPluginSecretPrefix)) {
		return config, nil
	}
	schema, schemaRaw := loadPluginSecretSchema(plugin)
	if !schema.hasPasswordField() {
		return config, nil
	}
	cacheKey := requestPluginDecryptCacheKey(schemaRaw, config)
	pluginSecretDecryptCacheMu.RLock()
	if cached, ok := pluginSecretDecryptCache[cacheKey]; ok {
		pluginSecretDecryptCacheMu.RUnlock()
		return cached, nil
	}
	pluginSecretDecryptCacheMu.RUnlock()

	var parsed any
	if err := common.Unmarshal(config, &parsed); err != nil {
		return nil, err
	}
	var firstErr error
	changed, _ := transformPluginConfigPasswords(schema, parsed, "", func(_, v string) (string, error) {
		if !IsEncryptedRequestPluginSecret(v) {
			return v, nil
		}
		plain, err := DecryptRequestPluginSecret(v)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			// Never leave ciphertext in runtime config where it could be sent to external APIs.
			return "", nil
		}
		return plain, nil
	})
	result := config
	if changed {
		encoded, err := common.Marshal(parsed)
		if err != nil {
			return nil, err
		}
		result = encoded
	}
	if firstErr != nil {
		return result, firstErr
	}
	pluginSecretDecryptCacheMu.Lock()
	if len(pluginSecretDecryptCache) >= maxPluginSecretDecryptCacheEntries {
		clear(pluginSecretDecryptCache)
	}
	pluginSecretDecryptCache[cacheKey] = result
	pluginSecretDecryptCacheMu.Unlock()
	return result, nil
}

// MaskRequestPluginConfig replaces non-empty password fields with RequestPluginSecretMask.
// When plugin is installed (non-nil), masking strictly follows schema format:"password" fields
// so non-password strings starting with RequestPluginSecretPrefix are never altered.
// When plugin is nil (uninstalled/disabled), any stored encrypted value is masked as fallback.
func MaskRequestPluginConfig(plugin *jsplugin.LoadedPlugin, config json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(config)) == 0 {
		return config
	}
	schema, _ := loadPluginSecretSchema(plugin)
	if plugin != nil {
		if !schema.hasPasswordField() {
			return config
		}
		var parsed any
		if err := common.Unmarshal(config, &parsed); err != nil {
			return config
		}
		changed, err := transformPluginConfigPasswords(schema, parsed, "", func(_, v string) (string, error) {
			if v == "" {
				return v, nil
			}
			return RequestPluginSecretMask, nil
		})
		if err != nil || !changed {
			return config
		}
		encoded, err := common.Marshal(parsed)
		if err != nil {
			return config
		}
		return encoded
	}
	if !bytes.Contains(config, []byte(RequestPluginSecretPrefix)) {
		return config
	}
	var parsed any
	if err := common.Unmarshal(config, &parsed); err != nil {
		return config
	}
	if !maskEncryptedValuesAny(&parsed) {
		return config
	}
	encoded, err := common.Marshal(parsed)
	if err != nil {
		return config
	}
	return encoded
}

// ResolveRequestPluginSecretMasks restores saved password values wherever incoming carries RequestPluginSecretMask.
// When plugin is non-nil, restored values are decrypted; when plugin is nil, saved ciphertext is kept as-is.
func ResolveRequestPluginSecretMasks(plugin *jsplugin.LoadedPlugin, incoming, saved json.RawMessage) (json.RawMessage, error) {
	resolved, _, err := resolveRequestPluginSecretMasks(plugin, incoming, saved, false)
	return resolved, err
}

func resolveRequestPluginSecretMasks(plugin *jsplugin.LoadedPlugin, incoming, saved json.RawMessage, preserveUndecryptable bool) (json.RawMessage, map[string]string, error) {
	if len(bytes.TrimSpace(incoming)) == 0 || len(bytes.TrimSpace(saved)) == 0 {
		return incoming, nil, nil
	}
	schema, _ := loadPluginSecretSchema(plugin)
	if plugin != nil && !schema.hasPasswordField() {
		return incoming, nil, nil
	}
	var inVal, savedVal any
	if err := common.Unmarshal(incoming, &inVal); err != nil {
		return incoming, nil, nil
	}
	if err := common.Unmarshal(saved, &savedVal); err != nil {
		return incoming, nil, nil
	}
	var (
		changed   bool
		err       error
		preserved map[string]string
	)
	if schema.hasPasswordField() {
		if preserveUndecryptable {
			preserved = map[string]string{}
		}
		changed, err = restorePasswordMasksWithSchema(schema, &inVal, savedVal, "", true, preserved)
	} else if plugin == nil {
		changed = restoreEncryptedMasksWithoutSchema(&inVal, savedVal)
	}
	if err != nil {
		return nil, nil, err
	}
	if len(preserved) == 0 {
		preserved = nil
	}
	if !changed {
		return incoming, preserved, nil
	}
	encoded, err := common.Marshal(inVal)
	if err != nil {
		return nil, nil, err
	}
	return encoded, preserved, nil
}

func joinSecretPath(parent, segment string) string {
	return parent + "/" + strings.ReplaceAll(strings.ReplaceAll(segment, "~", "~0"), "/", "~1")
}

func transformPluginConfigPasswords(node *pluginSecretSchemaNode, value any, path string, fn func(path, val string) (string, error)) (bool, error) {
	if node == nil || value == nil {
		return false, nil
	}
	switch node.Type {
	case "object":
		obj, ok := value.(map[string]any)
		if !ok || len(node.Properties) == 0 {
			return false, nil
		}
		changed := false
		for key, prop := range node.Properties {
			item, present := obj[key]
			if !present {
				continue
			}
			childPath := joinSecretPath(path, key)
			if prop.Type == "string" && prop.Format == "password" {
				s, ok := item.(string)
				if !ok {
					continue
				}
				next, err := fn(childPath, s)
				if err != nil {
					return false, err
				}
				if next != s {
					obj[key] = next
					changed = true
				}
				continue
			}
			c, err := transformPluginConfigPasswords(prop, item, childPath, fn)
			if err != nil {
				return false, err
			}
			if c {
				changed = true
			}
		}
		return changed, nil
	case "array":
		arr, ok := value.([]any)
		if !ok || node.Items == nil {
			return false, nil
		}
		changed := false
		for i, item := range arr {
			childPath := joinSecretPath(path, strconv.Itoa(i))
			if node.Items.Type == "string" && node.Items.Format == "password" {
				s, ok := item.(string)
				if !ok {
					continue
				}
				next, err := fn(childPath, s)
				if err != nil {
					return false, err
				}
				if next != s {
					arr[i] = next
					changed = true
				}
				continue
			}
			c, err := transformPluginConfigPasswords(node.Items, item, childPath, fn)
			if err != nil {
				return false, err
			}
			if c {
				changed = true
			}
		}
		return changed, nil
	}
	return false, nil
}

func maskEncryptedValuesAny(val *any) bool {
	switch typed := (*val).(type) {
	case string:
		if IsEncryptedRequestPluginSecret(typed) {
			*val = RequestPluginSecretMask
			return true
		}
	case map[string]any:
		changed := false
		for k, item := range typed {
			v := item
			if maskEncryptedValuesAny(&v) {
				typed[k] = v
				changed = true
			}
		}
		return changed
	case []any:
		changed := false
		for i, item := range typed {
			v := item
			if maskEncryptedValuesAny(&v) {
				typed[i] = v
				changed = true
			}
		}
		return changed
	}
	return false
}

func restorePasswordMasksWithSchema(node *pluginSecretSchemaNode, incoming *any, saved any, path string, decrypt bool, preserved map[string]string) (bool, error) {
	if node == nil || incoming == nil || saved == nil {
		return false, nil
	}
	switch node.Type {
	case "string":
		if node.Format != "password" {
			return false, nil
		}
		inStr, ok := (*incoming).(string)
		if !ok || inStr != RequestPluginSecretMask {
			return false, nil
		}
		savedStr, ok := saved.(string)
		if !ok || savedStr == "" {
			return false, nil
		}
		if decrypt {
			plain, err := DecryptRequestPluginSecret(savedStr)
			if err != nil {
				if preserved != nil {
					// Keep untouched undecryptable ciphertext intact so saving unrelated instances succeeds.
					preserved[path] = savedStr
					*incoming = savedStr
					return true, nil
				}
				return false, err
			}
			*incoming = plain
			return true, nil
		}
		*incoming = savedStr
		return true, nil
	case "object":
		inObj, ok1 := (*incoming).(map[string]any)
		savedObj, ok2 := saved.(map[string]any)
		if !ok1 || !ok2 || len(node.Properties) == 0 {
			return false, nil
		}
		changed := false
		for key, prop := range node.Properties {
			inItem, hasIn := inObj[key]
			savedItem, hasSaved := savedObj[key]
			if !hasIn || !hasSaved {
				continue
			}
			v := inItem
			c, err := restorePasswordMasksWithSchema(prop, &v, savedItem, joinSecretPath(path, key), decrypt, preserved)
			if err != nil {
				return false, err
			}
			if c {
				inObj[key] = v
				changed = true
			}
		}
		return changed, nil
	case "array":
		inArr, ok1 := (*incoming).([]any)
		savedArr, ok2 := saved.([]any)
		if !ok1 || !ok2 || node.Items == nil {
			return false, nil
		}
		changed := false
		limit := min(len(inArr), len(savedArr))
		for i := range limit {
			v := inArr[i]
			c, err := restorePasswordMasksWithSchema(node.Items, &v, savedArr[i], joinSecretPath(path, strconv.Itoa(i)), decrypt, preserved)
			if err != nil {
				return false, err
			}
			if c {
				inArr[i] = v
				changed = true
			}
		}
		return changed, nil
	}
	return false, nil
}

func restoreEncryptedMasksWithoutSchema(incoming *any, saved any) bool {
	if incoming == nil || saved == nil {
		return false
	}
	switch inTyped := (*incoming).(type) {
	case string:
		if inTyped != RequestPluginSecretMask {
			return false
		}
		if savedStr, ok := saved.(string); ok && IsEncryptedRequestPluginSecret(savedStr) {
			*incoming = savedStr
			return true
		}
	case map[string]any:
		savedObj, ok := saved.(map[string]any)
		if !ok {
			return false
		}
		changed := false
		for k, item := range inTyped {
			savedItem, ok := savedObj[k]
			if !ok {
				continue
			}
			v := item
			if restoreEncryptedMasksWithoutSchema(&v, savedItem) {
				inTyped[k] = v
				changed = true
			}
		}
		return changed
	case []any:
		savedArr, ok := saved.([]any)
		if !ok {
			return false
		}
		changed := false
		limit := min(len(inTyped), len(savedArr))
		for i := range limit {
			v := inTyped[i]
			if restoreEncryptedMasksWithoutSchema(&v, savedArr[i]) {
				inTyped[i] = v
				changed = true
			}
		}
		return changed
	}
	return false
}
