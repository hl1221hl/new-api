package requestplugin

import (
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func registerESLogReporterPlugin(t *testing.T) *jsplugin.LoadedPlugin {
	t.Helper()
	source, err := os.ReadFile(filepath.Join("..", "..", "plugins", "custom", "ay-es-log-reporter", "plugin.js"))
	require.NoError(t, err)
	plugin, err := jsplugin.DefaultRegistry.Register(string(source), jsplugin.Options{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = jsplugin.DefaultRegistry.Unregister(plugin.Meta.Key) })
	return plugin
}

func TestESLogReporterPluginClaudeStreamFailoverAndEncryptedPassword(t *testing.T) {
	prevSecret := common.CryptoSecret
	common.CryptoSecret = "es-plugin-e2e-secret"
	t.Cleanup(func() { common.CryptoSecret = prevSecret })

	consumeLogs := common.LogConsumeEnabled
	common.LogConsumeEnabled = false
	t.Cleanup(func() { common.LogConsumeEnabled = consumeLogs })

	var failedHits atomic.Int32
	badES := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		failedHits.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"node down"}`))
	}))
	t.Cleanup(badES.Close)

	type esReq struct {
		Path string
		Auth string
		Body []byte
	}
	gotCh := make(chan esReq, 4)
	goodES := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		gotCh <- esReq{Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: payload}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"result":"created"}`))
	}))
	t.Cleanup(goodES.Close)

	setupPlugins(t, `[]`)
	plugin := registerESLogReporterPlugin(t)

	rawCfg, err := common.Marshal(map[string]any{
		"hosts":    []string{badES.URL, goodES.URL},
		"index":    "middle-newapi-log",
		"username": "filebeat-middle",
		"password": "super-secret-es-pass",
	})
	require.NoError(t, err)
	validated, err := plugin.ValidateConfig(rawCfg)
	require.NoError(t, err)
	encrypted, err := service.EncryptRequestPluginConfig(plugin, validated)
	require.NoError(t, err)
	assert.NotContains(t, string(encrypted), "super-secret-es-pass")

	setInstances(t, `[{"id":"es1","name":"ES Log","plugin":"ay-es-log-reporter","enabled":true,"global":true,"config":`+string(encrypted)+`}]`)

	started := time.Now().Add(-500 * time.Millisecond)
	reqBody := `{
		"model":"gemini-4-neon",
		"stream":true,
		"system":"You are a helpful coding assistant.",
		"thinking":{"type":"enabled","budget_tokens":8000},
		"tools":[{"name":"Read","input_schema":{"type":"object"}},{"name":"Bash","input_schema":{"type":"object"}}],
		"messages":[{"role":"user","content":"check status"}]
	}`
	c, _ := reportContext(t, reqBody, started)
	c.Request.URL.Path = "/v1/messages"
	c.Request.Header.Set("User-Agent", "Anthropic/Python 0.87.0")
	c.Set("username", "liujiangnan")
	c.Set("token_name", "test111")
	common.SetContextKey(c, constant.ContextKeyOriginalModel, "gemini-4-neon")

	steps, record, apiErr := Ingress(c, types.RelayFormatClaude)
	require.Nil(t, apiErr)
	info := &relaycommon.RelayInfo{
		OriginModelName: "gemini-4-neon",
		RelayFormat:     types.RelayFormatClaude,
		RequestURLPath:  "/v1/messages",
		UsingGroup:      "default",
		ChannelMeta: &relaycommon.ChannelMeta{
			ChannelId:         79,
			ChannelType:       24,
			UpstreamModelName: "gemini-4-neon",
		},
		StartTime:         started,
		FirstResponseTime: started.Add(150 * time.Millisecond),
	}
	info.SetRequestPluginIngress(steps, record)

	other := model.NewLogOther()
	other.SetPublic("cache_tokens", 300000)
	model.RecordConsumeLog(c, 5, model.RecordConsumeLogParams{PromptTokens: 320000, CompletionTokens: 500, Quota: 20000, Other: other})

	c.Writer.Header().Set("Content-Type", "text/event-stream")
	_, _ = c.Writer.WriteString("event: content_block_start\ndata: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"tool_use\",\"name\":\"Bash\"}}\n\n")
	_, _ = c.Writer.WriteString("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n")
	Report(c, types.RelayFormatClaude, info, nil, nil)

	select {
	case req := <-gotCh:
		assert.Equal(t, "/middle-newapi-log/_doc", req.Path)
		wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("filebeat-middle:super-secret-es-pass"))
		assert.Equal(t, wantAuth, req.Auth)
		assert.True(t, gjson.ValidBytes(req.Body))

		var doc map[string]any
		require.NoError(t, common.Unmarshal(req.Body, &doc))
		// Ensure strictly flat schema (no nested objects that could cause ES mapping explosion)
		for k, v := range doc {
			_, isNestedMap := v.(map[string]any)
			assert.False(t, isNestedMap, "field %s must not be a nested JSON object", k)
		}

		parsed := gjson.ParseBytes(req.Body)
		assert.Equal(t, "liujiangnan", parsed.Get("username").String())
		assert.Equal(t, "test111", parsed.Get("token_name").String())
		assert.Equal(t, "Anthropic/Python 0.87.0", parsed.Get("user_agent").String())
		assert.Equal(t, "anthropic-python", parsed.Get("client_family").String())
		assert.Equal(t, int64(79), parsed.Get("channel_id").Int())
		assert.True(t, parsed.Get("stream").Bool())
		assert.True(t, parsed.Get("success").Bool())
		assert.Equal(t, int64(200), parsed.Get("status").Int())
		assert.Equal(t, int64(320000), parsed.Get("prompt_tokens").Int())
		assert.Equal(t, int64(300000), parsed.Get("cache_tokens").Int())
		assert.InDelta(t, 0.9375, parsed.Get("cache_hit_ratio").Float(), 0.001)
		assert.True(t, parsed.Get("has_system_prompt").Bool())
		assert.True(t, parsed.Get("has_thinking").Bool())
		assert.Equal(t, int64(2), parsed.Get("tool_count").Int())
		assert.Equal(t, "Read", parsed.Get("tool_names.0").String())
		assert.Equal(t, "Bash", parsed.Get("tool_names.1").String())
		assert.Equal(t, "Bash", parsed.Get("tool_calls_used.0").String())
		assert.Equal(t, int64(1), parsed.Get("tool_call_count").Int())
		assert.Equal(t, "tool_use", parsed.Get("stop_reason").String())
		assert.Contains(t, parsed.Get("request_body").String(), "check status")
		assert.Contains(t, parsed.Get("response_body").String(), "tool_use")
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for ES report request")
	}
}

func TestESLogReporterPluginOversizedPayloadTruncatesToValidJSON(t *testing.T) {
	consumeLogs := common.LogConsumeEnabled
	common.LogConsumeEnabled = false
	t.Cleanup(func() { common.LogConsumeEnabled = consumeLogs })

	gotCh := make(chan []byte, 2)
	esServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		gotCh <- payload
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"result":"created"}`))
	}))
	t.Cleanup(esServer.Close)

	setupPlugins(t, `[]`)
	plugin := registerESLogReporterPlugin(t)
	rawCfg, err := common.Marshal(map[string]any{
		"hosts":                []string{esServer.URL},
		"index":                "middle-newapi-log",
		"maxRequestBodyBytes":  786432,
		"maxResponseBodyBytes": 524288,
	})
	require.NoError(t, err)
	validated, err := plugin.ValidateConfig(rawCfg)
	require.NoError(t, err)
	setInstances(t, `[{"id":"es2","name":"ES Big","plugin":"ay-es-log-reporter","enabled":true,"global":true,"config":`+string(validated)+`}]`)

	// Build a >1.1 MiB request with quotes and CJK characters that expand during JSON escaping
	hugeText := strings.Repeat(`中文"引号"测试\n`, 70000)
	reqBodyBytes, err := common.Marshal(map[string]any{
		"model":    "gpt-4o",
		"messages": []map[string]any{{"role": "user", "content": hugeText}},
	})
	require.NoError(t, err)

	started := time.Now()
	c, _ := reportContext(t, string(reqBodyBytes), started)
	longUA := strings.Repeat("a", 600)
	c.Request.Header.Set("User-Agent", longUA)
	_, _, apiErr := Ingress(c, types.RelayFormatOpenAI)
	require.Nil(t, apiErr)
	c.JSON(http.StatusOK, map[string]any{
		"choices": []map[string]any{{"finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": strings.Repeat("回复\"内容\"", 45000)}}},
	})
	Report(c, types.RelayFormatOpenAI, nil, nil, nil)

	select {
	case body := <-gotCh:
		assert.LessOrEqual(t, len(body), 960*1024, "ES payload must stay safely below 1 MiB utils.fetch limit")
		assert.True(t, gjson.ValidBytes(body), "ES payload must always be valid JSON")
		parsed := gjson.ParseBytes(body)
		assert.True(t, parsed.Get("request_truncated").Bool())
		assert.Equal(t, "stop", parsed.Get("stop_reason").String())
		assert.Equal(t, 512, len([]rune(parsed.Get("user_agent").String())))
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for oversized ES report request")
	}
}

func TestESLogReporterPluginUserFiltering(t *testing.T) {
	gotCh := make(chan []byte, 4)
	esServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		gotCh <- payload
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"result":"created"}`))
	}))
	t.Cleanup(esServer.Close)

	setupPlugins(t, `[]`)
	plugin := registerESLogReporterPlugin(t)
	rawCfg, err := common.Marshal(map[string]any{
		"hosts":        []string{esServer.URL},
		"index":        "middle-newapi-log",
		"includeUsers": []string{"liujiangnan"},
	})
	require.NoError(t, err)
	validated, err := plugin.ValidateConfig(rawCfg)
	require.NoError(t, err)
	setInstances(t, `[{"id":"es3","name":"ES Filter","plugin":"ay-es-log-reporter","enabled":true,"global":true,"config":`+string(validated)+`}]`)

	// Non-matching user -> skipped
	c1, _ := reportContext(t, `{"model":"gpt","messages":[{"role":"user","content":"skip"}]}`, time.Now())
	c1.Set("username", "alice")
	_, _, _ = Ingress(c1, types.RelayFormatOpenAI)
	c1.JSON(http.StatusOK, map[string]any{"id": "1"})
	Report(c1, types.RelayFormatOpenAI, nil, nil, nil)

	// Matching user -> delivered
	c2, _ := reportContext(t, `{"model":"gpt","messages":[{"role":"user","content":"keep"}]}`, time.Now())
	c2.Set("username", "liujiangnan")
	_, _, _ = Ingress(c2, types.RelayFormatOpenAI)
	c2.JSON(http.StatusOK, map[string]any{"id": "2"})
	Report(c2, types.RelayFormatOpenAI, nil, nil, nil)

	select {
	case body := <-gotCh:
		assert.Equal(t, "liujiangnan", gjson.GetBytes(body, "username").String())
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for filtered ES report")
	}
	assert.Empty(t, gotCh)
}
