# DuckAI CPA · 对外 API 文档

> DuckAI CPA v2 把 **duck.ai** 的网页对话能力包装成 **OpenAI 兼容 API**。
> 面向调用方（SDK / 客户端）的稳定接口说明；管理后台与内部管理接口见
> [`ADMIN_API_V2.md`](./ADMIN_API_V2.md)（v2 唯一契约，v1 的 `ADMIN_API.md` 已废弃），
> 上游协议与反爬挑战细节见 [`PROTOCOL.md`](./PROTOCOL.md)。

- 默认地址：`http://127.0.0.1:8787`
- OpenAI Base URL：`http://127.0.0.1:8787/v1`
- 响应格式：JSON；流式为 `text/event-stream`
- **鉴权（v2 破坏性变更）：所有 `/v1/*` 请求必须携带 `Authorization: Bearer <apiKey>`**；
  无 Key / 错误 Key → `401 invalid_api_key`
- **上游 RPS 队列**：所有上游调用统一 FIFO 排队（默认 `rps=1`、同时 1 个执行），
  排队满/超时 → `429 queue_full` / `queue_timeout`
- **免费/付费模型**：`/v1/models` 标注 `paid` / `available`；默认 `allowPaidModels=false` 时付费模型请求返回
  `403 model_requires_subscription`

> ⚠️ 本项目仅用于**个人学习与私有部署**：它依赖 duck.ai 的匿名网页会话，请遵守 duck.ai 的服务条款，
> 不要对外提供公共服务或用于批量抓取。匿名额度受限时上游会返回 429，详见[常见问题](#常见问题-faq)。

---

## 目录

1. [认证](#1-认证)
2. [模型列表 `GET /v1/models`](#2-模型列表-get-v1models)
3. [对话补全 `POST /v1/chat/completions`](#3-对话补全-post-v1chatcompletions)
4. [Responses API `POST /v1/responses`](#4-responses-api-post-v1responses)
5. [图片生成与编辑（OpenAI Images 兼容）](#5-图片生成与编辑openai-images-兼容)
6. [健康检查 `GET /healthz`](#6-健康检查-get-healthz)
7. [`reasoning_effort` 映射](#7-reasoning_effort-映射)
8. [工具映射（联网搜索 / 图片生成）](#8-工具映射联网搜索--图片生成)
9. [错误码](#9-错误码)
10. [OpenAI SDK 接入](#10-openai-sdk-接入)
11. [管理接口](#11-管理接口)
12. [常见问题 FAQ](#常见问题-faq)

---

## 1. 认证

### 1.1 调用 `/v1/*`（强制 API Key）

v2 起没有 `auth.required` 开关：**所有 `/v1/*` 请求都必须携带 API Key**。

| 场景 | 行为 |
| --- | --- |
| 携带正确 `Authorization: Bearer sk-duck-…` | 正常处理，并计入该 Key 的使用统计 |
| 缺少 / 错误 / 已吊销的 Key | `401`，`{"error":{"message","type":"authentication_error","code":"invalid_api_key"}}` |

- 首次启动（或所有 Key 被吊销后重启）会自动创建 label 为 `default` 的 Key，
  **完整值只打印一次到启动日志**，并写入 `data/keys.json`；
- 更多 Key 在管理后台「API Key」页创建（完整值也仅展示一次），形如 `sk-duck-xxxxxxxx`；
- adminToken 与 API Key 是两套凭据：adminToken 只用于 `/admin/api/*`，普通 API Key 不能访问管理接口。

```bash
curl http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer sk-duck-xxxxxxxx"
```

### 1.2 通用约定

- 请求体必须是 JSON 对象（`Content-Type: application/json`），最大 8 MB，超出返回 `413`。
- 所有错误均为 OpenAI 风格：

  ```json
  {
    "error": {
      "message": "Unknown model \"gpt-9\". Available models: ...",
      "type": "invalid_request_error",
      "code": "model_not_found",
      "param": "model"
    }
  }
  ```

- 响应头会带 `X-Request-Id`，便于在服务端日志中定位。
- CORS 由 `server.cors` 控制（默认 `true`，回显 `*`）；预检 `OPTIONS` 不需要鉴权。

---

## 2. 模型列表 `GET /v1/models`

返回 duck.ai 的模型目录（OpenAI `list` 格式）。v2 起每个模型都带 **免费/付费标记**：
`paid` / `tier` / `available` / `requires_subscription` / `display_name` / `supported_reasoning_efforts` / `tools`。

### 请求

> v2 强制鉴权：任何 `/v1/*` 请求都必须带 API Key。

```bash
curl http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer sk-duck-xxxxxxxx"
```

### 响应

```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-6-luna",
      "object": "model",
      "created": 1735689600,
      "owned_by": "OpenAI",
      "created_by": "OpenAI",
      "display_name": "GPT-6 Luna",
      "paid": false,
      "tier": "free",
      "available": true,
      "requires_subscription": false,
      "reasoning": true,
      "supported_reasoning_efforts": ["none", "low"],
      "tools": ["web_search", "image_generation"],
      "context_window_chars": 20000,
      "context_window": 6667,
      "max_input_chars": 20000,
      "max_input_tokens": 6667,
      "input_char_limit": 16000,
      "max_output_tokens": 4096,
      "max_output_tokens_estimated": true,
      "compaction_supported": false,
      "compaction_trigger": null,
      "compaction_threshold_tokens": null,
      "activation_target_pair_count": 0,
      "session_limit_behavior": "new_chat",
      "default": true
    },
    {
      "id": "claude-opus-5-5",
      "object": "model",
      "created": 1735689600,
      "owned_by": "Anthropic",
      "created_by": "Anthropic",
      "display_name": "Claude Opus 5.5",
      "paid": true,
      "tier": "pro",
      "available": false,
      "requires_subscription": true,
      "reasoning": true,
      "supported_reasoning_efforts": ["none", "low", "medium"],
      "tools": ["web_search", "image_generation"]
    }
  ],
  "default_model": "gpt-6-luna"
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 对外模型 ID，可直接用于 `model` 参数 |
| `display_name` | 展示名（如 `GPT-6 Luna`） |
| `owned_by` / `created_by` | 模型提供方（OpenAI / Anthropic / Google / Mistral AI） |
| `paid` | 是否付费模型（Plus/Pro 订阅） |
| `tier` | 上游档位：`free` / `plus` / `pro` |
| `available` | 当前网关是否允许调用（付费模型在 `allowPaidModels=false` 时为 `false`） |
| `requires_subscription` | 是否需要 duck.ai 订阅 |
| `reasoning` | 是否支持 `reasoning_effort` |
| `supported_reasoning_efforts` | 该模型支持的推理档位 |
| `tools` | 支持的工具：`web_search` / `image_generation` |
| `context_window_chars` | 单次会话可用上下文（**字符**，实测约 20,000；来源见 `docs/CONTEXT-TOKENS.md`） |
| `context_window` / `max_input_tokens` | 由字符数按 3 字符/token 估算的 token 值（仅参考） |
| `max_input_chars` | 单条消息字符上限（实测 ≈19,999，超限返回 413 `context_length_exceeded`） |
| `input_char_limit` | duck.ai 前端展示的输入上限（免费模型 16,000 字符，属于 UI 软限制） |
| `max_output_tokens` | 输出 token 上限（**估算值**，见下一字段） |
| `max_output_tokens_estimated` | `true` 表示该值来自估算而非上游实测硬上限 |
| `compaction_supported` | 是否支持自动上下文压缩（duck.ai 白名单模型） |
| `compaction_trigger` | 触发方式；支持压缩时为 `tokens`（服务端 `[SUMMARY_REFRESH_HINT]`），否则 `null` |
| `compaction_threshold_tokens` | 压缩 token 阈值；服务端运行期下发，未知时为 `null` |
| `activation_target_pair_count` | 自动压缩的 pair 阈值；`0` 表示使用 fallback（≥4 pairs） |
| `session_limit_behavior` | 会话达到上限时的行为：`summarize_and_continue`（先摘要再继续）/ `new_chat`（只能新开会话，如 gpt-6-luna） |
| `default` | 是否为网关默认模型 |
| `default_model` | 顶层扩展字段，当前默认模型 |

> `data` 中可能同时返回 `duck-` 前缀形式（相同元数据，便于兼容旧客户端）。
> 配置的别名（如 `gpt-6` / `gpt6` / `duck`）不单独列出，但可直接作为 `model` 参数使用。

模型 ID 解析规则（`model` 参数同此）：

1. 精确匹配目录 id；
2. 去掉一层 `duck-` 前缀后匹配（`duck-gpt-6-luna` → `gpt-6-luna`）；
3. 匹配 `models.aliases` 配置或内置别名（`gpt-6` / `gpt6` / `duck` → `gpt-6-luna`）；
4. 仍未匹配 → `400 model_not_found`。省略 `model` 时使用 `duck.defaultModel`。

免费 / 付费模型（`config.duck.allowPaidModels` 默认 `false`）：

| 分类 | 模型 id |
| --- | --- |
| **免费**（匿名可用） | `gpt-6-luna`、`gpt-5.4-mini`、`claude-haiku-4-5`、`mistral-small-2603`、`tinfoil/gpt-oss-120b`、`tinfoil/gemma4-31b` |
| **付费**（Plus/Pro 订阅） | `gpt-5.6-terra`、`gpt-5.6-sol`、`claude-sonnet-5-5`、`claude-opus-5-5` |

- `allowPaidModels=false`（默认）：`/v1/models` 仍列出付费模型，但 `paid:true, available:false, requires_subscription:true`；
  对它们发起请求 → **`403 model_requires_subscription`**；
- `allowPaidModels=true`：放行付费模型（失败由上游错误映射，如
  `ERR_ACCOUNT_LIMIT` → `403 upstream_subscription_required`）；
- 设置入口：管理后台「设置」页的 `allowPaidModels` 开关，或 `PUT /admin/api/config`。

> 实际可用模型以 `GET /v1/models` 与 `GET /admin/api/models` 的实时返回为准。

---

## 2.1 客户端压缩 `POST /v1/compact`（v2.21）

会话达到上游上限时网关返回 **409 `conversation_limit_reached`**，不会自动压缩。调用方可显式压缩：

```bash
curl http://127.0.0.1:8787/v1/compact \
  -H "Authorization: Bearer sk-duck-xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6-luna",
    "keep_recent_messages": 6,
    "max_summary_chars": 4000,
    "messages": [
      { "role": "user", "content": "..." },
      { "role": "assistant", "content": "..." }
    ],
    "previous_summary": "（可选）上一次摘要文本"
  }'
```

响应：

```json
{
  "object": "compaction",
  "model": "gpt-6-luna",
  "summary": {
    "text": "- 用户目标…\n- 已确认事实…",
    "version": 1,
    "covered_message_count": 7,
    "covered_pair_count": 3,
    "trigger": "client",
    "saved_chars": 187,
    "model": "gpt-6-luna",
    "anchor_id": null
  },
  "kept_messages": [{ "role": "user", "content": "..." }],
  "usage": { "input_chars": 187, "summary_chars": 145 }
}
```

验证：对真实上游实测返回 200，摘要内容正确（2026-11-02）。

### v2.71 增补：含图历史、长历史与重复压缩

- **含图历史**：`messages[].images[]` 会一并参与摘要（不再丢弃）。duck.ai 原生 `/summarize` 只接受
  `{role,text}`，无法看到图片，因此含图时强制走 chat 摘要，并把完整历史（文本 + 原图）渲染成
  `conversation-context.pdf` 作为 `files` 附件发送；`summary.imageCount` 回显图片数，`summary.fallbackReason`
  为 `multimodal_history`。PDF 超过 15 页 → **413 `summary_pdf_capacity_exceeded`**；某张图无法解码/嵌入 →
  **502 `summary_image_incomplete`**。两者都不会落库，也不会替换既有摘要。
- **长历史**：输入超出预算时按**真实序列化长度**分块滚动合并（`summary.chunks` 为实际轮数），不再保留尾部截断；
  每块发送前校验长度不超过 `inputCharsLimit`。单条消息本身超预算或既有摘要装不进滚动预算 →
  **413 `summary_input_too_large`**（`retriable:false`）。分块只避免输入被截尾，摘要本身仍受
  `max_summary_chars` 限制，不保证语义无损。
- **图片格式**：摘要 PDF 仅能嵌入 PNG/JPEG；WebP 在普通聊天可用，但在摘要路径上显式返回
  **502 `summary_image_incomplete`**，不会静默跳过。渲染环境问题（如缺 CJK 字体）返回
  **502 `summary_pdf_render_failed`**，不误报为容量超限。
- **重复压缩**：`covered_message_count` 为**累计覆盖数**（含此前已压缩的消息），单调递增；第二次压缩只摘要
  上次保留的尾部，客户端拿到的 `kept_messages` 也只剩尚未摘要的部分。
  覆盖边界失效（消息被截断到覆盖范围内、`covered_message_count` 大于当前消息数、锚点丢失）时，
  旧摘要视为不可用并从 0 重建，不会 clamp 后假装已全部覆盖。
- **自动路径**：上述严格错误（含图不完整、PDF 超页、输入超预算、渲染失败）不会被普通聊天的
  “回退裁剪”吞掉；只有普通上游失败才继续旧回退。
- **摘要元数据**：`/v1/compact` 的响应字段仍为 snake_case，且本版**不**新增图片字段——
  `summary` 仍只有 `text`/`version`/`covered_message_count`/`covered_pair_count`/`trigger`/`saved_chars`/`model`/`anchor_id`。
  图片与分块统计只存在于**管理后台会话摘要对象**（camelCase，见下），`/v1/compact` 不对外暴露。

```json
"summary": {
  "text": "…",
  "version": 3,
  "covered_message_count": 12,
  "covered_pair_count": 6,
  "trigger": "client",
  "saved_chars": 187,
  "model": "gpt-6-luna",
  "anchor_id": null
}
```

管理后台会话摘要（`GET /admin/api/test/sessions/:id` 的 `session.summary`）为 camelCase，
额外带 `imageCount` / `chunks` / `contextPdf:{filename,pages,bytes,imageCount}`（PDF 只存元数据，不含 base64）。

### 409 错误示例

```json
{
  "error": {
    "message": "The model has reached the maximum conversation length",
    "type": "invalid_request_error",
    "code": "conversation_limit_reached",
    "hint": "会话已达到 duck.ai 长度上限：请新建会话继续；或由客户端先调用 POST /v1/compact 生成摘要，再用摘要作 system prompt 重新发起请求。"
  }
}
```

```text
POST /v1/chat/completions
→ HTTP 409 conversation_limit_reached（不再自动 trim/压缩）
→ 客户端选择：新开会话（简单）/ 调 POST /v1/compact 拿摘要（继续同一逻辑会话）
```

---

## 3. 对话补全 `POST /v1/chat/completions`

### 3.1 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `model` | string | 否 | 模型 id / 别名；缺省用 `duck.defaultModel`；付费模型需 `duck.allowPaidModels=true`，否则 403 |
| `messages` | array | **是** | OpenAI 消息数组，至少包含一条非空 user 消息 |
| `stream` | boolean | 否 | `true` 返回 SSE 流；默认 `false` |
| `stream_options.include_usage` | boolean | 否 | 流式末尾追加一个 `choices: []` 的 usage chunk |
| `reasoning_effort` | string | 否 | `none` / `minimal` / `low` / `medium` / `high`；也可用 `reasoning.effort`；默认 `none` |
| `tools` | array | 否 | 仅支持 `{"type":"web_search"}` 与 `{"type":"image_generation"}`；**默认**不可用的 tool 会被静默丢弃（不报错），在「模型配置 → 危险 / 高级操作」关闭“静默清理”后返回 400（见 `docs/ADMIN_API_V2.md` §26） |
| `web_search` | boolean | 否 | `tools` 的快捷写法，等价于 `tools:[{"type":"web_search"}]` |
| `image_generation` | boolean | 否 | `tools` 的快捷写法，等价于 `tools:[{"type":"image_generation"}]` |

消息格式：

- `role`：`system` / `developer` / `user` / `assistant`；
- `content`：字符串，或 `[{ "type": "text", "text": "..." }]` 形式的 parts 数组；
- `system` / `developer` 消息会与网关默认提示词合并（见 [FAQ](#system-prompt-为什么默认走-inline-模式)）；
- **图片输入（v2.65）**：`image_url` / `input_image` / `image` 等 part 会被解析并转发给上游，支持：
  - data URL：`{type:"image_url",image_url:{url:"data:image/png;base64,..."}}`（也可 `image_url` 直接是字符串）；
  - 内联 base64（Anthropic / LiteLLM 形状）：`{type:"image",source:{type:"base64",media_type:"image/png",data:"..."}}`、
    `{type:"image",data:"...",mime_type:"image/png"}`、`{type:"image",b64:"...",format:"png"}`；
  - 文件形式：`input_file` 的 mimeType 为 `image/*` 时按图片处理；
  - **远程 http(s) URL 不支持**（避免 SSRF，网关不下载）：返回 400 `image_url_remote_unsupported`，
    请客户端先下载再以 data URL / base64 传入。
  用户上传的图片会被转成上游可接受的 PNG 并缩到长边 ≤512px（上游只接受 PNG/WebP，JPEG 会 400 sc22）。
  图片会写入会话历史（`history.messages[].images`）。
- 多轮对话直接把历史 `user` / `assistant` 消息按顺序传入即可。

> OpenAI 的 `temperature` / `max_tokens` / `top_p` / `stop` 等采样参数**当前不支持**（上游为网页会话协议），
> 传入会被忽略；`max_tokens` 不会截断输出，请客户端自行控制。

### 3.2 非流式示例

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-duck-REPLACE_ME" \
  -d '{
    "model": "gpt-6-luna",
    "messages": [
      {"role": "system", "content": "你是一个严谨的中文技术助手。"},
      {"role": "user", "content": "用三句话解释什么是 SSE。"}
    ],
    "reasoning_effort": "low"
  }'
```

响应：

```json
{
  "id": "chatcmpl-3f1c0d9e7a5b4c21",
  "object": "chat.completion",
  "created": 1793514000,
  "model": "gpt-6-luna",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "SSE 是……",
        "refusal": null,
        "reasoning_content": "（模型支持且返回推理时的思考摘要）"
      },
      "logprobs": null,
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 32,
    "completion_tokens": 210,
    "total_tokens": 242,
    "estimated": true,
    "estimation": "tokenizer"
  },
  "system_fingerprint": null
}
```

字段扩展说明：

- `message.reasoning_content`：模型返回的推理摘要（可能不存在）；
- `message.annotations`：联网搜索时为 `[{ "type": "url_citation", "url_citation": { "url", "title" } }]`；
- `message.sources`：来源明细 `[{ "title", "url", "snippet" }]`（OpenAI 客户端可忽略）；
- `message.images`：图片生成时为 `[{ "b64_json", "format", "width?", "height?", "model?" }]`；
- `usage` 是**估算值**：上游不提供 token 计数，网关用 gpt-tokenizer（o200k）估算文本 token，图片/PDF 用保守公式；`estimated:true` / `estimation:"tokenizer"` 显式标注。

### 3.3 流式示例

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-duck-REPLACE_ME" \
  -d '{
    "model": "gpt-6-luna",
    "stream": true,
    "web_search": true,
    "messages": [{"role": "user", "content": "今天有什么科技新闻？"}]
  }'
```

SSE 结构：

```
data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":1793514000,"model":"gpt-6-luna","system_fingerprint":null,"choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}]}

data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":1793514000,"model":"gpt-6-luna","system_fingerprint":null,"choices":[{"index":0,"delta":{"content":"今天"},"logprobs":null,"finish_reason":null}]}

data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":1793514000,"model":"gpt-6-luna","system_fingerprint":null,"choices":[{"index":0,"delta":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://example.com/a","title":"示例来源"}}],"sources":[{"title":"示例来源","url":"https://example.com/a","snippet":"..."}],"images":[{"b64_json":"...","format":"jpeg"}]},"logprobs":null,"finish_reason":null}]}

data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":1793514000,"model":"gpt-6-luna","system_fingerprint":null,"choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}

data: [DONE]
```

- 正文增量在 `choices[0].delta.content`；
- 推理增量在 `choices[0].delta.reasoning_content`；
- 搜索来源会随搜索完成以 `delta.annotations` + `delta.sources` 增量下发（可能多次）；
- 生成图片以 `delta.images` 增量下发；
- 结束标记为 `data: [DONE]`；
- 服务端每 25 秒发送注释行 `: keep-alive` 保活（SDK 会自动忽略）；
- 若开启 `stream_options.include_usage`，在 `finish_reason` 之后还有一条 `choices: []` 且带 `usage` 的 chunk。

### 3.4 响应头

| 响应头 | 说明 |
| --- | --- |
| `X-Duckai-Model` | 实际解析到的模型 id（经过别名与 `duck-` 前缀归一） |
| `X-Duckai-Reasoning-Effort` | 实际生效的推理档位 |
| `X-Duckai-Reasoning-Adjusted` | `true` 表示请求档位被就近映射 |
| `X-Duckai-Reasoning-Note` | 映射说明（URL 编码） |
| `X-Request-Id` | 请求 id |

流式响应会在写出第一行数据前设置上述头；非流式响应在所有头正常设置后再写 body。

### 3.5 队列与限流（RPS）

v2 起所有上游调用（`/v1/chat/completions`、`/v1/responses`、`/v1/images/generations` 与管理后台连接测试）
统一经过 **FIFO 队列**（`config.upstream`）：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `upstream.rps` | 1 | 每秒最多开始的上游请求数 |
| `upstream.maxConcurrent` | 1 | 同时执行的上游请求上限 |
| `upstream.queueLimit` | 50 | 排队上限，超出立即返回 429 |
| `upstream.queueTimeoutMs` | 300000 | 排队等待超时（毫秒） |

- 队列满 → `429 queue_full`；排队超时 → `429 queue_timeout`；两者都可能带 `Retry-After`（秒）；
- 默认 `rps=1`：并发请求串行排队，响应耗时包含排队时间（上游日志有独立 `queueWaitMs` 字段）；
- 配置可在管理后台「设置」页或 `PUT /admin/api/config` 修改，**实时生效、无需重启**；
- 另有第三类 429：**上游匿名额度限流** → `429 rate_limit_exceeded`（冷却约 50–60 秒，透传
  `Retry-After` / `X-Duckai-Retry-At`）。

> 客户端建议：遇到任何 429 都按 `Retry-After` 指数退避，不要并发重试；需要吞吐时调大
> `rps` / `maxConcurrent` 前请先确认上游额度与风控。

---

## 4. Responses API `POST /v1/responses`

### 4.1 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `model` | string | 否 | 同 chat（付费模型受 `allowPaidModels` 限制） |
| `input` | string \| array | **是** | 字符串（等价于一条 user 消息）或 OpenAI input 消息数组 |
| `instructions` | string | 否 | 等价于 system 指令（与网关默认提示词合并） |
| `reasoning.effort` | string | 否 | 同 `reasoning_effort`，缺省 `none` |
| `tools` | array | 否 | 支持 `{"type":"web_search"}` / `{"type":"image_generation"}` |
| `stream` | boolean | 否 | `true` 返回 Responses 事件流 |
| `metadata` | object | 否 | 原样回显 |
| `max_output_tokens` | number | 否 | 原样回显（上游不强制截断） |
| `temperature` / `top_p` | number | 否 | 原样回显（不参与上游采样） |
| `previous_response_id` | string | 否 | 原样回显（网关不保存状态） |
| `store` | boolean | 否 | 当前始终为 `false`（无状态网关） |

### 4.2 非流式示例

```bash
curl http://127.0.0.1:8787/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-duck-REPLACE_ME" \
  -d '{
    "model": "gpt-6-luna",
    "instructions": "你是一个严谨的中文技术助手。",
    "input": "今天有什么科技新闻？",
    "tools": [{"type": "web_search"}]
  }'
```

响应：

```json
{
  "id": "resp_9a7c...",
  "object": "response",
  "created_at": 1793514000,
  "status": "completed",
  "model": "gpt-6-luna",
  "output": [
    {
      "id": "rs_...",
      "type": "reasoning",
      "status": "completed",
      "summary": [{"type": "summary_text", "text": "…"}]
    },
    {
      "id": "msg_...",
      "type": "message",
      "status": "completed",
      "role": "assistant",
      "content": [
        {
          "type": "output_text",
          "text": "今天的科技新闻包括……",
          "annotations": [
            {"type": "url_citation", "url_citation": {"url": "https://example.com", "title": "示例来源"}}
          ],
          "logprobs": []
        }
      ]
    }
  ],
  "output_text": "今天的科技新闻包括……",
  "annotations": [
    {"type": "url_citation", "url_citation": {"url": "https://example.com", "title": "示例来源"}}
  ],
  "reasoning": {"effort": "none", "summary": []},
  "usage": {
    "input_tokens": 18,
    "output_tokens": 160,
    "total_tokens": 178,
    "estimated": true,
    "estimation": "tokenizer"
  },
  "metadata": {},
  "store": false,
  "parallel_tool_calls": false,
  "tool_choice": "auto",
  "tools": [{"type": "web_search"}]
}
```

图片生成时 `output` 中会追加：

```json
{
  "id": "ig_...",
  "type": "image_generation_call",
  "status": "completed",
  "result": "<base64>",
  "output_format": "jpeg"
}
```

### 4.3 流式事件

`stream:true` 时响应为 `text/event-stream`，请个事件形如：

```
event: response.output_text.delta
data: {"type":"response.output_text.delta","sequence_number":6,"delta":"今天","response_id":"resp_...","item_id":"msg_...","output_index":1,"content_index":0,"logprobs":[]}
```

事件顺序（`sequence_number` 从 0 递增）：

| 事件 | 时机 | 关键字段 |
| --- | --- | --- |
| `response.created` | 开始 | `response`（status=`in_progress` 快照） |
| `response.in_progress` | 开始 | `response` |
| `response.output_item.added` | 新增输出项 | `output_index`、`item` |
| `response.reasoning_summary_part.added` | 有推理时 | `item_id`、`summary_index`、`part` |
| `response.reasoning_summary_text.delta` | 推理增量 | `delta` |
| `response.reasoning_summary_text.done` | 推理结束 | `text` |
| `response.reasoning_summary_part.done` | 推理结束 | `part` |
| `response.content_part.added` | 文本项开始 | `content_index`、`part` |
| `response.output_text.delta` | 正文增量 | `delta`、`content_index` |
| `response.output_text.annotation.added` | 搜索来源 | `annotation_index`、`annotation` |
| `response.output_text.done` | 正文结束 | `text` |
| `response.content_part.done` | 文本 part 结束 | `part` |
| `response.image_generation_call.in_progress` | 图片开始 | `item_id`、`output_index` |
| `response.image_generation_call.completed` | 图片完成 | `result`（base64） |
| `response.output_item.done` | 单个输出项结束 | `output_index`、`item` |
| `response.completed` | 全部完成 | `response`（status=`completed`，含 `usage`） |
| `response.failed` | 失败 | `response.error` |
| `error` | 失败 | `code`、`message`、`param` |

> 注意：`output_text.delta` 的文本在 `delta` 字段；搜索来源通过
> `response.output_text.annotation.added` 下发，最终也会聚合到 `response.completed.response.output_text`。

---

## 5. 图片生成与编辑（OpenAI Images 兼容）

上游 duck.ai 通过同一个 `/chat` 端点 + `GenerateImage` 工具产出图片，网关封装为 OpenAI Images API。
两个端点共用同一条流水线（`src/openai/images-api.js`）：

| 端点 | 用途 | 请求体 |
| --- | --- | --- |
| `POST /v1/images/generations` | 纯文生图 | JSON |
| `POST /v1/images/edits` | 带参考图的编辑 / 变体 | `multipart/form-data` 或 JSON |
| `GET /v1/images/content/:id?token=...` | 取回 `response_format:"url"` 的图片字节 | 签名 URL，无需 Bearer |

> **必须了解的上游限制**：duck.ai 没有像素级 `size` / `quality` 旋钮，也没有「按图片的会话句柄」。
> `size` 与 `quality` 一律翻译成提示词指令（构图比例、渲染精度）；所谓「复用会话」是复用网关
> 在 `image_sessions` 表里保存的**消息前缀**，不是上游会话 id。响应中的 `size_requested` /
> `aspect_ratio` / `quality` 是回显，不是保证值。

### 5.1 公共请求参数（两个端点相同）

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | **是** | 图片描述，≤ 32000 字符 |
| `model` | string | 否 | 必须支持 `image_generation`（如 `gpt-6-luna`），缺省用默认模型；付费模型需 `allowPaidModels=true` |
| `n` | number | 否 | 1–4，默认 1（多张会串行调用上游） |
| `size` | string | 否 | **严格枚举**：`1024x1024` / `1536x1024` / `1024x1536` / `auto`；其它值 → `400 invalid_size`。映射到画幅 `1:1` / `3:2` / `2:3` / `auto` |
| `quality` | string | 否 | `auto` / `low` / `medium` / `high` / `standard` / `hd`；只影响提示词里的精度措辞 |
| `response_format` | string | 否 | `b64_json`（默认）或 `url`（网关签名 URL，TTL 1 小时） |
| `output_format` | string | 否 | `png` / `jpeg` / `webp`；`png` 会真实转码，`webp` 无编码器 → 保留上游原格式并回 `output_format_applied` |
| `output_compression` | number | 否 | 0–100；上游无此旋钮，仅接受并回显 |
| `background` | string | 否 | `auto` / `opaque` 接受；`transparent` → `400 unsupported_parameter`（上游只能出不透明图） |
| `moderation` | string | 否 | `auto` / `low`；接受并回显，不改变上游行为 |
| `stream` | boolean | 否 | `true` 时返回 SSE（见 5.4） |
| `user` | string | 否 | 透传到日志，用于追踪 |

### 5.2 文生图

```bash
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-duck-REPLACE_ME" \
  -d '{
    "model": "gpt-6-luna",
    "prompt": "一只戴墨镜的橘猫，扁平插画风，纯色背景",
    "size": "1536x1024",
    "quality": "high",
    "n": 1
  }'
```

```json
{
  "created": 1793514000,
  "data": [
    {
      "b64_json": "/9j/4AAQSkZJRgABAQ...",
      "revised_prompt": "一只戴墨镜的橘猫，扁平插画风，纯色背景",
      "format": "jpeg",
      "mime_type": "image/jpeg",
      "id": "img_9f3c1a2b7d4e"
    }
  ],
  "model": "gpt-6-luna",
  "model_display_name": "GPT Image 2",
  "response_id": "img_4d2a...",
  "size_requested": "1536x1024",
  "aspect_ratio": "3:2",
  "quality": "high"
```

`response_format:"url"` 时 `data[]` 为 `{ "url": "/v1/images/content/<id>?token=<expires>.<sig>", "expires_at": "..." }`。
该 URL 用 HMAC 签名（密钥持久化在 SQLite `meta.images.urlSigningKey`），**不需要 Bearer**，过期或篡改 → `403 invalid_image_token`。

### 5.3 图片编辑

两种请求形态，语义相同。

**形态 A：multipart/form-data（与 OpenAI 官方 SDK 一致）**

```bash
curl http://127.0.0.1:8787/v1/images/edits \
  -H "Authorization: Bearer sk-duck-REPLACE_ME" \
  -F model=gpt-6-luna \
  -F prompt="把背景换成黄昏海面，保留主体" \
  -F image=@./cat.png \
  -F size=1024x1024
```

| 表单字段 | 说明 |
| --- | --- |
| `image` / `image[]` | 参考图文件，支持重复字段（最多 4 张）；也接受 `image_url` / `input_image` |
| `mask` | 接受但**不做像素级蒙版**；响应带 `mask_applied: false` + `mask_note` |
| 其它 | 与 5.1 公共参数同名 |

multipart 体积上限 **64 MiB**（仅 `/v1/images/edits`；其它端点仍是 4 MiB）。JSON 形态的请求体上限仍是 **4 MiB**，
也就是 base64 后约 3 MiB 原图；更大的图请用 multipart。

**形态 B：application/json**

```json
{
  "prompt": "把背景换成黄昏海面，保留主体",
  "image": "data:image/png;base64,iVBORw0KGgo...",
  "gallery_image_id": "img_9f3c1a2b7d4e"
}
```

- `image` 接受 data URL 或裸 base64（也接受 `images[]` / `image_url` / `input_image`）；
- `gallery_image_id` 直接引用画廊已有作品，此时可**省略** `image`。

**参考图 → 会话复用规则**

编辑前网关先查图片缓存，命中则复用该链的消息前缀，未命中才开新会话：

| `match` | 判定 | 行为 |
| --- | --- | --- |
| `gallery_image_id` | 显式指定的画廊 id | 直接用该记录 |
| `exact` | 参考图字节的 SHA-256 命中画廊 | 复用该链的消息前缀 |
| `perceptual` | 同模型画廊内 dHash 汉明距离 ≤ 4/64 **且** 颜色签名平均误差 ≤ 12 | 视为同一张图，复用链 |
| `miss` | 都没命中 | 新会话，参考图按 user 上传图发送 |

响应中的 `edit_session` 说明实际判定：

```json
"edit_session": {
  "match": "exact",
  "reused": true,
  "root_image_id": "img_9f3c1a2b7d4e"
}
```

`perceptual` 命中时会额外带 `distance`（汉明距离，0–64）。`reused:false` 表示命中画廊但尚无编辑历史，
此时用「原始提示词 + assistant 生成图」补前缀。

**其它约束**

- 编辑链固定同一身份：`generated-image` 三件套回放跨身份会被上游 400/503，网关按链绑定 identity；
- 会话链**不设消息条数上限**，永远复用完整前缀；上下文真超限交给上游报 `conversation_limit`，网关转成结构化错误；
- 参考图统一转 PNG 并缩到 512px（上游只接受 PNG/WebP，JPEG 会 400 sc22），因此像素级保真有限；
- 最多 4 张参考图，超出 → `400 too_many_images`。

### 5.4 流式（`stream: true`）

SSE 事件序列：

```
event: image_generation.partial_image
data: {"type":"image_generation.partial_image","b64_json":"...","partial_image_index":0,"format":"jpeg"}

event: image_generation.completed
data: {"type":"image_generation.completed","created":1793514000,"data":[...],"model":"gpt-6-luna","response_id":"img_..."}
```

`/v1/images/edits` 的事件名为 `image_edit.partial_image` / `image_edit.completed`。失败时发 `event: error`。
partial 帧的可用性取决于上游是否下发中间预览；没有时只会有 completed 帧。

参数类错误（`invalid_size`、`prompt_required`、`image_required`、`image_not_found` 等）在提交 SSE 之前就返回
普通 HTTP 4xx JSON；只有上游生成阶段的失败才发 `event: error`（此时 HTTP 已是 200）。

### 5.5 错误码

| 场景 | 错误 |
| --- | --- |
| 缺少 prompt / 为空 | `400 prompt_required` |
| prompt 超长 | `400 prompt_too_long` |
| `size` 不在枚举内 | `400 invalid_size` |
| `quality` / `response_format` / `output_format` / `background` / `moderation` 非法 | `400 invalid_*` |
| `background:"transparent"` | `400 unsupported_parameter` |
| edits 缺 `image` 且无 `gallery_image_id` | `400 image_required` |
| `gallery_image_id` 不存在 | `404 image_not_found` |
| 参考图不是 data URL / base64 | `400 invalid_image` |
| 参考图超过 4 张 | `400 too_many_images` |
| 模型不支持图片生成 | `400 model_not_supported` |
| `tools.imageGeneration=false` | `400 tool_disabled` |
| 上游未返回图片 | `400 no_image_returned` |
| 签名 URL 过期 / 被篡改 | `403 invalid_image_token` |

---

## 6. 健康检查 `GET /healthz`

```bash
curl http://127.0.0.1:8787/healthz
```

```json
{
  "ok": true,
  "service": "duckai-cpa",
  "version": "0.1.0",
  "uptimeSec": 3210,
  "upstream": {
    "ok": true,
    "version": "serp_20261030_223718_ET-61e4601",
    "challengeOk": true,
    "latencyMs": 120,
    "rateLimited": false
  }
}
```

- `upstream.challengeOk`：`x-vqd-hash-1` 挑战是否已就绪；
- `upstream.rateLimited`：上游是否处于 429 限流窗口（可能省略）；
- 服务本身可响应即 `ok:true`；上游异常时 `upstream.ok:false`，但 HTTP 仍为 200。

---

## 7. `reasoning_effort` 映射

网关接受 5 档标准值，但请个模型在上游只支持部分档位。网关策略：

1. 不在枚举内的值 → `400 invalid_reasoning_effort`；
2. 模型不支持推理 → 强制 `none`；
3. 支持但请求档位不在列表 → **就近映射**（距离相同时取更高档），并通过响应头
   `X-Duckai-Reasoning-Adjusted: true` + `X-Duckai-Reasoning-Note` 告知。

示例（`gpt-6-luna` 支持 none/low）：

| 请求 | 实际生效 |
| --- | --- |
| `none` | `none` |
| `minimal` | `low`（调整） |
| `low` | `low` |
| `medium` | `low`（调整） |
| `high` | `low`（调整） |

`gpt-5.4-mini`（none/low/medium）：`minimal→low`、`high→medium`，其余原样。

> 推理摘要只在模型/会话返回时下发（`reasoning_content` / `reasoning.summary`），匿名会话下可能为空。

---

## 8. 工具映射（联网搜索 / 图片生成）

| 能力 | `/v1/chat/completions` | `/v1/responses` | 结果位置 |
| --- | --- | --- | --- |
| 联网搜索 | `tools:[{"type":"web_search"}]` 或 `web_search:true` | `tools:[{"type":"web_search"}]` | chat：`message.annotations` + `message.sources`；responses：`output_text.annotations` |
| 图片生成 | `tools:[{"type":"image_generation"}]` 或 `image_generation:true` | `tools:[{"type":"image_generation"}]` | chat：`message.images`；responses：`image_generation_call.result` |

约束：

- 只有 `web_search` 与 `image_generation` 两种工具；其它类型（含 function calling）→ `400 unsupported_tool`；
- 模型不支持对应工具 → `400 tool_not_supported`；
- 管理后台 `tools.webSearch=false` / `tools.imageGeneration=false` 时 → `400 tool_disabled`；
- 搜索结果统一为 `url_citation` 注解（`{type, url_citation:{url,title}}`），最多保留 20 条，按 URL 去重；
- 图片以 base64 返回，`format` 通常为 `jpeg`/`png`。

---

## 9. 错误码

所有错误 body 结构：`{"error":{"message","type","code","param"}}`。

| HTTP | type | code（常见） | 含义与处理 |
| --- | --- | --- | --- |
| 400 | `invalid_request_error` | `model_not_found` | 模型不存在；先请求 `/v1/models` |
| 400 | `invalid_request_error` | `invalid_reasoning_effort` | 档位不在 5 个枚举内 |
| 400 | `invalid_request_error` | `messages_required` | `messages` 为空或缺少 user 文本 |
| 400 | `invalid_request_error` | `tool_disabled` | 配置里禁用了该工具 |
| 400 | `invalid_request_error` | `tool_not_supported` | 该模型不支持该工具 |
| 400 | `invalid_request_error` | `unsupported_tool` | 只支持 web_search / image_generation |
| 400 | `invalid_request_error` | `prompt_required` / `invalid_n` / `invalid_size` / `invalid_response_format` | 图片接口参数校验 |
| 400 | `invalid_request_error` | `invalid_json` | 请求体不是合法 JSON |
| 401 | `authentication_error` | `invalid_api_key` | **v2 强制**：缺少/错误/已吊销的 API Key |
| 403 | `model_unavailable` | `model_requires_subscription` | 付费模型（Plus/Pro）在 `allowPaidModels=false` 时被网关拦截 |
| 403 | `permission_error` | `upstream_subscription_required` | `allowPaidModels=true` 但上游账号无订阅（`ERR_ACCOUNT_LIMIT`） |
| 403 | `content_filter` | `content_filter` | 上游拒绝/审核拦截（`ERR_REFUSAL` / moderation） |
| 403 | `permission_error` | `forbidden` | 其他上游拒绝 |
| 404 | `invalid_request_error` | `not_found` | 路由或资源不存在 |
| 405 | `invalid_request_error` | `method_not_allowed` | 方法不允许（响应头含 `Allow`） |
| 413 | `invalid_request_error` | `payload_too_large` | 请求体超过 8 MB |
| 429 | `rate_limit_exceeded` | `rate_limit_exceeded` | **上游匿名额度限流**；带 `Retry-After` / `X-Duckai-Retry-At`，冷却约 50–60s |
| 429 | `rate_limit_exceeded` | `queue_full` | 网关排队已满（`upstream.queueLimit`），稍后重试或调大队列 |
| 429 | `rate_limit_exceeded` | `queue_timeout` | 网关排队等待超时（`upstream.queueTimeoutMs`） |
| 429 | `rate_limit_exceeded` | `upstream_anomaly_check` | 上游风控/异常校验（可能以 403 返回） |
| 499 | `aborted` | `client_closed_request` | 客户端提前断开（服务端日志会记录） |
| 500 | `server_error` | `internal_error` | 网关内部错误 |
| 502 | `upstream_error` | `upstream_protocol_mismatch` | 上游响应严格校验失败（非 SSE、缺挑战头、未知事件、缺 `[DONE]` 等），网关立即中断 |
| 502 | `upstream_error` | `upstream_no_image` | 图片生成结束但未拿到 `b64Image` |
| 502 | `upstream_error` | 其他上游 code（如 `ERR_CHALLENGE`） | 上游失败/挑战未通过；`X-Duckai-Retriable: true` 表示可重试 |
| 504 | `upstream_timeout` | `ERR_TIMEOUT` 等 | 上游超时（`duck.timeoutMs`，默认 120s） |

> **严格中断**：`DuckClient` 默认 `strictProtocol: true`。若上游在**首事件前**失败（429/502/403 等），
> 返回普通 JSON 错误；若**流式已开始**后失败，SSE 先发 `error` 事件（含 `message`/`code`/`status`）再结束，
> **不会伪造完成事件**。错误详情（事件片段/事件名/序号）写入上游日志 `errorDetail`（不含敏感内容）。

---

## 10. OpenAI SDK 接入

只要把 `base_url` 指向 `http://<host>:<port>/v1` 即可，其余用法与 OpenAI 一致。
**v2 强制 API Key**：`api_key` 必须填管理后台「API Key」页创建的 Key（或首次启动自动创建的 `default` key），
否则所有请求都会返回 `401 invalid_api_key`。

### 10.1 Python

```bash
pip install openai
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="sk-duck-REPLACE_ME")

# 非流式
resp = client.chat.completions.create(
    model="gpt-6-luna",
    messages=[{"role": "user", "content": "用三句话解释什么是 SSE"}],
    extra_body={"reasoning_effort": "low"},
)
print(resp.choices[0].message.content)
print(getattr(resp.choices[0].message, "annotations", []))

# 流式 + 联网搜索
stream = client.chat.completions.create(
    model="gpt-6-luna",
    messages=[{"role": "user", "content": "今天有什么科技新闻？"}],
    stream=True,
    extra_body={"web_search": True},
)
for chunk in stream:
    delta = chunk.choices[0].delta.content if chunk.choices else None
    if delta:
        print(delta, end="", flush=True)

# 图片生成
image = client.images.generate(
    model="gpt-6-luna",
    prompt="一只戴墨镜的橘猫，扁平插画风",
    response_format="b64_json",
)
print(image.data[0].b64_json[:40], "...")
```

### 10.2 Node.js

```bash
npm i openai
```

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8787/v1",
  apiKey: "sk-duck-REPLACE_ME"
});

const completion = await client.chat.completions.create({
  model: "gpt-6-luna",
  messages: [{ role: "user", content: "用三句话解释什么是 SSE" }],
  reasoning_effort: "low"
});
console.log(completion.choices[0].message.content);

const stream = await client.chat.completions.create({
  model: "gpt-6-luna",
  messages: [{ role: "user", content: "今天有什么科技新闻？" }],
  stream: true,
  web_search: true
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || "");
}
```

### 10.3 Responses API

```python
resp = client.responses.create(
    model="gpt-6-luna",
    instructions="你是一个严谨的中文技术助手。",
    input="今天有什么科技新闻？",
    tools=[{"type": "web_search"}],
)
print(resp.output_text)
```

> OpenAI SDK 的 `responses.stream()` 可直接消费本网关的事件流；如自行解析，
> 请按 `event:` 行区分事件类型，并忽略 `: keep-alive` 注释行。

---

## 11. 管理接口

v2 管理后台是 **React + shadcn 控制台**（源码 `webapp/`，`npm run build:web` 构建到 `web/`），
页面地址：`http://127.0.0.1:8787/admin`（首次启动的 adminToken 见启动日志、`data/config.json` 与
`/admin?token=<adminToken>` 快捷登录）。

管理 API（`/admin/api/*`）需要 **admin token**，与 `/v1/*` 的 API Key 是两套凭据：

- `Authorization: Bearer <adminToken>`，或 GET 时 `?token=<adminToken>`；
- 普通 API Key 不能访问管理接口（401）；
- 完整契约见 [`ADMIN_API_V2.md`](./ADMIN_API_V2.md)，要点：
  - `GET /admin/api/overview`：`stats.upstream` / `stats.admin` 拆分、`recentUpstream` / `recentAdmin`、
    `upstream.queue`（inFlight/waiting/rps/avgWaitMs 等）、模型免费/付费元数据；
  - `GET/PUT /admin/api/config`：`upstream`（RPS 队列）、`duck.allowPaidModels`、`prompts.mode`、工具、日志级别；
  - `GET/DELETE /admin/api/logs?kind=upstream|admin`：上游与后台日志分开分页/清空；
  - **会话式连接测试**（替代 v1 单次 `POST /admin/api/test`）：
    `GET/POST /admin/api/test/sessions`、`GET/PATCH/DELETE /admin/api/test/sessions/:id`、
    `POST /admin/api/test/sessions/:id/messages`（SSE：`session` / `delta` / `reasoning` / `search` /
    `image` / `done` / `error`，服务端按历史拼接多轮上下文并持久化）；
  - **重新生成 / 重试**：`POST /admin/api/test/sessions/:id/messages/:messageId/retry`（SSE 与 messages 相同，
    `session` 事件带 `retryOf`、`done.message` 带 `retriedFrom`；服务端截断该轮 user 提示之后的消息并原地重新生成，
    error 消息（如 429）同样可重试；错误码：`session_not_found` / `message_not_found` / `message_not_assistant` /
    `invalid_history` / `session_busy`）；
  - assistant 消息可能带 `reasoningEncrypted: true`（匿名档只有加密推理摘要，`reasoning` 为空，前端显示「推理已加密」提示）；
  - **身份 / Sync / 订阅（v2.2）**：
    `GET /admin/api/identity`（journeyId/deviceId/durable-stream 指纹/stable）、
    `POST /admin/api/identity/rotate`、`GET /admin/api/identity/export`（下载完整备份）、
    `POST /admin/api/identity/import`、`POST /admin/api/identity/reveal`
    （需 `{field:"token"|"mainKey", confirm:true}`，返回该字段明文一次；缺 confirm → 400 `confirmation_required`，
    field 非法 → 400 `invalid_field`）；
    `GET /admin/api/sync`、`POST /admin/api/sync/enable|disable|pairing-code|pair`、
    `GET/POST /admin/api/sync/recovery-code`（`transport:"blocked"` 时跨设备传输返回
    `503 sync_transport_unavailable`，本地密钥/配对码/恢复码能力仍可用）；
    `GET /admin/api/subscription`、`POST /admin/api/subscription/activate|verify`、`DELETE /admin/api/subscription`
    （token 只写 `data/identity.json`，接口不返回明文；付费模型仍受 `duck.allowPaidModels` 控制；
    `verified` 语义为 `verifyScope:"reachability"`：仅表示 token 本地解析通过 + 上游可达，
    不代表 Duck.ai 确认订阅有效，真实档位以实际请求上游为准）；
  - **出站代理（v2.3）**：`GET /admin/api/proxy`（配置 + status，不返回密码，`hasAuth` 表示已保存）、
    `PUT /admin/api/proxy`（部分配置，深合并，`password` 省略=不修改/空串=清除，非法字段 `400 invalid_proxy`）、
    `POST /admin/api/proxy/test`（临时 dispatcher 测试，200 返回 `{ok,mode,status,latencyMs,exitIp,error,code}`，
    失败也用 200 便于前端展示）、`GET /healthz` 增加 `proxy` 摘要；代理仅作用于服务端出站请求；
  - **身份池 / 会话绑定（v2.4）**：`GET /admin/api/identities`（`pool` 概览 + 脱敏身份列表，含每身份
    `queue:{waiting,inFlight,rps}`）、`POST /admin/api/identities`（新建 / `{import}` 导入）、
    `POST /admin/api/identities/generate`（批量 1–20）、`GET|PATCH|DELETE /admin/api/identities/:id`
    （删除被默认身份/会话绑定时 409 `identity_in_use`，`?force=true` 强制并清理绑定）、
    `POST /admin/api/identities/:id/activate|rotate`、`GET .../export`（含私钥/token 的完整文件）、
    `POST|DELETE .../:id/subscription`（订阅绑定/解除）；
    `GET/POST /admin/api/identities/bindings`、`DELETE /admin/api/identities/bindings/:sessionKey`
    （sessionKey → identity 持久化映射，手工覆盖自动路由）；
    `GET /admin/api/identities/routing`、`PATCH /admin/api/identities/router`（`hash` / `least-loaded`，
    salt 轮换只影响新绑定）。测试会话的列表/详情新增 `identityId` / `identityLabel`。
  - **会话 → 身份路由（v2.4，`/v1/*`）**：调用方传 `X-Session-Id: <稳定会话标识>`（或 body
    `session_id` / `conversation_id`，含 `metadata.*` 嵌套）即可把同一会话固定到身份池中的同一匿名身份；
    不传则单轮 least-loaded 路由且不写绑定。命中时响应头返回 `X-Duckai-Identity-Id` /
    `X-Duckai-Identity-Label`，有排队等待时附 `X-Duckai-Queue-Wait: <ms>`；`/v1/*` 本身仍无状态、
    不保存对话历史（多轮请回传完整 `messages` / `input`）。
  - **会话级并发（v2.5）**：同一会话流式中再次发送消息/重试返回
    `409 session_busy`（`error.code:"session_busy"`，响应头 `Retry-After: 1`、
    `X-Duckai-Retriable: true`）；不同会话可并行，前端按会话独立维护流式状态与 AbortController。
    命中身份时响应头 `X-Duckai-Identity-Id` / `X-Duckai-Identity-Label`，排队等待时
    `X-Duckai-Queue-Wait`（JSON 与 SSE 均有）；SSE `done` 事件顶层带 `identityId/identityLabel/queueWaitMs`；
  - **扫码配对（v2.5，PairingHost 真实频道）**：先 `POST /admin/api/sync/pairing` 向
    `sync.duckduckgo.com` 注册真实 Sync 频道，**成功返回 `url` 后**再由前端本地渲染二维码
    （旧版本地生成 code2 的二维码无法完成握手）。成功返回
    `{ok, channelId, pairingCode, url, qrUrl, expiresAt, state:"waiting", accountAvailable, pairing:{...}}`；
    错误：409 `pairing_in_progress`、400 `sync_not_enabled`、503 `sync_transport_unavailable`、
    502 `pairing_start_failed`。`GET /admin/api/sync/pairing` → `{pairing: status|null}`，
    状态 `waiting|hello|exchange|completed|failed|timeout`，另有
    `endReason/peerChannelId/peerName/peerKind/expiresInMs/messages[]`（message 仅 `dir/type/at/seq?/httpStatus?`，已脱敏）；
    `completedAs` 为 `joiner` 时表示手机下发了官方恢复码、由网关自动落盘（`GET official-recovery-code`
    随即返回 `configured:true` 与 preview），`host` 表示网关向手机提供了恢复码；
    `DELETE /admin/api/sync/pairing`（关闭弹窗/切换页面必须调用）。官方恢复码（可选）：
    `GET/PUT/DELETE /admin/api/sync/official-recovery-code`（GET 仅返回
    `configured/hasCode/updatedAt/preview/length`，不回显明文；PUT body `{code}`，DELETE 清除）。
    扫码后会自动接收手机的官方恢复码；仅在手机端失败时再手动粘贴重试（UI 已按此文案与状态展示）；
  - **身份设备与轮换（v2.8）**：`GET /admin/api/sync` 新增
    `server:{registered,deviceName,userId}`；`GET /admin/api/sync/server-devices` →
    `{devices:[{id,name,type,credential_id,jwt_iat,thisDevice}],total,server}`；
    `POST /admin/api/sync/register-device` 注册本机（未配置官方恢复码 → 400 `recovery_code_required`，
    代理不可用 → 503 `sync_transport_unavailable`）；`DELETE /admin/api/sync/server-devices/:id`
    （当前设备 → 409 `cannot_remove_current_device`）；`PUT /admin/api/config` 支持
    `identity.deviceName`（默认 `DuckCPA@<4hex>`，传 `null` 恢复默认，用于手机 My Devices 识别）；
    `POST /admin/api/identity/rotate`（及身份池 `.../:id/rotate`）返回
    `{identityLost:true, note}`，前端为两步确认（第二步「确认轮换（不可恢复）」危险按钮）并展示丢失提示。
    设备注册/设备列表遇 DuckDuckGo Sync 登录限流时返回 **429 `sync_rate_limited`**（`retryAfterMs` / `hint`），
    前端显示「DuckDuckGo Sync 限流中，请 X 秒后重试」并保持按钮可重试；400/401/503 保持各自提示；
  - **身份设备名 / 设备槽（v2.9）**：身份池 `items[]` 新增 **`deviceName`**（默认身份 `DuckAI@main`，
    其它 `DuckCPA@<4hex>`；身份表格以设备名为主标识，label 仅作副标题）；默认身份删除返回
    **409 `default_identity_protected`**；`GET /admin/api/sync/device-slots` →
    `{identityIds:[...], slots:[{identityId}], saved, savedAt}`；`PUT /admin/api/sync/device-slots`
    body `{identityIds:[string]}` 保存后生效（前端两栏拖拽：左身份池设备 / 右 DuckDuckGo 设备槽，
    默认身份初始在右侧、可拖出且账号保留；保存后重新拉取 device-slots + `/sync` + server-devices；
    429 同上显示限流秒数）；
  - **设备列表独立卡片 / 设备槽删除保护（v2.10）**：`GET /admin/api/sync/device-slots` 增加
    `orphans`（身份已删除/禁用的设备槽，数组）与 `orphansCount`；`PUT /admin/api/sync/device-slots?reconcile=true`
    清理失效设备（同样受 429 限流）；删除身份时若仍在设备槽返回 **409 `identity_in_device_slots`**
    （前端弹窗提供「先去设备列表移除」/「移除设备并删除（force）」），`DELETE /identities/:id?force=true`
    会同时移除设备槽并删除身份（可能注销设备）；默认身份仍只返回 409 `default_identity_protected` 且无 force。
    身份页设备槽 UI 已从 Sync & Backup 卡拆为独立「DuckDuckGo 设备列表」卡片（`#ddg-device-list-card`）；
  - **模型上下文 / 会话压缩 / 官方恢复码明文（v2.11）**：
    `GET /v1/models`（及 `overview.models`）新增 `contextWindowChars` / `maxInputChars` / `maxOutputTokens` /
    `capabilities[]`（前端显示「上下文约 N 字符（估算 tokens）」+ 联网/图片/推理/免费|付费标签）；
    会话列表/详情新增 `summary:{text, coveredPairCount, coveredMessageCount, updatedAt}`；
    `POST /admin/api/test/sessions/:id/compact` → `{ok, session, summary, compacted, coveredMessageCount}`；
    流式 `done` 事件可带 `compacted:true` + `summary` + `coveredMessageCount`（自动压缩提示条）；
    429/413 保留可重试提示。`GET /admin/api/sync/official-recovery-code` 现返回完整 `code`（等同账号密钥），
    新增 `GET /admin/api/sync/official-recovery-code/download`（txt 附件）；前端在配置后直接展示完整 code，
    并提供复制/下载/「查看恢复码二维码」Modal（本地 qrcode，内容为完整 code）；
  - **摘要折叠块 / 编辑清除 / 模型压缩支持（v2.12）**：模型新增
    `compactionSupported`（`gpt-6-luna` 等为 false）、`activationTargetPairCount`（约 N 轮后自动压缩）、
    `inputCharLimit`；前端显示「支持自动压缩 · 约 N 轮后」/「不支持自动压缩」，不再用固定「16k 就压缩」文案。
    `summary` 增加 `savedChars`（节省字符）；
    `PATCH /admin/api/test/sessions/:id/summary` body `{text}`（或 `{summary}`）更新摘要 → `{ok, session, summary}`；
    `DELETE /admin/api/test/sessions/:id/summary` 清除压缩恢复完整消息 → `{ok, session, summary:null}`。
    会话页渲染可折叠摘要卡片「上下文摘要 · 覆盖 N 条消息 / 节省 X 字符」（默认折叠，展开可复制/编辑/清除压缩），
    头部徽章点击联动展开并滚动高亮。
    **v2.71（BREAKING）**：连接测试 `#/chat` 的摘要卡固定渲染在**历史消息末尾**、流式草稿之前，
    `anchorIndex` 仅作为覆盖范围元数据保留，不再用于定位；会话历史 `#/history` 仍按原始消息展示。
    会话列表的长 `session id` 改为完整展示、可换行（`break-all`），不再撑破侧栏。

---

## 常见问题 FAQ

### 429 / 限流与排队

v2 有三类 429，处理方式不同：

1. **上游匿名额度限流** `rate_limit_exceeded`：duck.ai 匿名会话连续请求触发（实测冷却约 **50–60 秒**），
   响应带 `Retry-After` / `X-Duckai-Retry-At`；管理后台连接测试会中文提示「匿名额度受限，请稍后重试」；
2. **网关排队已满** `queue_full`：并发请求超过 `upstream.queueLimit`（默认 50），稍后重试或调大队列；
3. **网关排队超时** `queue_timeout`：等待超过 `upstream.queueTimeoutMs`（默认 300000ms）。

默认 `upstream.rps=1`、`maxConcurrent=1`，所有上游调用串行排队；客户端建议：

- 遇 429 按 `Retry-After` 指数退避（上游限流至少等 60 秒），**不要并发重试**；
- 需要吞吐时在「设置」页调大 `rps` / `maxConcurrent` / `queueLimit` 并观察是否触发上游风控；
- 服务端另有拟人化限流（随机延迟、指数退避），不要绕过。

### system-prompt 为什么默认走 inline 模式？

实测匿名 duck.ai 会话**不接受 `system` 角色**（直接前置 system 消息会被上游以 400 拒绝），
因此网关默认 `prompts.mode="inline"`，把系统提示词合并进用户消息：

- `inline`（默认，推荐）：以 `[系统指令] …\n\n[用户] …` 前缀合并进**首条 user 消息**；
- `system`：作为独立 `system` 消息前置，仅在确认上游行为变化时使用（当前不推荐）。

系统提示词来源（按顺序拼接）：`prompts.defaultSystemPrompt` → `prompts.defaults[<model>]` →
请求里的 `system` / `developer` / `instructions`。管理后台「配置」页可改。

### 为什么 usage 是估算的？

上游网页协议不返回 token 计数。网关按 **字符数 / 4** 估算，并在 `usage` 中标注
`estimated: true`、`estimation: "tokenizer"`（旧实现为 `"chars/4"`）。不要把该值用于精确计费。

### 流式输出里没有推理内容？

匿名会话下多数模型不返回推理摘要；`reasoning_effort` 只影响上游请求参数，
不保证一定返回 `reasoning_content`。若为 `none` 则一定没有推理内容。

### 图片返回的是 base64 还是 URL？

`/v1/images/generations` 与 `/v1/images/edits` 默认返回 `b64_json`；`response_format:"url"` 返回
**网关签名 URL**（`/v1/images/content/<id>?token=...`，TTL 1 小时，免 Bearer，可被浏览器/CDN 直接取用）。
旧版本返回的 `data:` URL 已不再生成。
需要持久化请客户端自行解码保存（注意 `jpeg` 格式需补 `.jpg` 后缀）。

### 支持 function calling / 自定义工具吗？

支持 **client 模式**（v2.44）：客户端（客户端）传 OpenAI `tools[].function`，网关解析模型输出并返回
`tool_calls`（chat）或 `function_call`（responses），工具由客户端本地执行；下一轮用 `role:"tool"` /
`function_call_output` 回传结果。**网关不执行工具、不接入外部工具**。Completions 与 Responses 两种 tools 形状自动归一化。
仍保留内置 `web_search` / `image_generation` / `location`。

### 模型别名与 `duck-` 前缀

`gpt-6-luna`、`duck-gpt-6-luna`、`gpt-6`、`gpt6`、`duck` 都指向同一模型；
自定义别名在配置 `models.aliases` 中维护，管理后台保存后即时生效。

### 免费 / 付费模型怎么用？

- `/v1/models` 中 `paid:false` 为免费模型（匿名可用）；`paid:true` 为 Plus/Pro 付费模型；
- 默认 `duck.allowPaidModels=false`：付费模型 `available:false`，请求返回 `403 model_requires_subscription`；
- 在管理后台「设置」页开启 `allowPaidModels` 后网关放行，但仍要求 duck.ai 账号本身有对应订阅
  （否则上游返回 `ERR_ACCOUNT_LIMIT`，映射为 `403 upstream_subscription_required`）；
- 管理后台的模型选择器会把付费模型置灰并显示「付费 · 需订阅」。

### 队列满了 / 并发被串行怎么办？

按设计，所有上游请求共用 FIFO 队列（默认 `rps=1`、`maxConcurrent=1`）。并发请求会排队，
响应里耗时包含排队时间，服务端上游日志有独立 `queueWaitMs`。可在「设置」页调整
`rps` / `maxConcurrent` / `queueLimit` / `queueTimeoutMs`，保存后实时生效。

### 上游挑战失败 / 502 `ERR_CHALLENGE`

网关会自动重新获取 `x-vqd-hash-1` 挑战并退避重试 2–3 次；仍失败时返回 502。
排查顺序：`GET /healthz` 看 `upstream.challengeOk` → 检查网络是否只能访问 `https://duck.ai` →
查看服务端日志（挑战求解超时、版本号变化等）→ 必要时重启服务重新预热挑战。

### 反向代理 / Nginx 下流式被缓冲

网关已设置 `X-Accel-Buffering: no` 且每 25 秒发送 `: keep-alive`。若仍被缓冲，
在 Nginx 对应 location 加：

```nginx
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 3600s;
chunked_transfer_encoding on;
```

### 多轮对话怎么传？

把历史消息按 `user` / `assistant` 顺序原样传入 `messages`（或 Responses 的 `input` 数组）即可，
网关每次都会把完整历史转发给上游。`/v1/chat/completions` 默认**无状态**（客户端回放完整历史）；
Responses API 支持官方 `previous_response_id` 链式（网关保存 response 的 canonical conversation + 精确上游前缀，
下一轮只发新 `input`）。Chat Completions 如需服务端会话，需显式开启：请求头 `X-Session-Id` +
`X-Conversation-Mode: server`（或只发新消息时 `X-Conversation-Delta: true`）；历史前缀不匹配返回 409 `conversation_session_conflict`。

### 请求被取消会怎样？

客户端断开后网关会中止上游请求，日志中记录 `499 client_closed_request`；
流式请求不会继续消耗上游额度。

### 管理后台打不开 / 一直要求登录

- 页面地址：`http://127.0.0.1:8787/admin`（React 控制台，源码 `webapp/`）；
- 若仓库内 `web/` 为空，先构建前端：`npm run build:web`（Vite 输出到 `web/`，资源路径 `/admin/assets/*`）；
- adminToken 在首次启动日志里打印一次，也写入 `data/config.json` 的 `auth.adminToken`；
- 可用环境变量 `DUCKAI_CPA_ADMIN_TOKEN` 覆盖（容器部署推荐）；
- 401 会清除本地 token 并回到登录门；也可用 `/admin?token=<adminToken>` 直接进入；
- 首次启动还会自动创建 `default` API Key（完整值打印一次），`/v1/*` 调用必须使用它。

---

## 版本与兼容性

- 当前版本：`0.1.0`（Node.js ≥ 20，推荐 24）；
- **v2 是破坏性版本**：`/v1/*` 强制 API Key、删除 `auth.required`、删除旧单次 `POST /admin/api/test`、
  日志/统计拆分（`stats.upstream` / `stats.admin`、`recentUpstream` / `recentAdmin`）、新增 RPS 队列与
  免费/付费模型。旧 v1 前端（手写 `web/index.html`）已被 React 控制台替换；旧 data 文件会自动迁移或丢弃；
- 兼容 OpenAI Chat Completions / Responses / Images 的**常用子集**；`/v1/images/*` 自 v2.70 起覆盖 generations / edits / 签名 URL / SSE，
  `size`、`quality` 只能经提示词引导（上游无像素级旋钮），`mask` 与 `background:"transparent"` 按 §5 处理；
  扩展字段（`sources`、`images`、
  `reasoning_content`、`estimated`、`queueWaitMs`）在标准客户端中可安全忽略；
- 上游 duck.ai 协议可能变化：若出现 418/429/字段变更，请先查看 `docs/PROTOCOL.md`、
  `docs/PROTOCOL-ERRORS.md` 与 `GET /healthz`，再调整 `config/config.example.json` 或等待网关适配更新。

---

## 22. v2.15 订阅池（前端）

- 左侧新增「订阅」标签页（`#/subscriptions`）：新增订阅（粘贴 token）、改名、校验、删除、绑定身份数；
- 「身份池」页新增「订阅」列（显示订阅名称 + tier 徽章，未绑定显示「未绑定」）；
- 绑定改为**选择器**：选项来自 `GET /admin/api/subscriptions`，确认后 `POST /admin/api/identities/:id/subscription {subscriptionId}`；
- 「身份」页保留 Sync/官方恢复码；订阅入口改为提示前往「订阅」页。

## v2.35：图片响应格式（OpenAI 兼容）

### `POST /v1/images/generations`

```json
{
  "created": 1793779201,
  "data": [{
    "b64_json": "/9j/4AAQSkZJRg...",
    "revised_prompt": "一只戴帽子的橘猫",
    "format": "jpeg",
    "mime_type": "image/jpeg"
  }],
  "model": "gpt-6-luna",
  "response_id": "img_..."
}
```

- `response_format:"url"` 时 `data[0]` 是签名 URL（见 §5.2）；v2.70 之前返回的 `data:` URL 已不再生成；
- duck.ai 实际返回 **JPEG**，网关按 base64 魔数探测真实格式，`format`/`mime_type`/data URI 的 MIME 一致；
- `revised_prompt` 回显请求的 prompt（OpenAI 兼容字段）。

### `POST /v1/chat/completions`（`tools:[{type:"image_generation"}]`）

Chat Completions 没有官方的 assistant 图片字段，采用主流 OpenAI 兼容网关（OpenRouter/LobeChat/OpenWebUI）
约定：`message.images` 数组，每项同时给出 data URI 与 base64：

```json
"images": [{
  "type": "image_url",
  "image_url": { "url": "data:image/jpeg;base64,/9j/4AAQ..." },
  "b64_json": "/9j/4AAQ...",
  "format": "jpeg",
  "mime_type": "image/jpeg",
  "model": "GPT Image 2"
}]
```

流式响应中同样通过 `choices[0].delta.images` 下发该结构。

### `POST /v1/responses`

图片以 OpenAI Responses 官方格式返回：`output` 中的 `image_generation_call` 项，
`result` 为 base64，`output_format` 为真实格式（`jpeg`/`png`/`webp`）。
## v2.44：客户端工具桥 + 图片上下文

### 客户端工具（Completions / Responses 自动转换）

- `/v1/chat/completions`：`tools:[{type:"function",function:{name,description,parameters}}]`；返回 `message.tool_calls` + `finish_reason:"tool_calls"`；下一轮 `assistant.tool_calls` + `role:"tool"`。
- `/v1/responses`：`tools:[{type:"function",name,description,parameters}]`；返回 `output` 里的 `function_call` item；下一轮 `function_call` + `function_call_output`。
- 两种形状可混用（网关自动归一化）；流式返回 `delta.tool_calls` / `response.function_call_arguments.*`。
- 仅 client 模式：工具由客户端本地执行；网关不执行、不接入外部工具。
- **稳定前缀（v2.45）**：工具协议固定在第一条 user 消息里；历史消息逐字节不变。这样 duck.ai 的
  prompt/prefix cache 在后续轮次可以命中（工具列表不变时）。不要改回“只注入最后一条 user”：下一轮
  该消息变成历史时协议会消失，历史文本变化会导致 cache miss。

### 图片输入 / 生图上下文

- `/v1/chat/completions`：user content 支持 `{type:"image_url",image_url:{url:"data:image/png;base64,..."}}`。
- `/v1/responses`：支持 `input_image`；上一轮 `image_generation_call` item 原样回传时，网关保留真实图片。
- **用户上传图**：上游图像输入只接受 PNG/WebP（JPEG 返回 400 sc22）：网关用 `jpeg-js` + `pngjs`
  统一转 PNG 并缩到 **512px**。
- **生成图回放（v2.65，保真）**：续聊时生成图**不再**降级成用户上传图（那会被上游重编码、明显变糊，
  且大图触发 503 `ERR_MODERATION_UNAVAILABLE`）。网关按 duck.ai 浏览器的真实请求形态，把它作为
  **assistant** 的 `parts` 回放：`{type:'generated-image', id, result:<原始 base64>, width, height, format, moderationToken?}`
  \+ 配套 `{type:'tool-invocation', state:'call'|'result', toolCallId, toolName:'GenerateImage'}`。
  因此续聊时模型看到的是**原始分辨率**的生成图。
- 仅图片的响应仍补 `message` + `output_text` 兜底，避免客户端显示空消息。

## v2.58：图片-only 跨轮上下文持久化

- **持久化**：稳定 session 的生成图片保存到 `conversation_state.images_json`
  （`[{b64,format,mimeType?,model?,source?,createdAt}]`，去重最多 8 张）；chat/responses 都保存，
  `/v1/responses` 即使 `store:false` 也保存会话状态（`store` 只控制 `responses` 表/`previous_response_id`）。
- **图片-only 输出**：`/v1/responses` 保留标准 `image_generation_call`（`result` 为 base64，`output_format` 为 png/jpeg）
  + 非空 message/output_text 兜底；流式有 `response.image_generation_call.completed` 与最终 output item。
  chat/completions 保持 `message.images=[{type:'image_url',image_url:{url:data URI},b64_json,format,mime_type}]`。
- **下一轮补图**：客户端只回放占位文本（匹配 `已生成 N 张图片` / `base64 位于 image_generation_call.result`）时，
  从 `conversation_state.images_json` 取出真实图片，替换占位文本为「（上一轮生成的图片）」并挂到最后一条 user 消息（真实 image part）；
  任何稳定 session 标识（X-Session-Id / conversation_id / prompt_cache_key / previous_response_id / 自动哈希）都生效。
- **history**：assistant 消息保留 `images`（b64/format/model），图片-only 的占位文本不写入历史正文；跨轮占位回放后 user 消息也保留 `images`（b64/format，≤4 张），前端可按图片渲染。
- 连续图片：每次生成追加到 session images/canonical assistant，最多保留最近 8 张，旧图仍以 image part 留在 canonical 历史中。

## v2.59：Authoritative session（BREAKING）

- 客户端只需 **session id + 新输入**；网关在 `conversation_state` 保存 canonical + 精确 `upstream_json` 快照，后续只 append 新消息（不再每轮 rebuild 整段）。
- session 解析：X-Session-Id → session_id/conversation_id → prompt_cache_key → previous_response_id → `auto:<hash>`（自动回写 `X-Session-Id`）。
- diff：incoming 是 client_json 前缀 → 取 suffix；只发最新 user/tool output（更短）→ 全部作为 new；前缀冲突 → **409 `session_history_mismatch`**；显式 `session_epoch`/`X-Session-Epoch` 或 `fork:true` 可 fork 新 epoch。
- assistant/tool_calls/images 写回 canonical；history 来自 canonical，不被客户端回放覆盖。
- 图片/PDF：仍保留 v2.57/v2.58 语义；手动 marker/compact、自动 PDF 溢出创建新 epoch，epoch 内 PDF/image 固定复用，不重写 tail。
- `/v1/responses` 的 `store:false` 也保存 conversation_state；`store` 只控制 responses 表/previous_response_id。
- 响应头回写 `X-Session-Id` 与 `X-Session-Epoch`。

## v2.47：服务端会话与精确前缀

### Responses：`previous_response_id`

- `POST /v1/responses` 支持 `previous_response_id`、`store`（默认 true）；
- 网关在 SQLite `responses` 表保存 canonical conversation、**精确 upstream 前缀**、output items、toolsHash；
- 下一轮只发新 `input`（可只有 `function_call_output`）；能复用前缀时直接拼接，tools/system 变化时按 canonical 重建；
- 图片回放仍走真实 image part + PNG 压缩；
- 未知/过期 id → 400 `previous_response_not_found`；`store:false` 不保存。

### Chat Completions：可选服务端会话

默认 `stateless`。开启服务端会话（config `conversations.mode=server`，或请求头 `X-Conversation-Mode: server`）且带 `X-Session-Id` 时：

- 第一轮发送完整历史，网关保存 canonical + 精确 upstream 前缀；
- 后续可继续发完整历史（前缀一致时只追加新消息），或只发新消息并带 `X-Conversation-Delta: true`；
- 历史与存储不一致 → 409 `conversation_session_conflict`（不会静默拼接）；
- 响应头返回 `X-Session-Id`。

> 精确前缀包含已注入的工具协议与已压缩的图片；因此后续轮次 duck.ai 收到的历史逐字节一致，prefix cache 可复用。
## v2.49：自动 PDF 上下文溢出

### 触发规则

- 本次文本输入字符 ≤ `context.pdfSpill.inputCharLimit`（默认 **20000**）→ 不移动；
- 超过 → 把除当前 user 外的全部历史渲染为会话 PDF，当前 user 保留文本；PDF 通过 `file` part 附带；
- 自动摘要压缩被跳过；手动 `POST /v1/compact` 仍是真正的摘要压缩。

### PDF 限制（Free 实测）

- 单文件最多 **15 页**；
- 每页最多 **250 行**（duck.ai PDF 解析上限）；
- 超过 15 页 → HTTP 413 `context_pdf_capacity_exceeded`，提示先手动压缩；
- 图片会嵌入 PDF 页面，并计入 token 估算。

### 配置

```json
"context": { "pdfSpill": { "enabled": true, "inputCharLimit": 20000, "maxPages": 15 } }
```

> PDF 只绕过 duck.ai 的文本字符限制；PDF 内容仍消耗模型 token。

### usage

估算改为 tokenizer；chat 返回 `prompt_tokens/completion_tokens/total_tokens`，responses 返回 `input_tokens/output_tokens/total_tokens`。

## v2.60 工具调用容错

上游返回被截断的 `{"tool_call":...}`（少闭合括号）时，网关会补齐 JSON 后解析为 `tool_calls` / `function_call`，不会把原始 JSON 字符串作为 assistant 正文透传给客户端。

## v2.70 图片接口完整 OpenAI 化（generations / edits / 签名 URL）

**端点**

| 端点 | 说明 |
| --- | --- |
| `POST /v1/images/generations` | 文生图，JSON |
| `POST /v1/images/edits` | 参考图编辑，`multipart/form-data`（上限 64 MiB）或 JSON；支持 `gallery_image_id` |
| `GET /v1/images/content/:id?token=...` | 取回签名 URL 图片字节，**免 Bearer** |

**参数语义（诚实标注降级）**

- `size` 严格枚举 `1024x1024` / `1536x1024` / `1024x1536` / `auto`，其它值 400；数值只翻译成提示词里的构图比例（`sizeToAspectRatio`，分别对应 `1:1` / `3:2` / `2:3` / `auto`），上游没有像素级尺寸旋钮；
- `quality`（`low`/`medium`/`high`/`standard`/`hd`/`auto`）只翻译成渲染精度措辞；
- `background:"transparent"` 直接 400 `unsupported_parameter`（上游只能出不透明图）；`auto`/`opaque` 接受；
- `mask` 接受但不参与像素处理，响应固定带 `mask_applied:false` 与 `mask_note`；
- `output_format`：`png` 用纯 JS（pngjs/jpeg-js）真实转码、不缩放；`webp` 无编码器，保留上游原格式并在响应里回 `output_format_applied`；
- `response_format:"url"` 返回网关签名 URL（HMAC + 过期令牌，TTL 1 小时），不再返回 `data:` URL；
- `stream:true` 发 SSE：`image_generation.partial_image` / `image_generation.completed`，edits 为 `image_edit.*`，失败发 `event: error`。

**图片缓存与编辑链复用**

新增 SQLite 表（`src/db.js`）：

- `image_hashes`：`sha256`（精确命中）、`dhash`（64 bit 感知哈希）、`color_signature`（4×4 网格平均 RGB，48 个 float）、`alias_image_id`（参考图 → 产出图别名）、`model` / `identity_id` / `width` / `height` / `format` / `mime_type`；
- `image_sessions`：`root_image_id` / `current_image_id` / `model` / `identity_id` / `messages_json` / `turn_count` / `total_chars`。

匹配顺序（`src/openai/image-cache.js`）：

1. `gallery_image_id` 显式指定；
2. 参考图字节 SHA-256 精确命中；
3. 同模型画廊内 dHash 汉明距离 ≤ 4/64 **且** 颜色签名平均绝对误差 ≤ 12（`COLOR_MAX_DISTANCE`）→ `perceptual`；
4. 都未命中 → 新会话，参考图按 user 上传图（PNG ≤512）发送。

`alias_image_id` 是必需机制：用户第二次编辑发的是**参考图**，缓存里存的是**产出图**，两者字节不同；不为参考图建别名就会永远 `miss`。

颜色签名也是必需的：纯色/低对比图的 dHash 会退化（任意两张纯色图距离≈0），只靠 dHash 会让「红色纯色图命中蓝色纯色图」。

**编辑链的三条硬约束**

1. **链绑定身份**：`generated-image` 三件套回放跨身份会被上游 400/503，用 `selectIdentity({ sessionKey: 'image-session:<rootImageId>' })` 固定；
2. **不设消息条数上限**：`image_sessions.messages_json` 永远追加完整前缀，不裁剪；截断会让上游 prefix cache 全部失效并静默丢掉参考图。真超限交给上游报 `conversation_limit`，由网关转结构化错误；
3. **复用的是消息前缀，不是上游会话句柄**：duck.ai `/duckchat/v1/chat` 是无状态消息数组，`durableStream.conversationId` 是每身份一个，无法按图分支。

**其它实现细节**

- `src/app/http/multipart.js`：无第三方依赖的 multipart 解析器（`readBoundary` / `parseMultipart` / `firstField` / `listField`），重复字段合并为数组，`image[]` 归一化为 `image`；
- `src/app/http/body.js`：`MAX_MULTIPART_BYTES = 64 MiB` 仅对 `/v1/images/edits` 生效，其它端点仍是 `MAX_BODY_BYTES = 4 MiB`；`readRequestBody` 统一返回 `{ body, multipart }`；
- `src/app/routes/v1/index.js`：`authorizeV1` 对 `/v1/images/content/` 前缀跳过 Bearer（URL 本身即凭证），路由本身仍校验 HMAC + 过期；
- 上游请求标记：`chat()` 的 params 增加 `imageEndpoint: true`，**只用于测试 mock 区分图片端点**（`/v1/chat/completions` 带 image 工具时 `imageGeneration:true` 也会置位）；`DuckClient` 不会把它写进上游 body；
- 管理后台画廊 `POST /admin/api/images/generate` 保存后也调用 `imageCache.indexImage`，因此手工生成的图同样可被 `/v1/images/edits` 的 sha256 / dHash 命中；该路由同样设 `imageEndpoint:true`；
- `src/openai/images.js` 已删除（被 `images-api.js` 取代），不留兼容 shim。

---

## v2.71：DeepSeek 兼容的 Search / Fetch

DeepSeek 的检索类客户端（如 `deepseek-search` 插件）按 `{base}{prefix}` 约定调用两个端点。网关在本版本提供兼容实现：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/v1/tools/search` | 借用 duck.ai 单轮 chat + 显式 `WebSearch` 工具，把 citations 映射成 DeepSeek `results[]` |
| `POST` | `/v1/tools/fetch` | **完全由网关本地抓取**，不请求 duck.ai；HTML → Markdown |

两者都需要 `Authorization: Bearer <API_KEY>`，且都是**无状态**的：不写 `history` / `responses` / `conversation_state` / `context_pdfs`，也不注入客户端工具协议。

### `POST /v1/tools/search`

请求体：

```json
{ "query": "vue 3.5 发布说明", "count": 10, "ori_question": "Vue 3.5 有什么新特性？", "localization": "zh-CN", "need_content": false }
```

| 字段 | 类型 | 必填 | 范围 / 默认 |
| --- | --- | --- | --- |
| `query` | string | 是 | 1–128 字符，`trim` 后非空 |
| `count` | integer | 否 | 1–50，默认 10。**是返回条数上限，不承诺凑满**：实际条数取决于上游 citations 命中与 URL 去重结果，上游命中小于此值时不会用无关条目或臆造内容补齐 |
| `ori_question` | string | 否 | ≤128 字符；仅用于消歧，不原样再搜 |
| `localization` | string | 否 | ≤64 字符；duck.ai 后端无法真正生效，**接受但忽略** |
| `need_content` | boolean | 否 | 默认 `false`；`true` 时对每条结果本地抓正文 |

响应：

```json
{
  "results": [
    {
      "id": 1,
      "title": "…",
      "url": "https://…",
      "site_name": "…",
      "date": "2026-03-04",
      "summary": "…",
      "snippet": "…",
      "content": ""
    }
  ]
}
```

**字段来源与降级（不伪造）**

| 字段 | 来源 | 缺失时 |
| --- | --- | --- |
| `title` / `url` / `site_name` | 上游 `citations`（`title` / `url` / `site_name` 或 `domain`） | `title` 回落 `site_name`，再回落 `url`；`site_name` 可 `null` |
| `date` | 上游 `published`（ISO 日期化） | `null`（解析不出日期时也返回 `null`，不下发非 ISO 的原文） |
| `summary` | 模型按引用编号输出的 JSON 摘要 | `""`（解析失败不猜、不二次请求） |
| `snippet` | 上游 `snippet`，否则 `summary` 前 200 字符 | `""` |
| `content` | `need_content:true` 时的本地抓取正文 | `""`，并带 `fetch_error` 错误码 |

`rerank_score` / `authority` **不返回**。duck.ai 的 citation 没有排序分数与权威度，填 0 或编造会误导调用方；DeepSeek 插件对「整批缺失」有内置处理，省略是安全契约。

**Search 与其他 `/v1/*` 端点一样先走身份池。** `runDuckSearch` 在调用上游前执行 `ctx.selectIdentity({ sessionKey: null, paidModel })`：不这样做的话 `ctx.callUpstream` 会因缺少 `identityRoute` 而退化到全局队列，绕过 `IdentityPool` 的 per-identity `rps=1`（v2.71 审查修复）。该端点无状态，因此**不传** session key、不产生会话绑定。

`paidModel` 与 `/v1/chat/completions` 同口径：`config.duck.allowPaidModels === true && searchModel.paid === true`（`searchModel.paid` 取自 `src/duck/models.js` 静态目录）。不传会让付费 `webTools.searchModel` 在 `allowPaidModels=true` 时错拿 free 身份。

因此 Search 响应可能携带 `X-Duckai-Identity-Id` 与 `X-Duckai-Identity-Label` 头（与其他 `/v1/*` 端点一致，见上文「会话 → 身份路由（v2.4，`/v1/*`）」），持有 API key 的调用方可以从中看到池内身份 id 与标签。

**`results[]` 的顺序以「正文实际引用」优先。** 上游 `citations` 一次返回的候选常远超 `count`（实测：10 条候选中模型只引用了 5 条），若按上游顺序截断会把被引用的靠后条目丢掉。因此实现先用 `orderSourcesForResults(sources, citations)` 把 `result.citations`（按正文 `CITATION_MARKER_RE` 出现顺序）排到前面，未引用的候选随后补齐，再做 `count` 截断。实测该项修复把 `summary` 填充率从 2/5 提升到 5/5。

`need_content:true` 时单条抓取失败不影响整体：该条 `content:""` + `fetch_error`（如 `upstream_fetch_failed` / `response_too_large` / `url_forbidden`），其余正常返回。并发上限 `webTools.contentConcurrency`（默认 3）。

**联网是显式启用的。** `/v1/tools/search` 会向上游发 `metadata.toolChoice.WebSearch = true`。该形状已于 2026-12-05 在真实上游验证：`canUseTools=true`、`toolCalls=1 ["WebSearch"]`、`toolResults=1`、`sources=5`，未报 4xx（更早的依据是 `docs/PROTOCOL.md` §4.3 的抓包，见 `docs/ACCEPTANCE.md` §2.69.5）。提示词只用于约束「必须检索」与输出摘要 JSON 的格式，不是联网的唯一驱动力。

错误码：

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `invalid_query` / `invalid_count` / `invalid_ori_question` / `invalid_localization` / `invalid_need_content` | 参数越界（消息含范围） |
| 400 | `tool_disabled` | `config.tools.webSearch = false` |
| 400 | `model_not_supported` | 解析到的模型不支持 `web_search`；消息列出可用模型 |
| 401 | `invalid_api_key` | 缺少 Bearer |
| 429 | `queue_full` / `queue_timeout` | 上游队列满/超时（带 `Retry-After`） |

### `POST /v1/tools/fetch`

请求体 `{ "url": "https://example.com/article" }`，`url` 必须是绝对 http(s)、不含内嵌凭据、≤8192 字符。

响应：

```json
{ "title": "…", "content": "# Markdown 正文", "truncated": false, "url": "https://…/final", "content_type": "text/html" }
```

抓取链路：`redirect: 'manual'` 逐跳处理（每跳重新过 SSRF 策略）→ 流式读取限制 `maxBytes` → charset 嗅探（header `charset` 或 `<meta charset>`）→ `@mozilla/readability` 抽正文 → `turndown` 转 Markdown。Readability 失败时回退 `document.body`，不返回空内容。

**SSRF 策略的边界（v2.71 审查确认）**：默认拒绝 loopback / 私有 / 链路本地 / CGNAT / 组播 / 保留段，含 IPv4-mapped IPv6、6to4（`2002::/16`）与 NAT64（`64:ff9b::/96`）内嵌的 IPv4，重定向每一跳重新校验。两点已知限制：其一，校验用的是**本机** DNS 解析结果，连接阶段会再解析一次，理论上存在 DNS 重绑定窗口（当前 fetch 抽象层无法固化 IP，彻底修复需重构出网层）；其二，走代理时实际连接方是代理，代理侧的解析不受本地策略约束。该策略是纵深防御，不替代 API key 鉴权（`/v1/*` 强制 Bearer）。

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `invalid_url` | 语法非法 / 非 http(s) / 内嵌凭据 / 超长 |
| 403 | `url_forbidden` | 目标解析到本机/内网/链路本地/组播地址（SSRF 防护，含重定向绕过） |
| 413 | `response_too_large` | 超过 `maxBytes`（默认 2 MiB） |
| 422 | `unsupported_content` | 非 HTML / 纯文本 / Markdown |
| 429 | `upstream_rate_limited` | 目标站点 429（保留 `Retry-After`） |
| 502 | `upstream_fetch_failed` / `too_many_redirects` | 目标非 2xx / 重定向超限 |
| 504 | `fetch_timeout` | 超过 `timeoutMs`（默认 30s），含响应体读取阶段 |

### 配置（`config.webTools`）

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `searchModel` | `null` | 模型 id | `null` → 回落 `duck.defaultModel`；不支持 `web_search` 时返回 400。后台可改（`ADMIN_EDITABLE_PATHS`） |
| `timeoutMs` | `30000` | 1000–120000 | 单次抓取超时 |
| `maxBytes` | `2097152` | 1 KiB–10 MiB | 单页响应体上限 |
| `maxContentChars` | `120000` | 1000–500000 | 正文截断阈值（超限置 `truncated:true`） |
| `maxRedirects` | `5` | 0–10 | 重定向跳数上限 |
| `contentConcurrency` | `3` | 1–10 | `need_content` 抓取并发 |
| `allowPrivateNetwork` | `false` | bool | 是否允许抓内网地址。**仅供受控内网部署与离线测试**，默认关闭以防 SSRF |

### 行为变更：`webSearch:true` 现在显式生效（v2.71，BREAKING）

此前 `DuckClient.chat()` 从不读取 `params.webSearch`，上游 body 只带 `canUseTools:true`，由模型自行决定是否联网；`src/duck/contract.js` 还把 `metadata.toolChoice.WebSearch` 列入禁止字段（v2.35 为规避续传问题而封）。本版本起：

- `webSearch:true` 会注入 `metadata.toolChoice.WebSearch = true`（首轮 body）；
- `contract.js` 的 `ALLOWED_TOOL_CHOICE_KEYS` 放开 `WebSearch`（仍拒绝非内置工具名）；
- **续传不受影响**：`CONTINUATION_BODY_ALLOWED_KEYS` 本身不含 `metadata`，且 continuation / fallback body 都显式 `delete metadata`，因此「显式 toolChoice 只在首轮」是结构性保证；
- 已知副作用：显式 toolChoice 的流在**带工具审批的续传**（如天气类 LocationPrompt）会被上游判 `409 continuation-restart-required: incompatible`（`docs/PROTOCOL-ERRORS.md` §8.2）。`_attemptChat` 已有兜底：识别该错误后去掉 `metadata` 重启一次。

因此 `/v1/chat/completions` 与 `/v1/responses` 带 `web_search` 工具时，**现在会真正显式启用搜索**，而不再依赖模型自主判断。
