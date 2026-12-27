package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/setting/request_plugin_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func TestRequestPluginPasswordConfigEncryption(t *testing.T) {
	setupTaskPluginControllerTest(t)
	prevSecret := common.CryptoSecret
	common.CryptoSecret = "controller-test-secret-key"
	t.Cleanup(func() { common.CryptoSecret = prevSecret })

	originalOptions := common.OptionMap
	common.OptionMap = map[string]string{}
	t.Cleanup(func() { common.OptionMap = originalOptions })

	source := `export const meta = {
  apiVersion: 1,
  key: "rp-secret-api",
  name: "Secret API",
  version: "1.0.0",
  author: { name: "Test" },
  configSchema: {
    type: "object",
    properties: {
      label: { type: "string", title: "Label", default: "v1" },
      password: { type: "string", format: "password", title: "Password", default: "", minLength: 0 }
    }
  }
};
export function validateConfig(cfg) {
  if (cfg.password === "forbidden") throw new Error("password forbidden");
}
export function ingress(ctx) {
  return {
    action: "continue",
    effects: [{ type: "json.patch", ops: [{ op: "add", path: "/_seen_pass", value: ctx.config.password || "" }] }]
  };
}`

	plugin, err := jsplugin.DefaultRegistry.Register(source, jsplugin.Options{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = jsplugin.DefaultRegistry.Unregister(plugin.Meta.Key) })
	t.Cleanup(func() {
		require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{request_plugin_setting.InstancesOption: "[]"}))
	})

	callAs := func(role int, handler gin.HandlerFunc, method, body string) (int, string) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(method, "/api/request_plugin/instances", strings.NewReader(body))
		c.Set("role", role)
		handler(c)
		return recorder.Code, recorder.Body.String()
	}

	// 1. Save with plaintext password -> persisted encrypted, returned masked
	code, body := callAs(common.RoleRootUser, UpdateRequestPluginInstances, http.MethodPut,
		`{"instances":[{"id":"rp_sec1","name":"ES","plugin":"rp-secret-api","enabled":true,"global":true,"config":{"label":"v1","password":"my-es-pass"}}]}`)
	require.Equal(t, http.StatusOK, code, body)
	assert.NotContains(t, body, "my-es-pass")
	assert.NotContains(t, body, service.RequestPluginSecretPrefix)
	assert.Equal(t, service.RequestPluginSecretMask, gjson.Get(body, "data.instances.0.config.password").String())

	// Verify stored in memory/DB as encrypted ciphertext
	stored := request_plugin_setting.GetInstances()
	require.Len(t, stored, 1)
	storedPass := gjson.GetBytes(stored[0].Config, "password").String()
	assert.True(t, service.IsEncryptedRequestPluginSecret(storedPass))
	assert.NotContains(t, string(stored[0].Config), "my-es-pass")

	// 2. GetRequestPluginInstances returns masked for root, nil config for admin
	code, body = callAs(common.RoleRootUser, GetRequestPluginInstances, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, service.RequestPluginSecretMask, gjson.Get(body, "data.instances.0.config.password").String())
	assert.NotContains(t, body, "my-es-pass")

	code, body = callAs(common.RoleAdminUser, GetRequestPluginInstances, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, gjson.Null, gjson.Get(body, "data.instances.0.config").Type)

	// 3. GetOptions omits request_plugin_setting.instances
	common.OptionMap[request_plugin_setting.InstancesOption] = `secret-option-value`
	code, optBody := callAs(common.RoleRootUser, GetOptions, http.MethodGet, "")
	require.Equal(t, http.StatusOK, code, optBody)
	assert.NotContains(t, optBody, request_plugin_setting.InstancesOption)

	// 4. DryRun decrypts password before executing plugin hook
	code, dryBody := callAs(common.RoleRootUser, DryRunRequestPlugins, http.MethodPost,
		`{"format":"openai","model":"gpt","body":{"model":"gpt"}}`)
	require.Equal(t, http.StatusOK, code, dryBody)
	assert.Equal(t, "my-es-pass", gjson.Get(dryBody, "data.body._seen_pass").String())

	// 5. Updating another field while keeping masked password preserves original secret
	code, body = callAs(common.RoleRootUser, UpdateRequestPluginInstances, http.MethodPut,
		`{"instances":[{"id":"rp_sec1","name":"ES","plugin":"rp-secret-api","enabled":true,"global":true,"config":{"label":"v2","password":"`+service.RequestPluginSecretMask+`"}}]}`)
	require.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, "v2", gjson.Get(body, "data.instances.0.config.label").String())
	assert.Equal(t, service.RequestPluginSecretMask, gjson.Get(body, "data.instances.0.config.password").String())

	code, dryBody = callAs(common.RoleRootUser, DryRunRequestPlugins, http.MethodPost,
		`{"format":"openai","model":"gpt","body":{"model":"gpt"}}`)
	require.Equal(t, http.StatusOK, code, dryBody)
	assert.Equal(t, "my-es-pass", gjson.Get(dryBody, "data.body._seen_pass").String())

	// 6. Clearing password stores empty string and returns empty string
	code, body = callAs(common.RoleRootUser, UpdateRequestPluginInstances, http.MethodPut,
		`{"instances":[{"id":"rp_sec1","name":"ES","plugin":"rp-secret-api","enabled":true,"global":true,"config":{"label":"v2","password":""}}]}`)
	require.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, "", gjson.Get(body, "data.instances.0.config.password").String())
	var cleared map[string]any
	require.NoError(t, common.Unmarshal(request_plugin_setting.GetInstances()[0].Config, &cleared))
	assert.Equal(t, "", cleared["password"])

	// 7. Key rotation on one saved instance scrubs runtime secret (no ciphertext leak) and does not block saving another instance
	code, body = callAs(common.RoleRootUser, UpdateRequestPluginInstances, http.MethodPut,
		`{"instances":[{"id":"rp_sec1","name":"ES1","plugin":"rp-secret-api","enabled":true,"global":true,"config":{"label":"v1","password":"secret-1"}}]}`)
	require.Equal(t, http.StatusOK, code, body)

	common.CryptoSecret = "rotated-controller-test-secret-key"
	code, dryBody = callAs(common.RoleRootUser, DryRunRequestPlugins, http.MethodPost,
		`{"format":"openai","model":"gpt","body":{"model":"gpt"}}`)
	require.Equal(t, http.StatusOK, code, dryBody)
	assert.Equal(t, "", gjson.Get(dryBody, "data.body._seen_pass").String())

	code, body = callAs(common.RoleRootUser, UpdateRequestPluginInstances, http.MethodPut,
		`{"instances":[{"id":"rp_sec1","name":"ES1","plugin":"rp-secret-api","enabled":false,"global":true,"config":{"label":"v1","password":"`+service.RequestPluginSecretMask+`"}},{"id":"rp_sec2","name":"ES2","plugin":"rp-secret-api","enabled":true,"global":true,"config":{"label":"v2","password":"fresh-pass"}}]}`)
	require.Equal(t, http.StatusOK, code, body)
	code, dryBody = callAs(common.RoleRootUser, DryRunRequestPlugins, http.MethodPost,
		`{"format":"openai","model":"gpt","body":{"model":"gpt"}}`)
	require.Equal(t, http.StatusOK, code, dryBody)
	assert.Equal(t, "fresh-pass", gjson.Get(dryBody, "data.body._seen_pass").String())
}
