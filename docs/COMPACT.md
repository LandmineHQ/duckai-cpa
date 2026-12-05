# 上下文压缩（compact）实现说明（v2.11，`src/duck/compact.js`）

> 目标：长会话在网关侧做「摘要 + 保留最近消息」的上下文压缩，避免上游 `ERR_CONVERSATION_LIMIT`。
> 关键更新（2026-11-01）：duck.ai 真实 bundle 里存在**原生摘要接口**，本实现优先使用它，
> 原生不可用时回退到普通 chat 生成摘要（保底）。
>
> 关联：`docs/SYNC-DEVICES.md`（无关）；自动压缩接线（）由 网关后端 实现。

---

## 1. 原生端点（bundle 模块 58935 / 真实服务）

| 项 | 内容 |
| --- | --- |
| Endpoint | `POST https://duck.ai/duckchat/v1/summarize`（`DUCKCHAT_API + "/summarize"`） |
| 请求体 | `{ model, previousSummary: {text, version}|null, targetPairCount, newMessages: [...] }` |
| `newMessages` | 本次要覆盖的「新增消息」；按 pair 语义（1 pair = user+assistant 2 条），不含已覆盖前缀 |
| Headers | 与 chat 相同：`content-type: application/json`、`accept: application/json`、`x-fe-version`、`x-fe-signals`、`x-vqd-hash-1`（挑战/ jsa）、`x-ddg-journey-id`、auth、`x-duckai-client-tools` 等 |
| 响应 | 200 JSON：`{ summary: {text, version}, coveredPairCount?, fixedCostWindowUsage? }` |
| 滚动挑战 | 响应头可带新的 `x-vqd-hash-1`；实现里通过 `lease.commit(response.headers)` 提交，供下一个请求复用 |
| 错误 | 非 2xx 抛 `SummarizeHttpError`-like：`status`、`fixedCostWindowUsage`、`errorType`、`retriable`；本实现映射为 `DuckError`（`code`=上游 `type`，`status`/`transportStatus`，`fixedCostWindowUsage`，`retriable`） |
| 触发语义（duck.ai 原生） | `[DONE]` 行 `[SUMMARY_REFRESH_HINT:{baseCoveredPairCount,targetPairCount,thresholdTokens,trigger:"tokens"}]` 主动压缩；`[SUMMARY_INVALID]` 失效；`ERR_CONVERSATION_LIMIT` 时自动 summarise（「Summarize and Continue」）；发送时 `initialContext = summary.text`、`messages.slice(2*coveredPairCount)` |

实现：`DuckClient.summarizeNative(params)`（`src/duck/index.js`）：
- 复用现有挑战机制（`challenge.acquire` + `lease.commit`/`release`）；失败时 `challenge.invalidate`，避免回退请求拿到已消费的挑战而挂起。
- 支持 `messages`/`newMessages`、`coveredPairCount`、`targetPairCount`、`previousSummary:{text,version}`、`systemPromptMode/ systemPrompt`、`signal`、`extraHeaders`。
- 非 2xx：抛出 `DuckError`（`ERR_*` 映射、`fixedCostWindowUsage` 透传、`retriable` 优先取上游）；**418/429 不做回退**（避免额外消耗额度）。

---

## 2. `src/duck/compact.js` API

```js
import {
  buildSummaryPrompt, serializeMessages, estimateChars, estimateTokens, shouldCompact,
  summarizeMessages, DEFAULT_MAX_SUMMARY_CHARS, MIN_SUMMARY_CHARS, MAX_SUMMARY_PROMPT_CHARS,
  COMPACTION_MODELS, COMPACTION_INTERNAL_ONLY, FALLBACK_MIN_NEW_PAIRS,
  isCompactionSupported, getActivationTargetPairCount, parseCompactMarkers, countPairs
} from './src/duck/compact.js';
```

| 导出 | 说明 |
| --- | --- |
| `buildSummaryPrompt({ maxSummaryChars?, previousSummary? })` | 摘要指令（保留目标/事实/决定/待办/数字/标识/代码/约束；不编造；纯文本；≤ max）。`previousSummary` 非空时追加「增量合并、不要重复不变内容」。上限 clamp 到 200–20000。 |
| `serializeMessages(messages)` | 生成 `[user] ...\n\n[assistant] ...` 文本；跳过 `role='reasoning'` 与空内容；兼容 content parts；消息带图时追加 `\n[图片 xN]` 标记（仅用于纯文本转写，含图摘要不走此路径）。 |
| `countMessageImages(messages)` | 统计消息 `images[]` 的图片总数，用于摘要能力判定与元数据上报。 |
| `estimateChars(messages)` | 参与摘要消息的 content 字符数（不含 role 前缀/分隔符），用于旧阈值兼容。 |
| `estimateTokens(input)` | 估算 `ceil(chars/3)`（中英保守值，非精确 token）。 |
| `shouldCompact(input, options?)` | **v2.12 按 duck.ai pair/activation 语义**（非字符）：对象形式见下；messages 形式自动 `countPairs`；`triggerChars` 仅旧网关兼容。 |
| `summarizeMessages(client, messages, options)` | 原生优先（仅白名单模型）；失败回退 chat；返回见下。 |
| `COMPACTION_MODELS` | 9 个自动压缩白名单（`gpt-6-luna` 不在内，见 docs/COMPACTION-RESEARCH.md）。 |
| `COMPACTION_INTERNAL_ONLY` | `['claude-haiku-5-5']`（仅 internal tier 可压缩）。 |
| `FALLBACK_MIN_NEW_PAIRS` | 4（无 activation 时的 fallback pair 门槛）。 |
| `isCompactionSupported(model, {internalTier?} \| boolean)` | 白名单 + internal-only 判定；未知/空 → false。 |
| `getActivationTargetPairCount(capabilitiesOrNumber)` | 从 `capabilities/modelConfig` 读 `activationTargetPairCount`；整数≥0 返回，否则 null。 |
| `countPairs(messages)` | duck.ai `LZ` 语义：active assistant 消息数（role=assistant 且 status/meta.status 缺省或 'active'）。 |
| `parseCompactMarkers(line \| string[])` | 解析 DONE 标记（SUMMARY_REFRESH_HINT/INVALID/LIMIT_*/FIXED_COST_WINDOW_USAGE/ADS/WARN_CONVERSATION_LIMIT/STOP_REASON），返回结构化对象 + `markers` 列表。`SUMMARY_REFRESH_HINT` 支持单次/双次 URL 编码、裸 JSON、仅 value 形式（如 `%7B...%7D`）。 |

`shouldCompact` 判定（duck.ai `buildBindingIfActivated` 复刻）：
- `{model?, pairCount, coveredPairCount=0, activationTargetPairCount?, allowPairFallback?=true, internalTier?}`；
  - model 不在白名单 → false；
  - 有 activation（正整数）：`activation > covered && activation <= pairCount`；
  - activation 为 `0` / `null` / `undefined` → 视为未配置，走 fallback；
  - 无 activation：`pairCount - covered >= 4 && pairCount >= 4`（`allowPairFallback:false` 时 false）；
- messages 形式：`shouldCompact(messages, {model?, coveredPairCount?, activationTargetPairCount?, triggerChars?})`；
  `triggerChars` 仅在显式传入时按字符判断（旧网关行为，duck.ai 不按字符）。
- `getActivationTargetPairCount()` 只在 >0 时返回数字（0 → null），网关后端 可直接透传，无需手动把 0 改成 null。

`options`：`{ model?, maxSummaryChars?, previousSummary?: string|{text,version}, previousSummaryVersion?, systemPrompt?, signal?, inputCharsLimit?, targetPairCount?, coveredPairCount?, newMessages?, extraHeaders?, systemPromptMode?, renderHistoryPdf? }`

`renderHistoryPdf`（v2.71）由调用方注入，`src/duck/**` 不依赖 PDF 实现：签名为
`async ({ messages, imageCount }) => ({ files:[{b64,mimeType,filename}], contextPdf:{...} })`。

返回：
```js
{
  ok: true,
  text, summary,                 // 摘要文本（≤ maxSummaryChars，硬截断）
  model,
  inputChars, outputChars,
  coveredMessageCount,           // 实际纳入序列化的消息条数
  coveredPairCount,              // 原生路径用返回值；chat 回退按实际 assistant 数计算（v2.71 起不再为 null/0）
  previousSummaryUsed, previousSummaryVersion,
  summaryVersion,                // 原生 summary.version（fallback 为 null）
  fixedCostWindowUsage,          // 原生错误/响应透传
  native,                        // true=原生端点；false=chat 回退
  fallbackReason,                // 原生失败原因（code/type/message）；含图时为 'multimodal_history'
  imageCount,                    // v2.71：本次摘要覆盖的图片数
  chunks,                        // v2.71：实际调用的摘要轮数（纯文本分块时为块数）
  contextPdf,                    // v2.71：含图摘要的 PDF 元数据 {filename,pages,bytes,textChars,imageCount,requestedImages}
  usage: { inputChars, outputChars, estimatedInputTokens, estimatedOutputTokens },
  finishReason
}
```
`DuckClient` 便捷方法：`duckClient.summarizeMessages({ messages, ... })`（内部动态 import compact，避免循环依赖）。

### 2.1 原生 → chat 回退
- **原生门控（v2.12）**：只有 `isCompactionSupported(model)` 的模型才尝试 `summarizeNative`；`gpt-6-luna` 等非白名单模型
  直接 chat 回退，`fallbackReason:'compaction_unsupported_model'`（duck.ai 对 gpt-6-luna 返回 404 `ERR_MODEL_UNAVAILABLE`）。
- 原生 `newMessages` 形状为 `{role:'user'|'assistant', text}`（bundle `89099`），**不是** chat 的 `{role,content}`；
  `previousSummary` 传完整 summary 对象（含 text/version 等）。
- 原生失败（非 418/429）→ 用 `buildSummaryPrompt` + `serializeMessages` 走普通 chat 生成摘要（`reasoningEffort:'none'`，单条 user 消息，非流式聚合）。
- **v2.71：不再静默截尾。** 输入超过模型 `maxInputChars`（默认 16000）时按**完整消息**分块（`chunkMessages`），
  逐块滚动摘要（后续块把前一块结果作为 `Existing summary` 合并），最终摘要覆盖全部消息。
  预算按**真实序列化长度**计算（`[role]` 前缀与 `\n\n` 分隔符、`[图片 xN]` 标记均计入），
  并逐块校验最终 `userContent.length <= inputCharsLimit`，绝不发出超限请求。
  - 单块即可容纳（含 `previousSummary`）时不分块，直接用 `maxSummaryChars` 作为输出上限；
  - 必须分块时，固定开销之外的可用空间按 **40% 滚动摘要 / 60% 本块正文** 分配，滚动摘要被截到该预算内；
  - 单条消息本身超出正文预算 → 413 `summary_input_too_large`（`retriable:false`，`detail:{messageChars,budget}`）；
  - 既有 `previousSummary` 长到装不进滚动摘要预算 → 同样 413，**不静默截短既有摘要**；
  - 返回 `chunks` 为实际调用轮数。
- **有损边界**：摘要始终受 `maxSummaryChars` 上限约束，分块只是避免输入被截尾，不保证语义无损；
  调用次数随输入量增长，本版未设置全局调用数/内存硬上限。
- 失败统一抛 `DuckError`：普通异常 → `type:'summary_failed'`（502，`retriable:true`）；空摘要 → `type:'empty_summary'`；原生与回退都失败时 chat 错误上带 `nativeError`。
- 回退路径与原生差异：不走 pair 语义（无 `coveredPairCount/version`），summary 由我们自建 prompt 生成，质量/风格可能与 duck.ai 原生不同；因此返回 `native:false` 供上层标注。

---

## 3. 模型能力元数据（`src/duck/models.js`，v2.11）

每个模型顶层新增：
```js
contextWindowChars: 16000,          // duck.ai inputCharLimit（默认 16000）
maxInputChars: 16000,              // 网关输入上限（= contextWindowChars）
maxOutputTokens: 4096,             // 上游 catalog 未提供 → 保守估算
maxOutputTokensEstimated: true,
capabilities: {                    // 对象
  webSearch, imageGeneration, reasoningEfforts, tier,
  contextWindowChars, maxInputChars, maxOutputTokens, maxOutputTokensEstimated
}
```
导出 `getModelCapabilities(id)` → `{model, displayName, tier, paid, webSearch, imageGeneration, reasoningEfforts, contextWindowChars, maxInputChars, maxOutputTokens, maxOutputTokensEstimated, capabilities}`；未知 id → `null`；支持 `MODEL_ALIASES`（`gpt-6` → `gpt-6-luna`）。
`getApiModelCatalog()` 现在带上述顶层字段（`/v1/models` 的 `context_window`/`max_input_tokens` 等映射由 网关后端 做）。
示例：`gpt-6-luna`：tier free、webSearch true、imageGeneration true、reasoningEfforts `['none','low']`、contextWindowChars 16000；`mistral-small-2603`：webSearch/imageGeneration false；付费模型 paid true、tier plus/pro。

---

## 4. 与 duck.ai 原生摘要的差异 / 限制

1. **原生语义一致部分**：端点、请求体（`model/previousSummary/targetPairCount/newMessages`）、响应 `summary.text/version/coveredPairCount`、滚动挑战提交、`fixedCostWindowUsage`、`ERR_*`/`retriable` 映射；`previousSummary` 增量与 pair 语义按原生实现。
2. **未实现**：`POST /duckchat/v1/summarize/compact`（主动 compact，body 形状待确认）；`[SUMMARY_REFRESH_HINT]`/`[SUMMARY_INVALID]` 的**自动触发**由 网关后端（）根据 session 状态与 DONE 行决定，本模块只提供摘要能力与 `shouldCompact`。
3. **usage 非精确**：上游可能不返回 token usage；本模块只有字符数与 `estimateTokens=ceil(chars/3)` 估算，不能当计费依据。
4. **回退质量差异**：原生端点不可用时用普通 chat 生成；prompt 由我们构造，可能与原生摘要风格/覆盖范围不同（返回 `native:false, fallbackReason` 便于上层标注）。
5. **额度/风控**：匿名出口 IP 共享额度；原生端点偶发 `418 ERR_BN_LIMIT`（`overrideCode 8e04`）或 `418 ERR_CHALLENGE`；
   本实现会原样抛 `DuckError`（含 `retriable`），**不**回退 chat（418/429）以避免二次消耗；400/404 等则回退。
6. **真实成功样例**：白名单模型 **`gpt-5.4-mini`** 真实调用 `POST /duckchat/v1/summarize` 已 **200 成功**（返回
   `summary.text`，响应未必带 version/coveredPairCount）；`gpt-6-luna` 返回 404 `ERR_MODEL_UNAVAILABLE`（白名单验证）。
7. **未实现**：`/summarize/compact`（body 未证实）、checkpoint/Chat Summary 编辑、`/usage`/campaigns 等见功能地图。

---

## 5. 自测

`data/tmp/compact-tests.mjs` **21/21 通过**：
1. prompt 指令/上限 clamp/增量合并语句；
2. 序列化跳过 reasoning/空内容、role 行格式、content parts；
3. `estimateChars/estimateTokens/shouldCompact`；
4. summarize 正常路径（单条 user 消息、无 reasoning、返回 text/model/chars/usage）；
5. 增量 previousSummary（字符串/对象 + version）、自定义 systemPrompt/model/signal；
6. maxSummaryChars 硬截断；超长输入截断标记；
7. 错误：DuckError 原样、普通异常→summary_failed、空摘要→empty_summary、空 messages→invalid_request；
8. 原生优先：`summarizeNative` 成功 → 不发 chat，透传 `summaryVersion/coveredPairCount/fixedCostWindowUsage`，`previousSummary` 以对象传入；
9. 原生失败（404）→ chat 回退，`native:false, fallbackReason`；双失败 → chat 错误带 `nativeError`；
10. 原生 418/429 → 不回退（避免额度二次消耗）；
11. 非白名单模型（gpt-6-luna）跳过原生，chat 回退 `fallbackReason:'compaction_unsupported_model'`；
12. `DuckClient.summarizeNative`：请求 URL/headers/body（`newMessages` 为 `{role,text}`）、`lease.commit/release`、200 解析、非 200 映射；
13. `DuckClient.summarizeMessages` 自动走原生路径（白名单模型）；
14. 所有模型能力字段/`getModelCapabilities`（free/paid/alias/unknown）/catalog 字段；
15. **v2.12**：`COMPACTION_MODELS` 白名单/internal-only、`getActivationTargetPairCount` 多来源、`countPairs`、
    `shouldCompact` activation/fallback 边界（含 covered/allowPairFallback/字符兼容）、`parseCompactMarkers` 全部标记与非法输入。

真实联调（代理 10808 + 已保存官方码，`data/tmp/probe-summarize-native.mjs` / `verify-compact-live.mjs`）：
- `client.init()` ✅；
- `gpt-5.4-mini` + `POST /duckchat/v1/summarize` → **200**（`summary.text` 正常，已实测；随后同出口偶发 418 `ERR_BN_LIMIT` 软限）；
- `gpt-6-luna` → **404 `ERR_MODEL_UNAVAILABLE`**（不在压缩白名单）；
- 418/429 时实现正确抛 `DuckError{code:'ERR_BN_LIMIT'|'ERR_CHALLENGE', status:418, retriable:true}` 且不回退；
- 结论：原生 200 与白名单行为均已真实验证；剩余为共享出口额度波动。

---

## 6. 复跑命令

```powershell
node data/tmp/compact-tests.mjs               # mock 21/21（含 v2.12 白名单/触发/标记解析）
node data/tmp/verify-compact-live.mjs         # 真实原生摘要（代理 10808；额度受限时记录 418/429）
node --check src/duck/compact.js
```

---

## 7. v2.71 图文摘要与重复压缩（2026-12-05）

背景：连接测试（`#/chat`）手动压缩暴露出两个缺陷——摘要卡渲染位置与覆盖范围无关；含图会话被摘要成纯文本，
图片信息完全丢失。本节记录修复后的**契约**。

### 7.1 含图历史必须走「PDF 携带原图」的 chat 摘要

| 事实 | 依据 |
| --- | --- |
| 原生 `POST /duckchat/v1/summarize` 的 `newMessages[]` 形状是 `{role, text}` | bundle `89099`；`summarizeNative` 只接受文本 |
| `/summarize` 无法接收图片，也没有 file part 字段 | 无对应请求字段 |
| `chat` 请求可带 `files[]`（`{b64,mimeType,filename}`） | `src/duck/index.js` `extractMessageFiles` |
| 上下文 PDF 渲染器已支持真实图片嵌入（PNG/JPEG） | `src/openai/context-pdf.js` |

因此含图摘要的路径是唯一的：

```text
history(含 images) → renderHistoryPdf(strictImages) → conversation-context.pdf
                   → chat([{role:'user', content:指令, files:[pdf]}]) → 摘要文本
```

约束：

1. `imageCount > 0` 时**强制不走原生**，`fallbackReason: 'multimodal_history'`；即使模型在白名单内。
2. `renderHistoryPdf` 必须由调用方注入（`src/openai/compact.js`）。`src/duck/**` 不引入 PDF 依赖；
   缺失时抛 503 `summary_image_renderer_unavailable`。
3. 渲染使用 `strictImages: true`：任何一张图解码失败、格式不受支持（非 PNG/JPEG）、嵌入抛错、
   或最终嵌入数 ≠ 计划嵌入数，都抛 `PdfCapacityError`（`code: 'summary_image_incomplete'`），
   由 OpenAI 层转 **502 `summary_image_incomplete`**。绝不降级成 `[图片 xN]` 占位后宣称已摘要。
4. PDF 超过 15 页 → **413 `summary_pdf_capacity_exceeded`**（`detail` 带 `requestedPages/maxPages`）。
5. 单次渲染、单次 chat 调用（`chunks: 1`）；含图时分块会让跨块的图片上下文断裂，因此不做分块，
   超限直接报错。返回的 `contextPdf` 只落库元数据（filename/pages/bytes/textChars/imageCount），不存 base64。
6. 指令显式要求「描述每张图实际展示的内容」并「不得声称看见了附件中不可见的内容」，
   同时把既有摘要以 `Existing summary` 形式并入，保证重复压缩时语义连续。

> **未验证项**：上游模型（尤其免费档）能否真正读取 PDF 内嵌图片，`docs/MODEL-CATALOG-SOURCE.md` 中
> `inputImageSupport` 对免费模型标注为「未确认」。本仓库测试只证明**图片被完整、可验证地放进了 PDF 并随请求发出**，
> 不证明模型理解了图片内容。需要真实上游语义验收时另行授权执行。

### 7.2 长文本摘要分块滚动合并

`chunkMessages(messages, budget)` 按完整消息切块（不切消息内部），块尺寸用
`serializeMessages([message]).length`（含 `[role]` 前缀与分隔符），块间额外计入 `\n\n`。
块间以 `Existing summary (merge new information; do not repeat unchanged details): ...` 串接。

```text
单块快路径：baseOverhead + serializeMessages(all).length <= inputCharsLimit → 一次调用
多块：available = inputCharsLimit - baseOverhead - 空 block 模板
      rollingBudget   = min(maxSummaryChars, floor(available * 0.4))
      transcriptBudget = available - rollingBudget
每块发送前断言 userContent.length <= inputCharsLimit（不满足即 413，不发超限请求）
```

| 情况 | 行为 |
| --- | --- |
| 单块可容纳 | 一次调用，`chunks = 1`，不为滚动摘要预留空间 |
| 总量超预算、单条不超 | 多块滚动摘要，`chunks > 1`，覆盖全部消息 |
| 单条超正文预算 | 413 `summary_input_too_large`，`detail: {messageChars, budget}`，`retriable:false` |
| `previousSummary` 超滚动摘要预算 | 413 `summary_input_too_large`，不静默截短既有摘要 |
| `maxSummaryChars` | 仍为硬截断（输出侧） |

原 `fitTranscript`（保留尾部 + `[...earlier conversation truncated...]`）已删除：
它会在输入侧静默丢历史，与本模块「不静默丢内容」的原则冲突。

### 7.3 累计覆盖与「未覆盖热区」

`summarizeConversation` 的 `coveredMessageCount` 入参（`coveredMessageCountOverride`）
优先级：显式入参 > 摘要器返回值 > `history.length`。`coveredPairCount` 在 chat 回退路径
按实际 active assistant 数计算（v2.71 前会落成 `null` → 0，导致下一次触发误判）。

统一实现在 `src/openai/compact.js` 的 `planCompactionSplit(conversation, { keepRecentMessages, summary })`，
admin 与 `/v1` 共用：

```text
summaryUsable = summary.text 非空 && coveredMessageCount <= conversation.length
若消息带真实 id：coveredOffset = indexOf(anchorMessageId) + 1；锚点找不到 → summaryUsable = false
若消息无 id（OpenAI 回放）：仅当 coveredMessageCount <= length 时沿用该计数
uncovered = conversation.slice(coveredOffset)
split     = splitForCompact(uncovered, keepRecentMessages)
返回 { history, recent, uncovered, compactable, coveredOffset,
       coveredMessageCount: coveredOffset + split.history.length, summaryUsable }
```

关键契约：

1. **`history` 是本轮新摘要输入，`uncovered` 是本轮必须发送的全部热区，两者不同。**
   未达下一次压缩阈值时发送 `摘要 + uncovered`；只有本轮真实生成新摘要后才发送
   `摘要 + recent`。旧实现用 `recent` 代替 uncovered，会丢掉「上次摘要之后、最近 N 条之前」的消息。
2. **过期边界不得 clamp 后假装全覆盖。** `coveredMessageCount > conversation.length` 或锚点丢失时
   `summaryUsable = false`，从 0 全量重建；否则会产生空 `uncovered`、永久 `nothing_to_compact`
   以及把现存消息误判为已压缩。
3. **重试截断联动。** `prepareRetry` 截断会话时，若截断位置落在摘要覆盖范围内，同步清空
   `summary` / `pendingCompaction` / `summaryInvalid`；有 `anchorMessageId` 时按锚点位置判断，
   无锚点的旧摘要无法证明仍有效，保守清除。
4. **触发按未覆盖热区计算。** `evaluateCompactionTrigger` 对 `uncovered` 使用 `coveredPairCount: 0`，
   不再用全历史 pair 数减累计 covered，否则累计压缩后会每轮重复调用摘要。

### 7.4 摘要卡渲染位置（前端）

| 视图 | 位置 |
| --- | --- |
| 连接测试 `#/chat`（v2.71，BREAKING） | 固定渲染在**历史消息末尾**、流式草稿之前 |
| 会话历史 `#/history` | 仍按原始消息展示（不插入摘要卡） |

`anchorIndex` / `anchorMessageId` 仅作为「覆盖边界」元数据保留（用于说明摘要覆盖到哪条消息），
不再参与 DOM 定位。理由：手动压缩固定保留最近 `keepRecentMessages`（默认 6）条，
按 anchor 插入必然把摘要卡留在会话中部，与「已压缩的历史在末尾汇总」的阅读预期相反。
摘要文本非空时即渲染摘要卡（即使 `messages` 为空），避免徽章成为无响应按钮；
头部徽章的 tooltip 为「展开消息末尾的上下文摘要」。

### 7.5 错误码总表（压缩相关，v2.71 增补）

| HTTP | code | 触发条件 | 可重试 |
| --- | --- | --- | --- |
| 413 | `summary_input_too_large` | 单条消息或既有摘要超出分块预算；块长仍超 `inputCharsLimit` | 否 |
| 413 | `summary_pdf_capacity_exceeded` | 含图历史渲染 PDF 超过 15 页 | 否 |
| 502 | `summary_image_incomplete` | 图片无法解码/嵌入、格式不是 PNG/JPEG，或嵌入数与计划不一致 | 否 |
| 502 | `summary_pdf_render_failed` | 渲染环境失败（如缺少 CJK 字体） | 否 |
| 503 | `summary_image_renderer_unavailable` | 调用方未注入 `renderHistoryPdf` | 否 |
| 502 | `empty_summary` | 摘要器返回空文本 | 是 |
| 502 | `summary_failed` | 其他摘要失败 | 是（5xx/429） |

**自动路径不得吞掉上述严格错误。** admin 自动压缩与 `/v1` session-summary 的 catch 在回退裁剪前调用
`assertCompactionFallbackAllowed(error)`：`summary_image_incomplete`、`summary_image_renderer_unavailable`、
`summary_pdf_capacity_exceeded`、`context_pdf_capacity_exceeded`、`summary_input_too_large`、
`summary_pdf_render_failed` 以及 `detail.reason === 'font_missing'` 会原样抛出；只有普通上游失败才继续旧回退。
因此含图历史在普通聊天中遇到不可嵌入图片时返回 502/413，而不是静默丢掉图片后继续。

**图片格式范围：** 普通聊天上传支持 PNG/WebP（`src/duck/image-convert.js` 还会把 JPEG 转 PNG）；
而**摘要 PDF 嵌入**仅支持 PNG/JPEG（`pdf-lib` 限制）。合法 WebP 在摘要路径上会显式 502
`summary_image_incomplete`，不会静默跳过。本版未引入 WebP 解码依赖，也不声称支持。

### 7.6 真实上游脚本的判定与退出码

`scripts/live-image-pdf-check.mjs` 不是测试套件的一部分（会访问真实 duck.ai）。其判定契约：

| 结果 | 含义 | 退出码 |
| --- | --- | --- |
| `PASS` | 严格 JSON `{"colors":[...]}` 且顺序与嵌入图片一致 | 0 |
| `FAIL` | 明确看不到图片、颜色数量不符、顺序颠倒或颜色不匹配 | 1 |
| `INCONCLUSIVE` | 回答不是要求的 JSON（例如自然语言），无法判定是否读图 | 1 |
| `BLOCKED` | 418/429 上游限流 | 2 |

`FAIL`/`INCONCLUSIVE` 不得以 0 退出；BLOCKED 也不得等同 PASS。`--order` 只接受 `rb`/`br`，
反序对照需单独运行一次；脚本 `import` 时不启动上游调用（`evaluateAnswer` 等为纯函数）。

### 7.7 复跑命令

```powershell
node --test --test-isolation=none tests/compact.test.js tests/compact-semantics.test.js
node --test --test-isolation=none tests/compact-session.test.js tests/compact-v212.test.js
node --test --test-isolation=none tests/compact-images-http.test.js tests/compact-bounds.test.js
node --test --test-isolation=none tests/live-image-pdf-verdict.test.js
npm run build:web
node --test --test-isolation=none tests/web-compact.test.js tests/web-compact-v212.test.js
```
