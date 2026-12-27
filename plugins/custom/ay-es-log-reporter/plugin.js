// Elasticsearch log reporter plugin for new-api (pluginkit v1).
// Ships flat analytical fields and raw request/response strings to Elasticsearch
// via an ILM rollover alias (e.g. middle-newapi-log), with multi-host failover
// and strict < 1 MiB valid-JSON payload budgeting.

const MAX_FETCH_BODY_BYTES = 960 * 1024; // Safety margin under utils.fetch 1 MiB limit
const MAX_HOSTS_ATTEMPTED = 4; // Matches utils.fetch max 4 requests per hook call
const MAX_TOOL_NAMES = 64;
const MAX_TOOL_NAME_LEN = 128;
const MAX_ERROR_MSG_BYTES = 1024;
const TRUNCATED_SUFFIX = "...[truncated]";
const utf8Encoder = typeof globalThis.TextEncoder === "function" ? new globalThis.TextEncoder() : null;
const TRUNCATED_SUFFIX_BYTES = utf8Encoder ? utf8Encoder.encode(TRUNCATED_SUFFIX).length : TRUNCATED_SUFFIX.length;

export const meta = {
  apiVersion: 1,
  key: "ay-es-log-reporter",
  name: { en: "AY Elasticsearch log reporter", zh: "爱用 Elasticsearch 日志上报" },
  description: {
    en: "Asynchronously ships flat usage analytics and raw request/response bodies to Elasticsearch",
    zh: "异步上报扁平分析字段与原始请求/响应体至 Elasticsearch，故障不影响主链路",
  },
  version: "1.0.0",
  author: { name: "Internal" },
  configSchema: {
    type: "object",
    required: ["hosts", "index"],
    properties: {
      hosts: {
        type: "array",
        title: { en: "Elasticsearch hosts", zh: "Elasticsearch 节点地址" },
        description: {
          en: "One or more Elasticsearch HTTP(S) base URLs; requests rotate across hosts with automatic failover",
          zh: "一个或多个 ES HTTP(S) 节点地址，按请求轮询并在异常时自动切换节点",
        },
        minItems: 1,
        maxItems: 16,
        uniqueItems: true,
        items: {
          type: "string",
          format: "url",
          title: { en: "Host URL", zh: "节点 URL" },
          examples: ["http://172.20.0.12:9200"],
        },
        examples: [["http://172.20.0.12:9200", "http://172.20.0.13:9200"]],
      },
      index: {
        type: "string",
        title: { en: "Index / write alias", zh: "索引名 / 写别名" },
        description: {
          en: "Lowercase Elasticsearch write alias or index name (ILM rollover alias recommended)",
          zh: "全小写 ES 写别名或索引名（推荐使用绑定 ILM 的写别名，如 middle-newapi-log）",
        },
        default: "middle-newapi-log",
        minLength: 1,
        maxLength: 255,
        pattern: "^[a-z0-9][a-z0-9._-]{0,254}$",
        examples: ["middle-newapi-log"],
      },
      username: {
        type: "string",
        title: { en: "Username", zh: "用户名" },
        description: {
          en: "Basic Auth username; leave empty when Elasticsearch requires no authentication",
          zh: "Basic 认证用户名，无需认证时留空",
        },
        default: "",
        maxLength: 256,
        examples: ["filebeat-middle"],
      },
      password: {
        type: "string",
        format: "password",
        title: { en: "Password", zh: "密码" },
        description: {
          en: "Basic Auth password (stored encrypted in database)",
          zh: "Basic 认证密码（落盘自动加密存储）",
        },
        default: "",
        maxLength: 1024,
      },
      includeUsers: {
        type: "array",
        title: { en: "Include users", zh: "仅上报这些用户" },
        description: {
          en: "Optional username allow-list; leave empty to report all users",
          zh: "可选用户名白名单，留空表示上报所有用户",
        },
        default: [],
        maxItems: 200,
        uniqueItems: true,
        items: {
          type: "string",
          title: { en: "Username", zh: "用户名" },
          minLength: 1,
          maxLength: 128,
        },
      },
      excludeUsers: {
        type: "array",
        title: { en: "Exclude users", zh: "排除这些用户" },
        description: {
          en: "Optional username deny-list skipped from reporting",
          zh: "可选用户名黑名单，匹配的用户不上报",
        },
        default: [],
        maxItems: 200,
        uniqueItems: true,
        items: {
          type: "string",
          title: { en: "Username", zh: "用户名" },
          minLength: 1,
          maxLength: 128,
        },
      },
      includeRequestBody: {
        type: "boolean",
        title: { en: "Store raw request body", zh: "保留原始请求体" },
        description: {
          en: "Store raw request JSON as an unindexed string in request_body",
          zh: "将原始请求 JSON 以字符串形式存入 request_body（不建倒排索引）",
        },
        default: true,
      },
      includeResponseBody: {
        type: "boolean",
        title: { en: "Store raw response body", zh: "保留原始响应体" },
        description: {
          en: "Store raw response JSON/SSE events as an unindexed string in response_body",
          zh: "将原始响应 JSON 或流式事件以字符串形式存入 response_body（不建倒排索引）",
        },
        default: true,
      },
      maxRequestBodyBytes: {
        type: "integer",
        title: { en: "Max request body bytes", zh: "请求体最大保留字节数" },
        description: {
          en: "Truncate request_body past this UTF-8 byte limit while keeping the ES document valid JSON",
          zh: "超过此字节数时截断 request_body，同时保证最终写入 ES 的是完整 JSON",
        },
        default: 524288,
        minimum: 0,
        maximum: 786432,
        unit: "byte",
      },
      maxResponseBodyBytes: {
        type: "integer",
        title: { en: "Max response body bytes", zh: "响应体最大保留字节数" },
        description: {
          en: "Truncate response_body past this UTF-8 byte limit while keeping the ES document valid JSON",
          zh: "超过此字节数时截断 response_body，同时保证最终写入 ES 的是完整 JSON",
        },
        default: 262144,
        minimum: 0,
        maximum: 524288,
        unit: "byte",
      },
    },
  },
};

export function validateConfig(config) {
  if (!Array.isArray(config.hosts) || config.hosts.length === 0) {
    throw new Error("At least one Elasticsearch host URL is required");
  }
  for (const host of config.hosts) {
    if (typeof host !== "string" || !/^https?:\/\//.test(host.trim())) {
      throw new Error("Every Elasticsearch host must start with http:// or https://");
    }
  }
  const index = typeof config.index === "string" ? config.index.trim() : "";
  if (!/^[a-z0-9][a-z0-9._-]{0,254}$/.test(index)) {
    throw new Error("Elasticsearch index must be lowercase alphanumeric with '.', '_' or '-'");
  }
}

function utf8ByteLength(str) {
  if (!str) return 0;
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function truncateUtf8(str, maxBytes) {
  if (!str) return { text: "", truncated: false };
  if (maxBytes <= 0) return { text: "", truncated: str.length > 0 };
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs: 2 units -> 4 bytes).
  if (str.length * 3 <= maxBytes) return { text: str, truncated: false };
  if (str.length <= maxBytes && utf8ByteLength(str) <= maxBytes) return { text: str, truncated: false };
  const budget = Math.max(0, maxBytes - TRUNCATED_SUFFIX_BYTES);
  if (budget === 0) return { text: "", truncated: true };
  // A prefix within budget UTF-8 bytes has at most budget UTF-16 code units.
  let hi = Math.min(str.length, budget);
  if (hi > 0 && hi < str.length) {
    const prev = str.charCodeAt(hi - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) hi--;
  }
  let candidate = str.slice(0, hi);
  if (utf8ByteLength(candidate) <= budget) {
    return { text: candidate + TRUNCATED_SUFFIX, truncated: true };
  }
  // Binary search the longest UTF-16 prefix whose UTF-8 encoding fits in budget.
  let lo = 0;
  while (lo < hi) {
    let mid = (lo + hi + 1) >> 1;
    const prev = str.charCodeAt(mid - 1);
    if (prev >= 0xd800 && prev <= 0xdbff && mid > lo + 1) mid--;
    if (utf8ByteLength(candidate.slice(0, mid)) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    const last = candidate.charCodeAt(lo - 1);
    if (last >= 0xd800 && last <= 0xdbff) lo--;
  }
  return { text: candidate.slice(0, lo) + TRUNCATED_SUFFIX, truncated: true };
}

function classifyClientFamily(ua) {
  if (!ua) return "unknown";
  const lower = ua.toLowerCase();
  if (lower.includes("claude-cli") || lower.includes("claude-code")) return "claude-code";
  if (lower.includes("deepseek-harness") || lower.includes("dsh-profile")) return "deepseek-harness";
  if (lower.includes("codex")) return "codex";
  if (lower.includes("codebuddy")) return "codebuddy";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("opencode")) return "opencode";
  if (lower.includes("cline") || lower.includes("roo-code")) return "cline";
  if (lower.includes("aider")) return "aider";
  if (lower.includes("anthropic/python")) return "anthropic-python";
  if (lower.includes("anthropic/js") || lower.includes("anthropic/typescript")) return "anthropic-js";
  if (lower.includes("openai/python")) return "openai-python";
  if (lower.includes("openai/js") || lower.includes("openai/typescript")) return "openai-js";
  if (lower.includes("google-genai")) return "google-genai";
  if (lower.includes("litellm")) return "litellm";
  if (lower.includes("langchain")) return "langchain";
  if (lower.includes("curl/")) return "curl";
  if (lower.includes("python-httpx") || lower.includes("python-requests") || lower.includes("aiohttp")) return "python-http";
  if (lower.includes("go-http-client")) return "go-http";
  if (lower.includes("mozilla/")) return "browser";
  return "other";
}

function pushUniqueName(list, seen, name) {
  if (typeof name !== "string") return;
  const trimmed = name.trim();
  if (!trimmed || seen[trimmed]) return;
  seen[trimmed] = true;
  if (list.length < MAX_TOOL_NAMES) {
    list.push(trimmed.length > MAX_TOOL_NAME_LEN ? trimmed.slice(0, MAX_TOOL_NAME_LEN) : trimmed);
  }
}

function extractRequestSignals(format, body) {
  const signals = {
    message_count: 0,
    has_system_prompt: false,
    has_thinking: false,
    reasoning_effort: "",
    tool_count: 0,
    tool_names: [],
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) return signals;

  const toolSeen = Object.create(null);
  if (Array.isArray(body.messages)) {
    signals.message_count = body.messages.length;
    for (const msg of body.messages) {
      if (msg && (msg.role === "system" || msg.role === "developer")) {
        signals.has_system_prompt = true;
        break;
      }
    }
  } else if (Array.isArray(body.input)) {
    signals.message_count = body.input.length;
  } else if (typeof body.input === "string" && body.input.length > 0) {
    signals.message_count = 1;
  } else if (Array.isArray(body.contents)) {
    signals.message_count = body.contents.length;
  }

  if (body.system !== undefined && body.system !== null && body.system !== "") {
    if (!Array.isArray(body.system) || body.system.length > 0) signals.has_system_prompt = true;
  }
  if (typeof body.instructions === "string" && body.instructions.trim() !== "") {
    signals.has_system_prompt = true;
  }
  if (body.systemInstruction || body.system_instruction) {
    signals.has_system_prompt = true;
  }

  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim() !== "") {
    signals.reasoning_effort = body.reasoning_effort.trim();
    signals.has_thinking = true;
  } else if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string" && body.reasoning.effort.trim() !== "") {
    signals.reasoning_effort = body.reasoning.effort.trim();
    signals.has_thinking = true;
  }
  if (body.thinking && typeof body.thinking === "object") {
    const t = body.thinking.type;
    if (t === "enabled" || t === "adaptive" || (typeof body.thinking.budget_tokens === "number" && body.thinking.budget_tokens > 0)) {
      signals.has_thinking = true;
    }
  }
  const genCfg = body.generationConfig || body.generation_config;
  if (genCfg && typeof genCfg === "object") {
    const tc = genCfg.thinkingConfig || genCfg.thinking_config;
    if (tc && typeof tc === "object") {
      if (typeof tc.thinkingLevel === "string" && tc.thinkingLevel) {
        signals.reasoning_effort = signals.reasoning_effort || tc.thinkingLevel.toLowerCase();
        signals.has_thinking = true;
      } else if (typeof tc.thinkingBudget === "number" && tc.thinkingBudget > 0) {
        signals.has_thinking = true;
      } else if (tc.includeThoughts === true) {
        signals.has_thinking = true;
      }
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!tool || typeof tool !== "object") continue;
      if (typeof tool.name === "string") {
        signals.tool_count++;
        pushUniqueName(signals.tool_names, toolSeen, tool.name);
      } else if (tool.function && typeof tool.function.name === "string") {
        signals.tool_count++;
        pushUniqueName(signals.tool_names, toolSeen, tool.function.name);
      } else if (Array.isArray(tool.functionDeclarations)) {
        for (const decl of tool.functionDeclarations) {
          if (decl && typeof decl.name === "string") {
            signals.tool_count++;
            pushUniqueName(signals.tool_names, toolSeen, decl.name);
          }
        }
      } else if (Array.isArray(tool.function_declarations)) {
        for (const decl of tool.function_declarations) {
          if (decl && typeof decl.name === "string") {
            signals.tool_count++;
            pushUniqueName(signals.tool_names, toolSeen, decl.name);
          }
        }
      } else if (typeof tool.type === "string" && tool.type !== "function") {
        signals.tool_count++;
        pushUniqueName(signals.tool_names, toolSeen, tool.type);
      }
    }
  }
  if (format === "openai" && Array.isArray(body.functions)) {
    for (const fn of body.functions) {
      if (fn && typeof fn.name === "string") {
        signals.tool_count++;
        pushUniqueName(signals.tool_names, toolSeen, fn.name);
      }
    }
  }

  return signals;
}

function inspectResponseObject(obj, usedTools, seenTools, state) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;

  // OpenAI Chat Completions (non-stream & stream chunk)
  if (Array.isArray(obj.choices)) {
    for (const choice of obj.choices) {
      if (!choice || typeof choice !== "object") continue;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        state.stopReason = choice.finish_reason;
      }
      const container = choice.message || choice.delta;
      if (container && Array.isArray(container.tool_calls)) {
        for (const tc of container.tool_calls) {
          if (tc && tc.function && typeof tc.function.name === "string" && tc.function.name) {
            state.toolCallCount++;
            pushUniqueName(usedTools, seenTools, tc.function.name);
          }
        }
      }
    }
  }

  // Claude Messages (non-stream)
  if (typeof obj.stop_reason === "string" && obj.stop_reason) {
    state.stopReason = obj.stop_reason;
  }
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (block && block.type === "tool_use" && typeof block.name === "string") {
        state.toolCallCount++;
        pushUniqueName(usedTools, seenTools, block.name);
      }
    }
  }

  // Claude Messages (stream SSE events)
  if (obj.type === "content_block_start" && obj.content_block && obj.content_block.type === "tool_use" && typeof obj.content_block.name === "string") {
    state.toolCallCount++;
    pushUniqueName(usedTools, seenTools, obj.content_block.name);
  }
  if (obj.type === "message_delta" && obj.delta && typeof obj.delta.stop_reason === "string" && obj.delta.stop_reason) {
    state.stopReason = obj.delta.stop_reason;
  }

  // OpenAI Responses (non-stream & stream SSE events)
  if (obj.type === "response.output_item.added" && obj.item && (obj.item.type === "function_call" || obj.item.type === "custom_tool_call") && typeof obj.item.name === "string") {
    state.toolCallCount++;
    pushUniqueName(usedTools, seenTools, obj.item.name);
  }
  if ((obj.type === "response.completed" || obj.type === "response.incomplete" || obj.type === "response.failed") && obj.response && typeof obj.response === "object") {
    if (typeof obj.response.status === "string" && obj.response.status) {
      state.stopReason = obj.response.status;
    }
  } else if (Array.isArray(obj.output)) {
    if (typeof obj.status === "string" && obj.status) {
      state.stopReason = obj.status;
    }
    for (const item of obj.output) {
      if (item && (item.type === "function_call" || item.type === "custom_tool_call") && typeof item.name === "string") {
        state.toolCallCount++;
        pushUniqueName(usedTools, seenTools, item.name);
      }
    }
  }

  // Gemini Native (non-stream & stream)
  if (Array.isArray(obj.candidates)) {
    for (const cand of obj.candidates) {
      if (!cand || typeof cand !== "object") continue;
      if (typeof cand.finishReason === "string" && cand.finishReason) {
        state.stopReason = cand.finishReason;
      }
      const parts = cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : null;
      if (parts) {
        for (const part of parts) {
          const fc = part && (part.functionCall || part.function_call);
          if (fc && typeof fc.name === "string" && fc.name) {
            state.toolCallCount++;
            pushUniqueName(usedTools, seenTools, fc.name);
          }
        }
      }
    }
  }
}

function extractResponseSignals(response) {
  const usedTools = [];
  const seenTools = Object.create(null);
  const state = { stopReason: "", toolCallCount: 0 };
  if (!response || typeof response !== "object") {
    return { tool_calls_used: usedTools, tool_call_count: 0, stop_reason: "" };
  }
  if (response.stream && Array.isArray(response.events)) {
    for (const ev of response.events) {
      if (ev && ev.data && typeof ev.data === "object") {
        inspectResponseObject(ev.data, usedTools, seenTools, state);
      }
    }
  } else if (response.body && typeof response.body === "object") {
    inspectResponseObject(response.body, usedTools, seenTools, state);
  }
  return {
    tool_calls_used: usedTools,
    tool_call_count: state.toolCallCount,
    stop_reason: state.stopReason,
  };
}

function serializeBodyField(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function buildSafePayload(doc, maxTotalBytes) {
  let payload = JSON.stringify(doc);
  if (payload.length * 3 <= maxTotalBytes) return payload;
  let size = utf8ByteLength(payload);
  if (size <= maxTotalBytes) return payload;

  // Shrink request_body first, then response_body, until final JSON strictly fits.
  for (let round = 0; round < 6 && size > maxTotalBytes; round++) {
    const excess = size - maxTotalBytes;
    const reqLen = typeof doc.request_body === "string" ? utf8ByteLength(doc.request_body) : 0;
    const respLen = typeof doc.response_body === "string" ? utf8ByteLength(doc.response_body) : 0;
    if (reqLen > 0 && reqLen >= respLen) {
      // Escaped JSON strings can expand up to ~2x; trim conservatively faster.
      const nextBudget = Math.max(0, reqLen - Math.max(excess, Math.ceil(reqLen * 0.25)) - 1024);
      const cut = truncateUtf8(doc.request_body, nextBudget);
      doc.request_body = cut.text;
      doc.request_truncated = true;
    } else if (respLen > 0) {
      const nextBudget = Math.max(0, respLen - Math.max(excess, Math.ceil(respLen * 0.25)) - 1024);
      const cut = truncateUtf8(doc.response_body, nextBudget);
      doc.response_body = cut.text;
      doc.response_truncated = true;
    } else {
      // Last-resort safeguard if metadata itself is unexpectedly huge.
      if (doc.error_message) {
        doc.error_message = truncateUtf8(doc.error_message, 256).text;
      }
      doc.tool_names = [];
      doc.tool_calls_used = [];
      payload = JSON.stringify(doc);
      break;
    }
    payload = JSON.stringify(doc);
    size = utf8ByteLength(payload);
  }
  return payload;
}

function startHostIndex(hostsLen, requestId, startedAt) {
  if (hostsLen <= 1) return 0;
  let hash = typeof startedAt === "number" ? (startedAt | 0) : 0;
  if (typeof requestId === "string") {
    for (let i = 0; i < requestId.length; i++) {
      hash = ((hash << 5) - hash + requestId.charCodeAt(i)) | 0;
    }
  }
  return Math.abs(hash) % hostsLen;
}

export function report(ctx, record) {
  const config = ctx.config || {};
  const hosts = Array.isArray(config.hosts) ? config.hosts : [];
  if (hosts.length === 0) return;

  const username = record.user && typeof record.user.username === "string" ? record.user.username : "";
  if (Array.isArray(config.includeUsers) && config.includeUsers.length > 0) {
    if (!config.includeUsers.includes(username)) return;
  }
  if (Array.isArray(config.excludeUsers) && config.excludeUsers.length > 0) {
    if (config.excludeUsers.includes(username)) return;
  }

  const reqBodyObj = record.request ? record.request.body : null;
  const reqSignals = extractRequestSignals(ctx.format || "", reqBodyObj);
  const respSignals = extractResponseSignals(record.response);

  const status = record.response && typeof record.response.status === "number"
    ? record.response.status
    : (record.error && typeof record.error.status === "number" ? record.error.status : 0);
  const taskStatus = record.task && typeof record.task.status === "string" ? record.task.status.toUpperCase() : "";
  const success = !record.error && (record.response ? (status >= 200 && status < 300) : taskStatus === "SUCCESS");

  const usage = record.usage || {};
  const promptTokens = typeof usage.promptTokens === "number" ? usage.promptTokens : 0;
  const completionTokens = typeof usage.completionTokens === "number" ? usage.completionTokens : 0;
  const cacheTokens = typeof usage.cacheTokens === "number" ? usage.cacheTokens : 0;
  const cacheWriteTokens = typeof usage.cacheWriteTokens === "number"
    ? usage.cacheWriteTokens
    : (typeof usage.cacheCreationTokens === "number" ? usage.cacheCreationTokens : 0);
  const inputTokensTotal = typeof usage.inputTokensTotal === "number" ? usage.inputTokensTotal : promptTokens;
  const cacheDenom = inputTokensTotal > 0 ? inputTokensTotal : promptTokens;
  const cacheHitRatio = cacheDenom > 0 ? Math.min(1, Math.round((cacheTokens / cacheDenom) * 10000) / 10000) : 0;

  const rawReqStr = serializeBodyField(reqBodyObj);
  const rawReqBytes = utf8ByteLength(rawReqStr);
  let requestBody = "";
  let requestTruncated = false;
  if (config.includeRequestBody !== false && rawReqStr) {
    const limit = typeof config.maxRequestBodyBytes === "number" ? config.maxRequestBodyBytes : 524288;
    const cut = truncateUtf8(rawReqStr, limit);
    requestBody = cut.text;
    requestTruncated = cut.truncated;
  }

  let rawRespStr = "";
  if (record.response) {
    if (record.response.stream && Array.isArray(record.response.events)) {
      rawRespStr = serializeBodyField(record.response.events);
    } else if (record.response.body !== undefined) {
      rawRespStr = serializeBodyField(record.response.body);
    }
  }
  const responseBytes = record.response && typeof record.response.bytes === "number"
    ? record.response.bytes
    : utf8ByteLength(rawRespStr);
  let responseBody = "";
  let responseTruncated = Boolean(record.response && record.response.truncated);
  if (config.includeResponseBody !== false && rawRespStr) {
    const limit = typeof config.maxResponseBodyBytes === "number" ? config.maxResponseBodyBytes : 262144;
    const cut = truncateUtf8(rawRespStr, limit);
    responseBody = cut.text;
    if (cut.truncated) responseTruncated = true;
  }

  const userAgent = typeof record.userAgent === "string" ? record.userAgent : "";
  const startedAt = typeof record.startedAt === "number" && record.startedAt > 0 ? record.startedAt : Date.now();

  const doc = {
    "@timestamp": new Date(startedAt).toISOString(),
    request_id: record.requestId || "",
    user_id: record.user && typeof record.user.id === "number" ? record.user.id : 0,
    username: username,
    token_id: record.token && typeof record.token.id === "number" ? record.token.id : 0,
    token_name: record.token && typeof record.token.name === "string" ? record.token.name : "",
    user_agent: userAgent,
    client_family: classifyClientFamily(userAgent),
    model: ctx.model || "",
    upstream_model: ctx.upstreamModel || "",
    group: ctx.group || "",
    channel_id: ctx.channel && typeof ctx.channel.id === "number" ? ctx.channel.id : 0,
    channel_type: ctx.channel && typeof ctx.channel.type === "number" ? ctx.channel.type : 0,
    format: ctx.format || "",
    path: ctx.path || "",
    stream: Boolean(record.response && record.response.stream),
    status: status,
    success: success,
    duration_ms: typeof record.durationMs === "number" ? record.durationMs : 0,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cache_tokens: cacheTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_hit_ratio: cacheHitRatio,
    cost_usd: record.cost && typeof record.cost.usd === "number" ? record.cost.usd : 0,
    cost_quota: record.cost && typeof record.cost.quota === "number" ? record.cost.quota : 0,
    message_count: reqSignals.message_count,
    has_system_prompt: reqSignals.has_system_prompt,
    has_thinking: reqSignals.has_thinking,
    reasoning_effort: reqSignals.reasoning_effort,
    tool_count: reqSignals.tool_count,
    tool_names: reqSignals.tool_names,
    tool_calls_used: respSignals.tool_calls_used,
    tool_call_count: respSignals.tool_call_count,
    stop_reason: respSignals.stop_reason,
    media_count: record.request && Array.isArray(record.request.media) ? record.request.media.length : 0,
    request_bytes: rawReqBytes,
    response_bytes: responseBytes,
    request_truncated: requestTruncated,
    response_truncated: responseTruncated,
    request_body: requestBody,
    response_body: responseBody,
  };

  if (typeof record.firstResponseMs === "number") {
    doc.first_response_ms = record.firstResponseMs;
  }
  if (record.error) {
    doc.error_type = typeof record.error.type === "string" ? record.error.type : "";
    doc.error_code = record.error.code === undefined || record.error.code === null ? "" : String(record.error.code);
    doc.error_message = typeof record.error.message === "string" ? truncateUtf8(record.error.message, MAX_ERROR_MSG_BYTES).text : "";
  }

  const payload = buildSafePayload(doc, MAX_FETCH_BODY_BYTES);
  const headers = { "Content-Type": "application/json" };
  const authUser = typeof config.username === "string" ? config.username : "";
  const authPass = typeof config.password === "string" ? config.password : "";
  if (authUser !== "" || authPass !== "") {
    headers.Authorization = "Basic " + utils.base64(authUser + ":" + authPass);
  }

  const indexName = (typeof config.index === "string" && config.index.trim()) || "middle-newapi-log";
  const start = startHostIndex(hosts.length, record.requestId, startedAt);
  const attempts = Math.min(hosts.length, MAX_HOSTS_ATTEMPTED);
  let lastErr = null;

  for (let i = 0; i < attempts; i++) {
    const rawHost = String(hosts[(start + i) % hosts.length] || "").trim().replace(/\/+$/, "");
    if (!rawHost) continue;
    const url = rawHost + "/" + encodeURIComponent(indexName) + "/_doc";
    let nonRetryable = false;
    try {
      const res = utils.fetch({
        url: url,
        method: "POST",
        headers: headers,
        body: payload,
      });
      if (res.status >= 200 && res.status < 300) {
        return;
      }
      lastErr = new Error("ES HTTP " + res.status);
      // Do not retry non-429 client errors (e.g. 400 mapping / 401 auth) across nodes.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        nonRetryable = true;
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
      if (nonRetryable) {
        throw err;
      }
    }
  }

  if (lastErr) throw lastErr;
}
