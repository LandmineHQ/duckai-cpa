# AGENTS.md — duckai-cpa 项目指南（面向后续开发者与协作者）

> 本文件是 **项目级** 约定。优先级：用户即时指令 > 本文件。
> 最后更新：2027-01-02（v2.73）。改代码前先读本文件相应章节。

## 1. 项目是什么

`duckai-cpa`：把 **duck.ai** 网页聊天协议封装成 **OpenAI 兼容网关**（CPA 风格），
附带 React 管理控制台。单进程 Node 24（ESM，原生 `node:http`），默认监听 `127.0.0.1:8787`。

- `/v1/*`：OpenAI 兼容（chat/completions、responses、images、models），**强制 Bearer API Key**；
- `/admin/api/*`：管理 API，**强制 admin token**；
- `/admin`：React（Vite + Tailwind + Radix/shadcn）构建产物，源码在 `webapp/`，构建到 `web/`。

## 2. 常用命令

```powershell
npm start                 # 启动网关（前台；开发时可用后台进程启动）
npm run dev               # 热重载
npm run build:web         # 构建管理后台 → web/（会改 index-*.js hash）
npm test                  # ★ 全量测试；只有它算数（见下方“测试铁律”）
node scripts/build-check.mjs
node scripts/build-exe.mjs     # windows/platform-binaries 分支：bun 编译单文件二进制（默认当前平台，--target 可选 Windows/Linux/macOS/musl；需 Bun >= 1.4.4）
node scripts/verify-exe.mjs    # windows/platform-binaries 分支：对二进制做端到端 HTTP 断言（离线，原生平台）
docker compose up -d --build                        # 推荐：极简 Alpine + musl 二进制镜像（Docker + Compose）
node scripts/page-check.mjs --admin-token <ADMIN> --api-key <KEY>   # 对真实网关
node scripts/smoke.js --mock --search
node scripts/live-check.mjs            # 真实上游（消耗匿名额度，先确认）
node scripts/proxy-live-check.mjs --with-proxy
node scripts/probe-websearch.mjs      # 真实上游：只验证 metadata.toolChoice.WebSearch 形状 + citations 字段填充率（1 次额度）
node scripts/probe-tools-search.mjs   # 真实上游：/v1/tools/search 全链路（runDuckSearch → results[]）+ need_content 本地抓取（1 次额度）
```

两支 `probe-*.mjs` 是 v2.71 的人工验收工具，**不在 `npm test` 里**：它们会消耗 duck.ai 匿名额度，跑前先问用户。
直连出口被 `451 ERR_COUNTRY_NOT_SUPPORTED` 拒绝，因此必须走代理；Node 的 `fetch` **不读** `HTTP_PROXY`/`HTTPS_PROXY`，
两支探针都显式把 `PROBE_PROXY`（默认 `http://127.0.0.1:10808`）传给 `DuckClient` 的 `config.proxy`。
实测结论见 `docs/ACCEPTANCE.md` §2.69.5。

**测试铁律**

- `npm test` = `node --test --test-isolation=none --test-concurrency=1 "tests/*.test.js"`。
  `--test-concurrency=1` 是必需的：`tests/web-*.test.js` 会把 jsdom 的 `document`/`fetch`
  装到 `globalThis`，并发跑文件会污染其他用例（曾导致 concurrency 用例随机失败）。
- 单跑某文件：`node --test --test-isolation=none tests/xxx.test.js`。
- jsdom 用例挂载真实构建产物：先 `npm run build:web`，否则测试读的是旧 `web/index.html` 指向的 bundle。
  测试里登录 token 的 localStorage key 是 `duckai_cpa_admin_token`。
- **测试必须离线（v2.42）**：`tests/helpers/no-external-network.js` 会全局拦截非 `127.0.0.1/localhost` 的
  `fetch`（抛 `ERR_TEST_EXTERNAL_NETWORK_BLOCKED` 并记录到 `blocked`），测试套件**不允许**访问真实
  `duck.ai` / `duckduckgo.com`。需要验证上游成功/失败路径时，用组件已有的 `fetchImpl` 参数注入 mock
  （如 `verifySubscriptionOnline({ fetchImpl })`、`detectSyncTransport({ fetchImpl })`），不要依赖真实网络可达性。

## 3. 目录地图

```
src/duck/            duck.ai 协议层（唯一允许直接访问上游的地方）
  challenge.js       x-vqd-hash-1 挑战（页面仿真 jsdom 执行 + 滚动挑战 lease/mutex）
  sse.js             SSE 解析（role/state 白名单；reasoning done.summaryText 不得当增量）
  index.js           DuckClient：chat/image/compact、strictProtocol、continuation 续传、durableStream
  models.js          动态模型目录引擎（上游 GET /duckchat/v1/models + SQLite meta 缓存 + attachmentLimits / reasoningEffortAccess；无静态表）
  identity.js        data/identity.json 持久身份（journeyId/指纹/deviceId/官方恢复码引用）
  identity-pool.js   匿名分身池 data/identity-pool.json（每身份 rps=1 队列、hash 路由、订阅绑定）
  sync-client.js     DuckDuckGo Sync 客户端（login/keys/devices/signup/account_info JWE）
  pairing.js         Sync 配对状态机（host/scanner、continuation 消息、恢复码交换）
  compact.js         压缩语义（无内置白名单：pair/activation、markers、原生 /summarize 404 自学习）
  proxy.js           HTTP/HTTPS/SOCKS 代理（undici ProxyAgent / socks Agent）
  contract.js        上游 `/duckchat/v1/chat` 请求体/头严格校验（★ toolChoice 允许 GenerateImage/WebSearch）
src/web-tools/       DeepSeek 兼容的 /v1/tools/* 实现（v2.71）
  params.js          search/fetch 参数校验（中文消息带范围）
  url-policy.js      Fetch 的 SSRF 策略（IPv4/IPv6 全段 + 重定向逐跳复核）
  fetch-document.js  本地抓取：redirect manual + maxBytes + charset 嗅探 + Readability/Turndown
  search-provider.js citations → DeepSeek results[]，摘要 JSON 提取，need_content 并发抓取
  index.js           handleSearch / handleFetch（无状态，不写 history/responses/PDF）
src/openai/          OpenAI 兼容层（chat.js/responses.js/images.js/models.js/compact.js/errors.js）
src/admin/           管理 API（routes.js 总路由、sessions.js 连接测试会话、pairing.js、sync-devices.js、
                     identity-routes.js、identity-pool-routes.js、subscriptions.js、chat-summaries.js）
src/http/server.js   HTTP 路由/鉴权/CORS/SSE/静态资源；ctx 聚合处（baseContext）
src/index.js         启动装配（配置、身份池、Sync 服务、配对、订阅、server）
webapp/src/app/      React 控制台（pages/、components/、lib/）
web/                 构建产物（不要手改；由 build:web 生成）
tests/               node:test（321→353）；tests/helpers/ 有 mock DuckClient / mock Sync 服务
scripts/             build-check / page-check / smoke / live-check / proxy-live-check / probe-websearch / probe-tools-search
docs/                见 §10 索引
data/                运行时数据（不入库；含敏感文件）
```

## 4. 数据文件与安全红线

| 文件 | 内容 | 规则 |
| --- | --- | --- |
| `data/config.json` | 运行时配置（含 adminToken、API keys、代理、队列） | 权限 0600，禁止打印 token |
| `data/identity.json` | 全局持久身份（journeyId/指纹/deviceId/durable 密钥） | **绝不轮换**（会漂移上游身份），除非用户明确要求 |
| `data/identity-pool.json` | 匿名分身池（每身份独立 journeyId/RSA/队列） | 原子写 0600；默认身份 `id_default` 不可删 |
| `data/pairing.json` | DuckDuckGo 官方恢复码（`source`: self/pairing/manual） | **最高敏感**；只增改不打印；删数据需用户确认 |
| `data/subscriptions.json` | 订阅实体（token 加密保存，接口只回脱敏） | 0600；响应不得含明文 token |
| `data/logs.json` | `{upstream:[], admin:[]}` 分离日志 | 错误里可放 `errorDetail`，不得放密钥 |
| `data/testsessions.json` | 连接测试会话与消息、summary 锚点 | 原子写；重试截断需 clamp anchor |

**绝对不要做的事**

1. 对用户真实 DuckDuckGo 账号做未经确认的写操作（删除设备/注销设备/覆盖恢复码）。
   历史事故：`page-check` 曾删掉用户手机设备（见 `docs/INCIDENT-2026-11-01-device-deletes.md`）。
   - `page-check` 默认 **不删真实设备**；真实删除需 `--allow-device-delete --delete-device-id=<id>`；
   - `POST /admin/api/sync/delete-data` 必须 `{confirm:true}`，前端需手输 `DELETE`；
   - 「改用手机账号」= `POST /admin/api/sync/pairing/adopt-account`，不要把 `overwriteAccount` 当默认。
2. 把 `data/`、`recon/`、`data/tmp/` 里的抓包/密钥提交或复制进文档。
3. 在日志/错题/文档里写完整恢复码、完整 API Key、完整订阅 token。

## 5. 硬性约定（现状即契约，允许 BREAKING）

- **不留兼容层**：破坏性变更直接改（用户明确要求）；旧接口删掉而不是保留 shim。
- **中文优先**：UI 文案、文档、汇报、错误提示都用中文。
- **严格协议**：`strictProtocol` 默认开；上游响应不符约定要立即 abort 并抛结构化错误，
  不做“猜着继续”。
- **上游串行**：全局 `upstream.rps=1 / maxConcurrent=1`，每身份队列 rps=1；排队超限/超时返回
  429 `queue_full`/`queue_timeout` + `Retry-After`。
- **身份稳定性**：`data/identity.json` 的 journeyId/fingerprint 不得漂移；池内身份轮换必须用户显式触发。
- **重试/重新生成**：会话历史截断到目标 user 消息后重发；错误消息可重试。
- **模型目录（v2.72）**：**零硬编码模型表**（无静态模型/免费付费列表/内置别名/每模型 token 表）。唯一目录来源是上游 **`GET /duckchat/v1/models`**（无需 VQD 挑战，带 `etag` + `cache-control: private, max-age=900`，返回 `models[]` / `attachmentLimits` / `newChatDefault`）。
  - `src/duck/models.js#ModelCatalogStore` 将快照与原生摘要自学习状态持久化到 SQLite `meta`（`model_catalog.snapshot`、`model_catalog.summarize_unsupported`）；
  - 启动初始化 + 后台周期刷新（`config.models.catalog.refreshIntervalMs` 默认 15 分钟，`If-None-Match` 304 复用）+ 空目录懒刷新（15s 冷却）+ 手动 `POST /admin/api/models/refresh`；
  - **冷启动无缓存且上游不可达**：`/v1/models` 返回空数组（`catalog_source: "empty"`），所有需要模型解析的端点在 `ensureCatalogLoaded` 后仍为空时返回 **HTTP 503 `model_catalog_unavailable`**，绝不回退到过期硬编码模型；
  - 免费/付费分档完全由上游 `accessTier[]` 推导（`paid = !accessTier.includes('free')`）；默认 `allowPaidModels=false` → 付费模型返回 403 `model_requires_subscription`；
  - `config.duck.defaultModel` 默认 `null`（跟随 `newChatDefault.modelId` → 首个免费 → 首个模型）；`config.models.aliases` 默认 `{}`；
  - 请求侧按路由身份 tier（`free`/`plus`/`pro`/`internal`）按 `reasoningEffortAccess` 过滤/降级 `reasoning_effort`；PDF 页数上限由 `attachmentLimits[tier].files.maxPagesPerFile` 动态推导（显式 `config.context.pdfSpill.maxPages` 优先）。
- **工具策略**（v2.22–v2.23）：只能开关上游支持的 tool（`web_search` / `image_generation`）；
  不可用 tool 默认**静默清理**（`config.models.tools.dropUnsupported=true`），设为 `false` 时才 400
  （`unsupported_tool` / `tool_not_supported` / `tool_disabled`）。OpenAI `tools[].function` 由 **client 工具桥**支持
  （v2.44，网关不执行、不接入外部工具；见下）。模型配置页是**防抖自动保存**（无保存按钮）、
  每个参数可单独重置，底部「危险 / 高级操作」卡片放静默清理开关与「重置全部模型配置」。
- **压缩（v2.72 去白名单自学习）**：无内置模型白名单/上下文 token 映射表；纯文本历史对原生 `/summarize` 默认乐观尝试，若遇 HTTP 404 或 `ERR_MODEL_UNAVAILABLE` 自动回退 chat 摘要并把该模型记入 SQLite `model_catalog.summarize_unsupported`（24h TTL；手动 `POST /admin/api/models/refresh` 清空重学），此前该模型标记 `compactionSupported=false`。触发按 pair / `activationTargetPairCount`（不按字符）；会话上限仍按客户端压缩约定返回 409 提示。
  **v2.71**：含图历史**绝不**走原生 `/summarize`（它只接受 `{role,text}`），改为把完整历史 + 原图渲染成
  `conversation-context.pdf`（`strictImages`，≤15 页）作为 `files` 发 chat；任一图片未能嵌入 → 502
  `summary_image_incomplete`，超页 → 413 `summary_pdf_capacity_exceeded`，均不落库、不降级成文本占位。
  纯文本超预算按完整消息分块滚动合并（不再静默截尾）；单条超预算 → 413 `summary_input_too_large`。
  重复压缩按 `coveredMessageCount` 累计切分，只摘要上次保留的尾部。
  **累计边界（v2.71 审查补强）**：已有摘要时，本轮热区是全部 `uncovered`（未覆盖消息），未达新阈值也要发送，
  不得用 `recent` 代替；`coveredMessageCount > 当前消息数`、锚点丢失或重试截断到覆盖范围内时，旧摘要视为失效并从头重建；
  触发按 uncovered 计算（`coveredPairCount=0`），避免累计后每轮重复摘要。
  分块预算按 `serializeMessages` 真实长度计算并逐块校验 `<= inputCharsLimit`，不静默截短既有摘要。
  自动压缩与 `/v1` 的 catch 不得吞掉上述严格错误（含 `summary_pdf_render_failed`）；只有普通上游失败才回退裁剪。
- **摘要 UI**：内联在触发点（`anchorIndex` 之后），不是消息流顶部。
  **v2.71 起（BREAKING）**：连接测试（`#/chat`）的摘要卡固定渲染在**历史消息最末尾**、流式草稿之前；
  `anchorIndex` 仅作为覆盖边界元数据保留，不再用于定位渲染。会话历史（`#/history`）仍按原始消息展示。
- **JSON 持久化（v2.40）**：SQLite 为唯一列表/状态存储；不要再新增 JSON 快照。当前只保留 `data/config.json`（运行配置）、
  `data/identity.json`（全局身份密钥）、`data/pairing.json`（恢复码）。连接测试会话/压缩摘要/统计/managed keys 已分别写入
  `test_sessions`、`chat_summaries`、`meta.stats.*`、`meta.keys.managed`（旧 JSON 仅首启导入一次，随后可归档到 `data/legacy-json-archive/`）。
- **图片工坊存储与分发（v2.73）**：SQLite `image_gallery` 仅保存元数据与文件路径（`file_path`/`thumb_path`/`size_bytes`/`thumb_bytes`/`sha256`，`b64` 固定空串），原图二进制存于 `<dataDir>/images/orig/<id>.<ext>`，纯 JS 缩略图（≤480px JPEG）存于 `<dataDir>/images/thumb/<id>.jpg`；历史 `image_gallery.b64` 记录在启动后台分批（或访问时按需）自动落盘迁移并 `VACUUM`。`GET /admin/api/images/gallery`（默认 `limit=24`）及 `POST /admin/api/images/generate` **严禁内嵌 `b64`/`dataUrl`**，改为返回桶化 HMAC 签名 URL（`imageUrl`/`thumbUrl`/`downloadUrl`），由 `GET /admin/api/images/content/:id`（支持 `?sig=` / Admin 鉴权、`?variant=thumb`、`?download=1`、`ETag`/`304`、`Cache-Control`）按需输出二进制。访问原图/缩略图时若发现磁盘原图 `ENOENT`，自动懒清理对应 SQLite 记录、残留缩略图与 `imageCache` 索引（非 `ENOENT` 错误不删库）；仅缩略图缺失时自动从原图重建。
- **session id 展示（v2.40）**：连接测试 header/列表与会话历史详情/列表都展示完整 session id（可复制）；无 X-Session-Id 的 v1 请求历史 key 为 `auto:<hash>`。
- **Responses 生图（v2.40/v2.44）**：`/v1/responses` 只有图片时必须补 message item + output_text；下一轮 input 里的 `image_generation_call` 必须接受，并保留为真实 image part（v2.44 起不再转文本占位），JPEG 转 PNG ≤512px 后转发。
- **客户端工具桥（v2.44/v2.45）**：OpenAI `tools[].function` 重新支持，但**只做 client 模式**（客户端本地执行，
  网关不执行、不接入外部工具）。Completions 与 Responses 的 tools 形状由 `src/openai/tool-protocol.js` 自动归一化，
  输出分别映射为 `tool_calls` / `function_call`；下一轮接受 `role:"tool"` 与 `function_call_output`。
  协议注入必须放在**第一条 user 消息**（v2.45 稳定前缀，保证旧消息逐字节不变、上游 prefix cache 可命中；
  不要改回最后一条 user：下一轮协议消失会导致历史文本变化、cache miss）。配置 `tools.clientFunctionCalling.enabled`（默认 true）。
- **上下文前缀稳定（v2.45/v2.47）**：客户端工具协议固定在第一条 user；历史文本/工具调用/图片映射必须确定性序列化，
  跨轮不改写旧消息。压缩摘要（`chat_summaries`）和 context-guard 裁剪会改变前缀，启用后无法保证 cache 命中。
- **PDF 上下文溢出（v2.49）**：自动压缩改为“PDF 溢出”——文本输入字符 > `context.pdfSpill.inputCharLimit`（默认 20000）时，
  把除当前 user 以外的全部历史渲染成 **两个 PDF**：`client-tools.pdf`（工具说明，1 页）+ `conversation-context.pdf`（上下文，≤15 页，250 行/页）；当前 user 保留文本并同时附带两个 `file` part；图片嵌入上下文 PDF。
  同一会话的 context PDF 持久化在 `context_pdfs` 表（scope = session id / previous_response_id / 首条 user 稳定哈希），后续轮次复用同一 PDF，不再每轮生成；只有再次触发溢出/手动 `/v1/compact` 才更新。
  15 页是 Free 实测硬限制；超过时返回 413 `context_pdf_capacity_exceeded`，不静默丢内容。
  会话历史跳过 system/developer 消息（system/developer 消息不再渲染成巨大 pill）；只保存 PDF 元数据（filename/pages/bytes），前端 `ChatMessageBubble` 渲染 PDF chip（用户气泡内）；`ReadDocument` 等工具显示为「文档读取」；历史展示会去掉注入的「[系统提示] 附件…」指令文本。
  只要本次请求带 client tools，就生成 **client-tools.pdf**（即使文本 <20k、没有 context PDF）；正常情况下完整工具协议不再注入文本。历史 `injection.protocolText` 改为 PDF 用途说明（protocolKind=client-tools-pdf），完整工具协议在 client-tools.pdf 弹窗查看；无 context PDF 时历史显示 `工具说明 PDF` 徽章。
  **v2.66 起**：tools PDF 生成失败或超页时回退为完整内联协议（恰一次），此时 `protocolKind=text-fallback`；PDF 与内联不得同时交付。
  token 用量改用 gpt-tokenizer（`src/openai/tokens.js`），PDF/图片也计入；chat 返回 prompt/completion tokens，responses 返回 input/output tokens。
  `scripts/page-check.mjs` 默认**不再向上游发真实消息**；需要真实会话压缩验收时显式加 `--allow-upstream`。
- **工具 + 长上下文统一流水线（v2.66）**：Chat 与 Responses 不再各自维护 PDF/前缀条件，统一由
  `src/app/session/context-planning.js`（`planContextMemory` / `evaluateStoredContextPdf` / `canReuseUpstreamPrefix` /
  `inspectToolDelivery`）与 `src/app/session/context-assembly.js`（前缀校验 → context artifact → upstream carrier →
  tools artifact → 固定顺序挂载 → 强制交付验证）驱动。硬性契约：
  - 有工具时必须**恰好一种**交付：一份 `client-tools.pdf`（且无内联协议），或**恰好一份完整**内联协议；
    只有 `[工具调用协议]` 标题不算交付。装配层最终校验失败直接 500 `tool_delivery_invariant_failed`，
    不向上游发送“看起来有附件、实际没工具”的请求。
  - **tools PDF 与 context PDF 独立失败**：tools PDF 生成失败/超页只回退完整内联协议（恰一次），不撤销 context PDF；
    context PDF 失败也不撤销工具交付。禁止用 `JSON.stringify(...).includes('client-tools.pdf')` 之类字符串判断交付，
    必须按 `message.files` 的 file part 计数（指令文本里也会出现该文件名）。
  - **工具集继承（v2.66，BREAKING）**：`tools` 省略 → 继承上一轮（session state / `previous_response_id` 链，
    重启后从 `toolsets` 表恢复完整定义与协议）；`tools: []` 显式清空。非空旧 `toolsHash` 的定义不可恢复时返回
    **409 `session_tools_unavailable`**，绝不静默降级成无工具。工具名必须匹配 `^[a-zA-Z0-9_-]{1,64}$`，
    重复名、非字符串描述、描述超 2000 字符、schema 非对象一律 400 `invalid_tools`。
  - **协议不截断**：完整协议上限 1 MiB（`MAX_PROTOCOL_CHARS`），超过返回 **413 `tools_schema_too_large`**；
    历史上按 12 KiB 静默截断会直接吞掉后面的工具与 schema，不得恢复。
  - **`toolsets` 表（内容寻址）**：保存定义、完整协议、renderer 版本、可选 PDF 与布局；prune 只删除
    `updated_at` 超过 30 天**且**未被 `responses` / `conversation_state` 引用的记录。`pdf_layout` 写入时 JSON 序列化，
    读取时必须反序列化，否则布局比较永远不等、每轮都重建 PDF。
  - **无 user 消息**：创建仅存在于 upstream 的 carrier（`ARTIFACT_CARRIER_TEXT`），不写入 canonical/history，
    不得伪造客户端用户消息。
  - **前缀复用**：工具集渲染器版本或工具定义变化会改变 `toolsHash`，从而自动 rebuild 并递增持久化 `epoch`；
    旧 `upstream` 快照缺工具交付时由 `canReuseUpstreamPrefix` 判定 `tool_delivery_mismatch` 并重建，
    不向客户端新增可重试的 409。`X-Session-Epoch` 响应头仍表示**请求前**已持久化的 epoch。
  - context PDF 上限仍是 **15 页**，超限 413 `context_pdf_capacity_exceeded`，不静默丢内容。
  - `artifactHash` / `artifactKind` / `layout` 仅用于网关内部判重与校验，**不得**进入 duck.ai 的 file part
    （上游只接受 `{type,content,encoding,mimeType,filename}`）。
  - **审查后补强（v2.66，2026-12-05）**：
    - `/v1/compact` 写 `conversation_state` 前必须读回既有状态并保留 `toolsHash` / `systemPrompt`；压缩不是“显式清空工具集”。
    - 交付判定只看 `message.files` 的受管 file part 数量与**完整协议文本**；用户自己粘贴的 `[工具调用协议]` 标题不算交付。
    - 所有 context-limit 重试（chat / responses × 流式 / 非流式）都必须走 `createContextRetryBuilder` 重新装配，
      只替换 `upstream` 快照，不得裁剪 canonical / `client_json`，否则下一轮完整回放会误报 409。
    - prefix-reuse 时 `preserveExistingDelivery` 必须把旧快照首条 user 的受管 PDF 元数据合回 `displayMessages`，
      历史 chips 与 context 元数据不得因复用而丢失。
    - 从 `toolsets` 表恢复的定义必须重新走严格校验，且 `hashToolset(定义) === 期望 hash`；不一致按“定义不可恢复”409。
    - `history.injection.protocolText` 上限为 `MAX_PROTOCOL_CHARS`（1 MiB），不得再把可达 1 MiB 的完整协议截成 30k。
    - `injection.firstUserContent` 表示**实际发往上游的首条 user 文本**：context PDF 溢出后它是热输入 user，
      原始长历史已进入 `conversation-context.pdf`，不要按“canonical 最早一条 user”理解。
    - **缺省 epoch ≠ 显式 0**：`x-session-epoch` / `body.epoch` 缺失时不得经 `Number(null) === 0` 判成显式 0；
      否则 epoch ≥ 1 的稳定会话下一轮会被隐式 fork，canonical 与 system prompt 全部丢失。显式传 `0` 仍按原契约触发 fork。
- **两阶段保活（v2.66）**：慢同步接口必须在“等待响应头”和“读取响应体”两个阶段都持续下行字节。
  非流式 JSON（chat/responses/images/compact/admin images/Recon）：`ctx.beginJsonKeepalive()` 之后，
  `preHeaderKeepaliveDelayMs`（默认 8000，0 = 关闭）到期先发 HTTP 200 + 一个空格，`onUpstreamAccepted`
  再调用 `ctx.markJsonKeepaliveAccepted()` 把后续截止时间收紧到 `keepaliveIntervalMs`；每 `keepaliveIntervalMs`
  续写一个 RFC 8259 合法前导空格，完成/出错走 `finishJson`/`finishError`。流式 SSE 用
  `createPreHeaderSSEKeepalive` + 空闲感知 `: keepalive` 心跳。语义约束：截止前的快速失败仍保留真实 HTTP 状态码；
  已提交后的失败写出完整 OpenAI 错误 JSON/SSE 帧；客户端中途断开记 499。**压缩路径没有 accepted 钩子**
  （`summarizeMessages` 不接收 handlers），因此 `/v1/compact` 与 admin session compact 只靠 pre-header 延迟提交，
  配置 `preHeaderKeepaliveDelayMs: 0` 等于关闭该校验路径的保活。
- **手动压缩 marker（v2.56）**：客户端手动压缩不调用 `/v1/compact`，而是在 `/v1/responses` 的 input 里发一条 user 消息：
  `Another language model started to solve this problem ...`。网关必须识别 marker，把 marker 之前旧对话 + 摘要写入
  `conversation-context.pdf`，marker 之后的消息（含当前 user）作为 hot text；同一 session/canonical，旧 user 不残留。
  历史只保留压缩后 hot 视图 + `injection.compression` 徽章；marker/摘要不再进入 hot 文本，摘要只在 `conversation-context.pdf`（可点击 chip 查看），标题取 marker 后的第一条真实 user；
  `injection.compression` / `conversation_state.compression_json` 记录 trigger/summaryHash/coveredMessageCount/contextPdfScope。
  同一 marker summaryHash 复用 PDF；普通轮次复用 upstream 里的 PDF，不重建。client-tools.pdf 仍始终附带。
- **提示词注入可观测（v2.48）**：工具协议注入是上游临时消息，不写进会话历史的 messages；
  但 `history` 表新增 `injection_json`（`{injected,clientTools,protocolText,firstUserContent,upstreamMessageCount,chain}`），
  会话历史详情可查看完整协议与注入后的第一条 user；upstream 日志新增 `clientTools/protocolInjected/upstreamMessageCount/conversationChain`；
  `GET /admin/api/history/:id/upstream` 返回脱敏后的真实 upstream messages（图片 base64 替换为 `[image data ...]`）。
  手动 `/v1/compact` 现在会把 assistant.tool_calls / role:"tool" 编码成文本再摘要，不再丢工具轨迹。
- **客户端辅助请求（v2.61）**：客户端的「Generate the session title...」标题生成请求虽复用同一 session，但**不得**写入 canonical/history；网关按“最后一条 user 是否标题提示”识别为 ephemeral，仍正常返回但跳过 diff/save。
  旧 canonical 若已混入标题请求/回复，下一轮自动 strip（同时 strip incoming）并标记 `stateRepaired`、重建 upstream 前缀；因此 `session_history_mismatch` 的 客户端 会话重试即可恢复，不需要手动建新 session。
- **工具调用容错（v2.60）**：上游可能返回被截断、少一个闭合括号的 `{"tool_call":...}` JSON；`parseToolCalls` 必须做括号/字符串补齐再解析，绝不能把原始 JSON 字符串当 assistant 正文发给客户端。
- **Authoritative session（v2.59，BREAKING）**：网关是唯一会话所有者。稳定 session（X-Session-Id/conversation_id/prompt_cache_key/previous_response_id 链）下：
  客户端历史只用于 diff，canonical 由网关维护；`conversation_state.client_json` 保存上次完整客户端视图，第二轮回放只 append suffix，
  只发最新 user/tool 输入视为 delta；无前缀的短历史/冲突返回 **409 `session_history_mismatch`**，显式 `X-Session-Fork`/`session_epoch` 才新 epoch。
  普通轮次使用持久化 `upstream_json` 精确快照 append，不每轮 rebuild；工具协议/PDF/图片/压缩变化必须新 epoch。
  history 来自 canonical，不再被客户端下一轮回放覆盖。客户端不要再假设 stateless 回放；需要编辑历史/分支用 fork/epoch。
- **服务端会话 / response chaining（v2.46/v2.47）**：
  - `/v1/responses`：支持官方 `previous_response_id`；`responses` 表保存 canonical conversation、
    **精确 upstream 前缀（duckMessages，含协议/图片）**、output items、toolsHash；下一轮只发新 input，
    能复用前缀时直接拼接，否则按 canonical 重建（tools/system 变化）。
  - `/v1/chat/completions`：默认 **stateless**（客户端回放完整历史）；需要服务端会话时必须显式：
    `config.conversations.mode='server'` 或请求头 `X-Conversation-Mode: server`，并带 `X-Session-Id`；
    只发新消息用 `X-Conversation-Delta: true`；历史前缀不匹配返回 409 `conversation_session_conflict`。
  - 精确前缀复用保证图片压缩只发生一次；图片链/工具链/文本链均真实验证通过。
- **图片上下文（v2.44 → v2.65 重写）**：
  - **用户上传图**：上游只接受 PNG/WebP（JPEG 实测 400 sc22），`src/duck/image-convert.js`（jpeg-js + pngjs，纯 JS）
    统一转 PNG 并缩到 **512px**，作为 **user** content 的 `{type:'image', mimeType, image}` part；
    `/v1/chat/completions` 的 `image_url` data URL、`/v1/responses` 的 `input_image` 都走这里。
  - **生成图回放（v2.65，重要）**：**不能**再降级成用户上传图（会被上游重编码 + 缩 512 → 续聊变糊，
    大图还会 503 `ERR_MODERATION_UNAVAILABLE`）。必须按 duck.ai 浏览器真实请求（chrome-devtools 抓包 2026-11-16）回放成
    **assistant** 的 `parts`：
    ```
    [{type:'generated-image', id, result:<原始 base64，不转码>, width, height, format, moderationToken?},
     {type:'tool-invocation', state:'call',   toolCallId, toolName:'GenerateImage', toolArguments},
     {type:'tool-invocation', state:'result', toolCallId, result:'Image generated successfully.'}]
    ```
    `assistant.content` 为 `''`（不要塞空 text part）。**三个 part 缺一不可**：实测只发 `generated-image` 时上游 200
    但模型「看不到图」；`result`/`format` 之外**必须带 `width`/`height`**（缺失直接 400）；`moderationToken` 可选。
    `id`/`toolCallId` 用内容哈希保证跨轮稳定（prefix 复用前提）。
  - **durableStream 必须跟着身份池走**：`identity-pool.js` 创建 DuckClient 时必须传 `identity`/`durableStream`
    （只传 `config.duck` 会漏）。`generated-image` 回放请求若没有 durableStream 会被上游 400；且 400 不得再被
    误判为「durableStream 不兼容」而降级整个进程。
  - **兜底（v2.65）**：带生成图的请求若被上游 400，自动改用 PNG ≤512 的用户上传图通道重试一次
    （`_stats.imageReplayFallbacks`），客户端只会看到「略糊」而不会看到失败。

- **消息组件统一（v2.37）**：「连接测试」与「会话历史」共用 `webapp/src/app/components/chat-message.tsx` 的
  `ChatMessageBubble`（+`ToolCallList`）：助手气泡/思考折叠/来源/图片/工具调用徽章一致；会话历史只读（不传 onRetry）。
  后端用 `src/openai/chat.js` 的 `normalizeToolCalls({toolCalls, approvals, images})` 统一生成 toolCalls，
  连接测试 assistantMessage 与 history messages_json 都保存该字段；`sessions.normalizeMessage` 必须保留 `toolCalls`。
- **定位开关（v2.36/v2.38）**：`config.tools.location`（默认 **false**）。关闭时初始请求必须发
  `canUseApproxLocation:false`（**不是 null**：null 会触发 LocationPrompt，匿名档易被判 418；与浏览器关闭设置的抓包一致），
  上游不再询问位置；开启时初始发 `null`、审批自动批准后发 `true` 并带位置。设置页「工具 → 允许定位」可改。
- **会话历史工具/图片（v2.36）**：`history` 的 messages_json 额外保存 `toolCalls`（WebSearch/LocationPrompt/GenerateImage，含结果）、
  `images`（base64+format，≤4 张/张≤6MB）、`reasoning`、`sources`；「会话历史」页渲染工具徽章、图片回放、思考折叠、来源链接。
  有图无 GenerateImage 帧时自动补工具记录。
- **工具续传（v2.35）**：天气/位置类问题由上游 `continuation` 帧挂起（LocationPrompt 审批）。**不要**给普通聊天加
  `metadata.toolChoice`（尤其 WebSearch）——会让流不可续传（409 `continuation-restart-required: incompatible`）。
  续传请求体必须按浏览器抓包：无 metadata/durableStream、`canUseApproxLocation:true`（同意定位后）、
  `currentAssistant.parts` 回放 reasoning part（含 encryptedText）、`responses:[{kind:"approval",approvalId,approved:true}]`、
  复用首次 `x-duckai-response-id` 与滚动挑战；仍失败则去掉 continuation/currentAssistant 重启一次。
- **图片格式（v2.35）**：duck.ai 实际返回 **JPEG**（帧内 format 可能缺失/错误）。`src/duck/image-format.js` 按魔数探测；
  `/v1/images/generations` 返回 `{b64_json,revised_prompt,format,mime_type}`；chat 的 `message.images` 用
  `{type:"image_url",image_url:{url:data URI},b64_json,...}`（OpenRouter/LobeChat 约定）；流式 `delta.images` 同构；
  Responses API 用官方 `image_generation_call.result`。
- **前端刷新按钮（v2.34）**：所有页面 header 右侧只放信息（QueueStatusChips：执行中/排队/RPS/均等），**不放按钮**；
  刷新/新建等操作必须放进对应卡片的 CardHeader 右侧。概览第一行是「自动刷新」控制条（可展开：关闭/5s/10s/30s/60s + 手动刷新，
  间隔存 localStorage）。新建页面时不要用 `PageHeader actions` 放按钮。
- **日志可追溯（v2.33）**：upstream 日志带 `sessionKey`（X-Session-Id / 测试会话 id）、`identityId/Label`、`requestId`；
  日志页「会话 / 身份」列可定位请求。每条 HTTP 请求只调用一次上游；若看到两条记录，用 `requestId` 区分是两个请求。
  `/v1/responses`（流式/非流式）也会写入会话历史（此前只有 chat/completions 记录）。
- **额度冷却（v2.32）**：上游 `ERR_USER_LIMIT`/`[LIMIT_ENTITY]`（free 每日额度）或 `ERR_ACCOUNT_LIMIT` 时，
  当前身份写入 `cooldownUntil`（取 `[FIXED_COST_WINDOW_USAGE]` windows `resetAt`，缺省 `pool.quotaCooldownMinutes`=1440）。
  冷却身份不参与路由，但**不提前解绑**已有会话；绑定会话只有收到请求时才按需改绑并持久化。
  全冷却 → 429 `all_identities_cooling`；到期自动恢复，管理页可手动「解除冷却」（`DELETE /identities/:id/cooldown`）。
- **SQLite（v2.31）**：身份池/绑定/订阅/日志/用量/会话历史已迁到 `data/duckai.db`（node:sqlite，WAL）；
  旧 JSON 仅首启导入，仍写快照但不作为读取来源。新增列表型数据请建表，不要再用整文件 JSON。
- **身份额度**：付费身份额度来自 `GET https://duck.ai/duckchat/v1/status` 的 `fixedCostWindowUsage.windows`；
  free/匿名没有该字段 → `supported:false`，页面不显示。接口 `GET /admin/api/identities/usage`（60s 缓存）。
- **会话历史**：`/v1/chat/completions` 与连接测试成功后写入 `history` 表；保留策略 `config.history.retentionDays`
  （默认 30 天，0=不清理），每 30 分钟清理；页面 `#/history` 只读展示。会话列表支持多选批量删除（`/test/sessions/bulk-delete`）。
- **双池路由（v2.30）**：`_candidates()` 付费池=订阅身份、free 池=未订阅身份（无则回退全部）；每个 sessionKey 只绑定一次，切到另一池的模型才改绑；`binding.tier` 记录所属池。付费池为空才 403。
- **绑定缓存 TTL**：`config.pool.bindingTtlDays`（默认 7，0=永不）；绑定含 `updatedAt`，启动/路由前/每 10 分钟清理；管理页「身份池 → 会话绑定缓存」可改。会话绑定表分页默认 5 行。
- **连接测试路由（v2.29）**：测试会话**创建时不绑定身份**，首个消息请求按 `paidModel` 路由后再回填；
  `selectIdentity({rebindPaid:true})` + `routeDetailed({rebindOnSubscriptionMismatch:true})` 允许把已绑定的 free 身份
  自动改绑到订阅身份。直接 `/v1/*` 客户端**不要**启用自动改绑（保持 403 语义）。
- **模型配置表格**：上下文/单条输入/输出三列已合并为「限制」一列三行；另有「推理等级」列（`reasoning_efforts`）。
- **提示词（v2.28）**：`prompts.source = duckai|custom|none`（默认 **duckai**）。duck.ai 本身**默认不注入系统提示词**，
  它的「Customize responses」只是拼一段英文指令（tone/length/clarify/昵称/角色）。生成器在 `src/duck/prompt.js`，
  角色措辞在 `src/duck/duckai-roles.json`（从 bundle 提取）。改文案要同步这三处与 `tests/prompt-generator.test.js`。
- **设置页保存**：header 不放按钮；每张卡片自带保存（只 PUT 自己的配置段）。**不要**再订阅 `/overview` 轮询做数据源，
  否则每 5 秒 `setLoading(true)` 会导致页面抖动（v2.28 已修）。
- **代理**：当前环境访问 duck.ai / sync.duckduckgo.com 需要 `http://127.0.0.1:10808`（配置见「代理」页）。
- **订阅登录（v2.26 坑）**：① Chrome 地址栏**粘贴** `javascript:` 会被剥离变成搜索 → 只能拖成书签或用 Console 脚本；
  ② duck.ai CSP `connect-src` 不含 duckduckgo.com → 浏览器内只能用同源 `/duckchat/v1/auth/token`；
  ③ Chrome Local Network Access 会拦公网→`127.0.0.1` 的 fetch → 脚本回退 `window.open` 打开管理台，
  hash 携带 `sessionId/token`，管理台同源 capture 后立即 `history.replaceState` 清除；
  ④ token 有效期约 4 小时（`expires_in=14400`），到期需重新捕获。
  ⑤ **自刷新（v2.27）**：duck.ai 响应会轮换 HttpOnly cookie `ddg_auth_refresh_token`（30 天）；
  把它粘贴到「订阅 → 自动续期」后，网关每 5 分钟巡检、到期前 30 分钟自动续期，
  并把新 token 同步到绑定该订阅的身份（`identity.auth` 是快照）。
  ⑥ 删除身份时若绑定了订阅 → 409 `identity_has_subscription`，必须先解绑（duck.ai 语义＝退出登录），
  或 `?force=true` 解绑后删。
- **订阅 token**：只存在 `data/subscriptions.json`（0600）。获取方式见
  `docs/SUBSCRIPTION-LOGIN.md`——`quack.duckduckgo.com/api/auth/v2/token` 依赖 DuckDuckGo 登录 cookie，
  Node 侧拿不到，必须由「已登录浏览器」通过登录会话 + 书签脚本回传
  （`/admin/api/subscriptions/login-session` + `/capture`，v2.25）。
- **日志保留**：`logging.maxEntries`（每类条数，10–20000）+ `logging.maxAgeDays`（0=不限）；
  `PUT /admin/api/logs/retention` 立即裁剪；下载走 `GET /admin/api/logs/download`。
- **Token 统计**：估算口径（字符/4），累计写入 `data/usage.json`（`/admin/api/usage`、
  overview `tokens`），按模型与「身份×模型」聚合；**清空日志不影响累计**。
- **page-check 危险点**：任何会 `identities/generate` 的检查必须在 finally 里 force DELETE，
  否则会撑爆真实身份池（2026-11-03 已修复并清理）。

## 6. 已知的坑（踩过、已验证，别再踩）

### 协议 / 上游

- **continuation 帧**：上游可能以 `{role:"continuation",action:"success",token,pendingActions}` 结束而不是
  `[DONE]`（工具审批：web-search / image-generation / user-location，或可续传流）。
  需自动批准 approval 并用 `{continuation:{token,responseId,responses},currentAssistant:{...}}` 重发；
  `responseId` 必须与首次请求一致；续传时去掉 `durableStream`；400 时回退
  `metadata.toolChoice={WebSearch:true}`。**重发前必须 release 挑战 lease**，否则死锁。
  **v2.63 修复**：续传的 `x-vqd-hash-1` 必须是「滚动挑战的已解值」（浏览器抓包确认），旧实现发响应头原始
  base64(挑战 JS) 是 P0 偏差；且 418 时自动换挑战重试一次（`continuationRetries`），不再直接暴露给用户。
- **reasoning 重复**：reasoning `done` 帧的 `summaryText` 是全量文本，不能当增量追加。
- **匿名额度**：出口 IP 共享，418/429/403 频发；遇到不要狂重试，等窗口/换代理。
- **入口检测（ERR_BN_LIMIT）**：历史结论：`x-vqd-hash-1.meta.stack` 必须指向当前部署的
  `https://duck.ai/dist/duckai-dist/entry.duckai.<hash>.js`；Node 本地 `file:///` 帧会被判
  "unsupported entrypoint"（429）。`x-fe-signals` 也不要发空 events。改 challenge 相关代码后
  跑 `tests/entrypoint-meta.test.js`，排障用 `DUCKAI_NATIVE_STACK=1`。
  **2026-11-06 复核**：当前部署下真实 Chrome 页面用 `file:///…` 脏栈仍 200，stack/duration/debug
  均未被严格校验；历史结论保留以防其它 tier/部署生效。
- **JSA 环境探针 suite（v2.62，偶发 418 的真根因）**：duck.ai 挑战每次随机抽一组环境探针；
  `vz95n`（page-state：`#jsa` iframe + CSP meta + `window.top.__DDG_BE_VERSION__`/`__DDG_FE_CHAT_HASH__`）
  与 `q7klm`（layout：`offsetWidth/getBoundingClientRect/scrollHeight > 0`）在扁平 jsdom 顶层 window 中
  必然算错 `client_hashes`，上游真实 chat 阶段精确校验后返回 418（42 样本中约 45%）。
  求解器必须仿真 duck.ai 页面（`#jsa` sandbox iframe + 手动注入 CSP meta + 页面全局变量 + 布局 shim +
  **在 iframe 内 eval**），详见 `docs/X-VQD-HASH-1-DEEP-ANALYSIS.md`；回归用 `tests/challenge-env.test.js`；
  排障开关 `DUCKAI_LEGACY_JSA_ENV=1`（切回旧扁平环境对照，生产禁用）。**改 challenge 求解环境后，
  需用真实上游 chat 验证 page-state/layout 挑战，不能只跑单测。**
- **durableStream**：匿名 tier 可能拒绝 → 自动降级并标记；不要在 `/signup` body 漏
  `device_id/device_name/device_type` 或 `keys[].public_key.alg/use`（上游 400 校验）。

### Sync / 设备

- **双设备身份会重复**：全局 `identity.json` 与池 `id_default` 是两份记录；Sync 必须统一用
  `syncDevice()`（以池默认身份为准），否则 DuckDuckGo 出现两个 `DuckAI@main`。
- **登录即注册设备**：对当前设备 `logout` 后再次 `login` 会重新创建设备；删除自己后只读列表走缓存
  （`registered=false` 时不 login），否则“删不掉”。
- **配对方向**：网关是 `3party`、手机是 `ddg`；手机是 leader（给码方）。网关作为二维码展示方
  默认发送 `recovery_code_available`；`preferPeerAccount=true` 才改为索取对方码。
  手机有账号时会要用户确认，确认后才回码；等待期前端必须提示「请回手机点允许」。
- **账号合并语义**：配对完成 ≠ 同账号；`accountMerged=true` 才代表已采用对方账号，此时
  `accountConflict` 必须为 false；未采用时 `pendingAccount` 供「改用手机账号」一键切换。

### UI / 前端

- **Radix Select**：item 内容会镜像到 trigger；不要把多行复杂内容塞进 SelectItem，
  名称用 `SelectItemText` 包裹，触发器自己渲染单行文本。
- **组件导入**：Vite 构建不做类型检查，`<Icon />` 未 import 会在运行期崩溃（白屏/空 root），
  改完必须刷新页面或跑 jsdom 用例确认无 console 错误。
- **IP 脱敏**：管理台展示代理出口 IP 等敏感地址统一用 `MaskedIp`（默认 `70.***.***.***`，点击眼睛显示真实值）；新增 IP 展示不要直接渲染明文，避免截图泄露。
- **hash 路由**：`#/identity`=`默认身份`，`#/identities`=`身份池`，`#/subscriptions`=订阅；
  新增页面要改 `webapp/src/app/lib/hash-route.ts` + `App.tsx` + `components/sidebar.tsx`。
- **bundle 缓存**：改前端后 `npm run build:web`，确认 `web/index.html` 引用的 hash 与
  `/admin` 实际返回一致，再在浏览器硬刷新验证。

### 压缩

- v2.72 去白名单：默认乐观支持自动压缩；原生 `/summarize` 404/`ERR_MODEL_UNAVAILABLE` 自动回退 chat 并持久化自学习（`model_catalog.summarize_unsupported`）；含图历史始终走 PDF 摘要。
- 触发：`activationTargetPairCount`（>0）否则 `activePairs-covered>=4 && activePairs>=4`。
- 摘要结构：`coveredMessageCount / anchorIndex / anchorMessageId / trigger / savedChars / tokenThreshold`；
  编辑/清除走 `PATCH/DELETE /admin/api/test/sessions/:id/summary`。

## 7. 交付流程（必须照做）

1. **改代码 → 构建（如涉及 webapp）→ 重启网关（如涉及 src）**：
   - 用后台进程启动：`node src/index.js`；改完先停止旧进程再重启，避免端口占用/旧代码。
2. **跑验证矩阵**（不允许只看单测就宣布完成）：
   - `npm test` 全绿；
   - `npm run build:web` + `node scripts/build-check.mjs`；
   - `node scripts/page-check.mjs --admin-token <ADMIN> --api-key <KEY>`（真实网关 22/22；
     Sync 未配置时相关用例自动 SKIP）；
   - 涉及真实上游时 `scripts/live-check.mjs`（额度受限则记录 BLOCKED，不虚报）。
3. **真实浏览器验证**：涉及页面/前端的改动必须在真实浏览器中操作验证，不能只看 jsdom 用例。
   截图保存到 `docs/screenshots/`，并在验收记录与汇报中附上。

4. **更新文档**：对应 `docs/*.md` + `docs/ACCEPTANCE.md`（每版一节，写明证据/结果）；
   有 BLOCKED 的必须标明原因与复现命令。
5. **汇报**：中文、结论先行、区分「已验证 / 分析结论 / 待确认 / BLOCKED」；不要用未验证的结论
   冒充成功。

## 8. 协作与代码边界

- 一个改动只动自己负责模块内的文件；需要跨模块时先说明方案与影响面，再协调实施。
- 模块边界（同时作为目录归属约定）：
  - `src/duck/**`：上游协议层（挑战、SSE、会话、压缩语义、代理）；
  - `src/**`（除 `duck/`）：网关后端（HTTP、OpenAI 兼容层、管理 API、存储）；
  - `webapp/**`、`web/**`：管理控制台前端；`web/` 是构建产物，不手改；
  - `tests/**`、`scripts/**`：测试与验证脚本；
  - `docs/**`：文档与验收记录。
- 多人/多任务并行时按上述边界拆分文件范围，合并前统一跑一遍全量验证与实机检查。
- 汇报与文档统一用中文，结论先行。

## 9. 当前状态（v2.21）

- 已完成：压缩语义修正+内联摘要、思考去重、continuation（天气 502）修复、日志翻页、
  设备主设备标记与二级菜单（重命名/删除）、订阅实体化+订阅页、默认身份页重排、
  Sync This Device Only（`/sync/signup` 真实创建账号）、配对交互记录面板。
- v2.20 新增：
  - `/v1/models` 落地上表字段：`context_window_chars / context_window / max_input_tokens /
    max_input_chars / input_char_limit / max_output_tokens(estimated) / compaction_supported /
    compaction_trigger / compaction_threshold_tokens / activation_target_pair_count /
    session_limit_behavior`；
  - 超长输入错误映射修正：上游 429/`context_length_exceeded` → **HTTP 413 `context_length_exceeded`**
    （此前误报 502 `upstream_error`）；
  - 真实对话测量脚本：`scripts/limit-probe-gateway.mjs`（走网关连接测试链路）与
    `scripts/limit-probe.mjs`（直连协议层），实测单条输入上限 **约 19,500–19,600 字符**
    （中英文同一字符边界 → 证明按字符而非 token）；详见 `docs/CONTEXT-TOKENS.md`。
- 自动化：`npm test` 353/353、`build-check` 16/16、`page-check` 22/22、
  `smoke --mock` 9/9、`proxy-live-check --with-proxy` 11/11。
- 待用户确认：`context_window_chars` 采用 20,000（保守）还是 16,000（`inputCharLimit`）；
  非压缩模型到会话上限时是原样 409 还是自动新开会话。
- v2.21 新增：
  - **模型配置页**（`#/model-config`）+ `GET/PUT /admin/api/models/config`：按模型覆盖
    `context_window_chars / max_input_chars / max_output_tokens`，快捷预设（duck.ai 默认 / 实测上限 /
    自定义），保存到 `config.models.overrides` 并立即影响 `/v1/models`；
  - **客户端压缩**：`POST /v1/compact`；会话上限保持 **409 `conversation_limit_reached` + hint**，
    网关**不再**自动裁剪/压缩；
  - **入口检测修复**：`ERR_BN_LIMIT "unsupported entrypoint"` 的根因是 `x-vqd-hash-1.meta.stack`
    指向 Node 本地 `file:///` 帧；现在解析当前 entry bundle 并生成浏览器同形态 stack，
    `x-fe-signals` 也补了真实事件；排障开关 `DUCKAI_NATIVE_STACK=1` / `DUCKAI_EMPTY_SIGNALS=1`
    （见 docs/PROTOCOL-ERRORS.md §3.1.1）；
  - 新增单测：`tests/model-config.test.js`、`tests/compact-api.test.js`、`tests/entrypoint-meta.test.js`。

## 9.1 v2.62（2026-11-06）x-vqd-hash-1 环境探针根因修复

- **根因**：挑战随机抽 4 类 suite（`pxjzr` JS_API / `h8jbt` INNER_HTML / `q7klm` LAYOUT /
  `vz95n` PAGE_STATE_JSA，tag 即 `challenge_id` 后缀）；后两类依赖 duck.ai 页面状态，旧 jsdom
  扁平环境算出的 `client_hashes` 与真实 Chrome 不符 → 上游精确校验后 418 `ERR_CHALLENGE`
  （42 样本裸 jsdom 仅 23/42 正确，约 45% 请求必 418，重试后表现为「偶现」）。
- **修复**：`src/duck/challenge.js` 改为页面仿真求解（`#jsa` iframe + CSP meta + `__DDG_*` 全局 +
  布局 shim + iframe 内 eval）；`legacyChallengeEnv` 可对照；新增 `tests/challenge-env.test.js`。
- **验证**：真实 Chrome ground truth 42/42 指纹一致；真实上游 fresh/rolling chat 200/200；
  `npm test` 493/493。详见 `docs/X-VQD-HASH-1-DEEP-ANALYSIS.md`、`recon/2026-11-06/analysis/`。
- **残余风险**：continuation 仍发响应头原始挑战（应为已解值）、未知第 5+ 类 suite、版本 tag/sha
  30min 缓存、`/capabilities` 挑战跨链；见深度分析 §6 与 `gateway-418-audit.md` §11。

## 9.2 v2.63（2026-11-06）残余 418 路径修复

- **continuation**：续传 header 改为**已解值**（不再发原始挑战 base64）；418 自动换挑战重试一次。
- **重试覆盖**：`summarizeNative` 增加 418/429 重试（最多 3 次）；`_executeChat` 逻辑不变。
- **归因**：`DuckError.overrideCode` + `stats.lastOverrideCode` + `stats.overrideCodes`（health 可见）。
- **观测/健壮性**：`challenge.stats()` 增加 `lastChallengeSuite`/`lastClientHashes`/`envFallbacks`/
  `externalChallengeSkips`/`stalePendingDropped`/`versionRefreshes`；`pendingTtlMs`(120s)；`versionTtlMs` 5min +
  求解前刷新；`/capabilities` 挑战 idle-only 采纳；`x-fe-signals.end` 改为毫秒差。
- **测试**：`npm test` **501/501**（新增 `tests/challenge-lifecycle-v262.test.js`、
  `tests/summarize-retry-override.test.js`、`tests/continuation.test.js` +1）。
- **BLOCKED**：continuation 真实上游实机验证被上游临时 `451 ERR_COUNTRY_NOT_SUPPORTED` 软限流阻断
  （手动同头请求亦复现）；额度恢复后重新执行续传验证脚本。
- **未修（设计级）**：多身份并发 / admin 旁路 `/status`（`identity-pool` 每身份队列、usage 轮询）。

## 9.3 windows / platform-binaries 分支：多平台单文件二进制（2026-11-06）

- **分支**：`windows` 提供 Windows exe；`platform-binaries`（基于 windows）扩展为 Windows / Linux / macOS
  多平台二进制 + Alpine 极简镜像。
- **目的**：在 main 的 Node/Docker 分发之外，额外提供单文件可执行程序，目标机无需 Node.js/Bun/node_modules；
  `web/`、`config/`、`package.json` 用 `--asset` 嵌入只读虚拟根（Windows `B:\~BUN\root\`、POSIX `/$bunfs/root`），
  运行时数据默认写二进制同目录 `data/`（便携模式）。
- **关键实现**：`src/platform.js`（编译态检测 `~BUN`/`$bunfs`、`APP_ROOT`/`EXE_DIR`/`DEFAULT_DATA_BASE`）；
  `src/config.js` 的 `resolvePaths()` 数据基准（编译时 = 二进制目录）；`src/db.js` + `src/platform/sqlite-bun.js`
  （Bun 没有 `node:sqlite`，回退 `bun:sqlite` 兼容层）；`src/duck/prompt.js` 静态 JSON import；
  `src/duck/proxy.js` Bun 下 HTTP/HTTPS 代理改用原生 `fetch({proxy})`（undici ProxyAgent 在 Bun 下不可用）。
- **构建**：`node scripts/build-exe.mjs [--target=<target>]`（默认=构建机；支持
  `bun-windows-x64 / bun-linux-x64 / bun-linux-arm64 / bun-linux-x64-musl / bun-linux-arm64-musl /
  bun-darwin-x64 / bun-darwin-arm64`）。脚本自动幂等打 node_modules 补丁（css-tree 三处 + jsdom
  默认样式表内联 + jsdom 同步 XHR worker 懒解析——Bun 会内联 CJS `__dirname` 为构建机路径），
  产物 `dist/<target>/duckai-cpa[.exe]`，并写 `RUN-README.txt`。Bun `--trim` 实测体积收益可忽略（约 0.5 KB）。
- **极简镜像**：`Dockerfile` / `docker-compose.yml`：Alpine 3.20 + ca-certificates + libstdc++
  + musl 二进制，无 Node.js/node_modules；未压缩约 150 MB、压缩后约 56 MB。本地 compose 默认
  `runtime-source`，中文 PDF 使用 `runtime-cjk-source` 或 GHCR 的 `latest-cjk`。
- **验证**：`node scripts/verify-exe.mjs --exe dist/<target>/duckai-cpa`（离线 HTTP 断言 + 重启持久化，
  verify-exe 需在对应架构的原生 runner 运行；CI 使用正确的 runner 标签（macOS 15: macos-15/macos-15-intel；Linux arm64: ubuntu-24.04-arm；macOS 14 已退役））；
  `docs/ACCEPTANCE.md` §2.56/§2.57；文档 `docs/BINARY-BUILDS.md`、`docs/BINARY-VERIFICATION.md`；
  CI 由 `ci.yml` 统一执行 typecheck、离线测试、7 平台构建和双架构标准/CJK OCI 验证；
  `publish-binaries` / `publish-docker-image` 在 `v*` tag 上复用 CI 制品，手动补发必须指定 `ci_run_id`，
  不覆盖既有 Release 或版本镜像。README Quick Start 面向「运行预构建产物」：A = GHCR 镜像 + compose/docker run，B = 最新 GitHub Release 下载二进制。
- **未支持**：Windows 图标、代码签名、macOS 公证、arm64 macOS CI 本地验证（BLOCKED，靠 CI）、
  Linux 交叉编译在构建机上的运行验证。Bun 的 fastify 适配器在二进制中可用
  （stderr 有一条 Fastify `disableRequestLogging` 弃用警告，不影响功能）。
- **控制台**：Windows 二进制是控制台程序，双击后窗口常驻（关窗即停止）；首次启动的 adminToken/API Key
  打印在这个窗口。用脚本启动时重定向 stdout/stderr 即可静默。

## 9.4 v2.65（2026-11-16）生成图回放保真 + 图片入参解析

- **用户症状**：① API 请求带图片时，会话历史里看不到图片附件；② 生图返回的高清图，续聊一轮后明显变糊
  （duck.ai 浏览器本身不变糊）。
- **生成图回放根因（chrome-devtools 真实抓包确认）**：网关把生成图降级成「用户新上传图」——
  JPEG→PNG + 缩 512 + 当 user image part 发；上游会把这种 part 当新上传图重新审核/重编码：
  续聊变糊；大图直接 503 `ERR_MODERATION_UNAVAILABLE`（实测 1MB base64 左右即触发）。
  duck.ai 真实第二轮请求是 assistant `parts` =
  `[generated-image(id,result,width,height,format,moderationToken?)]` + `tool-invocation(call)` + `tool-invocation(result)`，
  `assistant.content=''`，`result` 是**原始 JPEG base64（不转码）**。
- **实测出的硬要求**（写代码时别再踩）：
  1. `generated-image` 必须带 `width`/`height`（缺 → 400 `ERR_BAD_REQUEST`；`moderationToken` 可选）；
  2. 必须同时带 `tool-invocation` 的 `call` + `result`（缺 → 上游 200 但模型「看不到图」，回答「无法判断/看不到图」）；
  3. 这类请求必须带 `durableStream`；身份池创建 DuckClient 时漏传 `identity`/`durableStream` 会导致全部池内请求不带它；
  4. 不能把这类 400 当成「durableStream 被拒」去进程级降级（会连带废掉后续请求）。
- **实现**：`src/duck/index.js` 的 `buildUpstreamMessages` 以 assistant `parts` 回放生成图
  （`toUpstreamGeneratedImageParts`，`id`/`toolCallId` 用 base64 哈希保证跨轮稳定；尺寸缺失时
  `image-convert.js#imagePixelSize` 解码取真实像素，兜底 1024）；`chat.js`/`responses.js`/`image-context.js`/`history.js`
  透传 `kind/id/width/height/moderationToken`；`identity-pool.js` 补传 `identity`/`durableStream`。
- **图片入参解析**：`normalizeImagePart` 支持 Anthropic/LiteLLM `{type:'image', source:{type:'base64',media_type,data}}`、
  平铺 `{type:'image', data, mime_type}`、`b64`+`format` 等形状；`input_file` 的 image/* 按图片处理；
  远程 http(s) URL 不再静默丢图，返回 400 `image_url_remote_unsupported`（不下载，避免 SSRF）。
- **验证**：真实上游端到端（生成 → 回放 → 模型答「红色」）200；离线回归见 `tests/image-only-context-v258.test.js`、
  `tests/responses-chain-v246.test.js`、`tests/image-input-shapes-v265.test.js`；详见 `docs/ACCEPTANCE.md` §2.65。
- **已知边界**（2026-11-16 真机实测）：
  - 跨会话/跨身份回放**并不会**被上游拒绝：用 session A 生图、session B（不同身份）回放，实测 200 且模型答对颜色；
  - 真正的 400 全来自 part 形状（缺 `width`/`height`、缺 tool-invocation）；
  - 仍保留防御性兜底：带生成图的请求若被上游 400，`chat()` 会自动改用 PNG ≤512 的「用户上传图」通道重试一次
    （`_stats.imageReplayFallbacks` 计数 + warn 日志），保证客户端不会因图片回放拿到硬失败。

## 9.5 v3.0（2026-11-26）整体重构：CDN 保活、Recon、严格协议网关、ChatGPT 对话台与图片工坊

- **CDN 防超时保活**：
  - `src/app/http/keepalive.js`：SSE `createPreHeaderSSEKeepalive` 与非流式 JSON `createNonStreamJsonKeepalive` 支持两段定时提交——等待队列/挑战/Prefill 超过 `http.preHeaderKeepaliveDelayMs`（默认 `8000` ms，0=禁用）或上游接受后空闲超过 `http.keepaliveIntervalMs`（默认 `10000` ms）时提前提交 HTTP 200 与首条 `: keepalive\n\n` / 前导空格 `' '`；快速失败（`< delayMs`）仍保留精确 HTTP 状态码；已提交后再失败时写出规范 OpenAI SSE 错误帧（Chat `data: [DONE]`、Responses `event: response.failed` + `event: error`）或 error JSON；
  - `src/app/http/sse.js` / `context.js` / `errors.js` / `src/http/server.js` / `adapter-fastify.js`：`openSSE` 支持 pre-header 提交后幂等复用并记录 `ctx.streamMode`；`finalize()` 基于 `ctx.clientDisconnected` 与 `ctx.log.status` 在日志中准确记录 `499` 与真实错误码（不再因提前写 200 头而误记 `200`）；HTTP `keepAliveTimeout = 65000ms` / `headersTimeout = 66000ms`。
- **上游前端 Recon 引擎**：
  - `src/recon/snapshot.js` + `scripts/duck-web-snapshot.mjs` + `scripts/compare-duck-web.mjs`：HTML 动态噪声（`nonce`/`requestId` 等）归一化、仅抓取代码资源（跳过图片/字体/source map）、扫描 `duck.ai` 协议标记与未知模型漂移、输出结构化 diff（`same` / `targetsChanged` / `markerChanges` / `modelChanges` / `summary`）；
  - `src/admin/routes/recon.js` + `#/recon`：提供 `GET /admin/api/recon/status`、`POST /admin/api/recon/pull`、`POST /admin/api/recon/diff` 与前端控制台页面。
- **严格 `duck.ai` 协议校验与 PDF 上下文 / OpenAI 网关统一**：
  - `src/duck/contract.js` + `src/duck/index.js`：通过 `validateDuckChatBody` / `validateDuckChatHeaders` / `assertDuckChatRequest` 对每条 `POST /duckchat/v1/chat` 请求头与请求体执行白名单字段严格校验（防缺漏与多余字段），缺漏/越界在 `strictProtocol` 下抛 `upstream_request_contract_violation`；
  - `src/openai/gateway.js`：抽取共享 `executeUpstreamChatTurn` 统一 `/v1/chat/completions`、`/v1/responses`、`/v1/images/generations` 上游调度、`onContextLimitRetry` 与 `onUpstreamAccepted`；补齐 `GET/DELETE /v1/responses/:id` 与 `GET /v1/responses/:id/input_items`（`responsesStore.delete`）；
  - `src/openai/context-pdf.js` / `context-spill.js` / `src/app/session/context-assembly.js`：修正 `LINE_HEIGHT = 6`（`FONT_SIZE = 5`）、`LINES_PER_PAGE = 128` 消除 PDF 行重叠；`client-tools.pdf` 允许 `toolsMaxPages = 4` 并带 SHA-1 LRU 缓存 `getOrCreateToolsPdf`；`attachPdfFile` 防止同名附件重复；tools PDF 超限/失败时显式降级为内联文本协议（`text-fallback`），不再静默丢弃工具。
- **前端视觉统一、ChatGPT 式对话台（`#/chat`）与独立图片工坊（`#/images`）**：
  - 保留 `webapp/src/index.css` 暖橙主题变量；`sidebar.tsx`（分组编号导航 `01/02/03` + 连接状态卡）、`page-header.tsx`（粘性顶栏 `WorkspaceHeader`）、`card.tsx` / `badge.tsx` 统一细节风格；
  - `#/chat`（`webapp/src/app/pages/playground.tsx`）重构为全高 ChatGPT 风格工作区：可折叠左侧会话栏、顶部模型/推理切换、空态快捷建议卡片、支持拖拽/粘贴图片与联网/生图开关的底部胶囊输入框（保留 `data-testid` 与内联摘要折叠卡）；
  - `#/images`（`webapp/src/app/pages/images.tsx`）独立成图片创作工坊：12 种预设风格 + `auto`、8 种可视化比例卡片、光影氛围、`Negative Guidance`、参考图上传、基于画廊作品继续微调（`parentId` 回放完整 `generated-image` 3-part 元组），由 SQLite `image_gallery` 表与 `/admin/api/images/{presets,generate,gallery,gallery/:id,gallery/bulk-delete}` 支撑。

## 9.6 v2.70（2026-12-05）图片接口完整 OpenAI 化：generations / edits / 图片缓存 / 会话复用 / 签名 URL

**端点**

- `POST /v1/images/generations`（JSON）：文生图；
- `POST /v1/images/edits`：参考图编辑，`multipart/form-data`（上限 **64 MiB**）或 JSON；支持 `gallery_image_id`；
- `GET /v1/images/content/:id?token=...`：`response_format:"url"` 的落点，**免 Bearer**（URL 本身即凭证），但必须通过 HMAC + 过期校验。

两个写端点共用 `src/openai/images-api.js`（`handleImagesRequest(ctx, kind, assets)`），`src/openai/images.js` 已删除，不留 shim。

**参数语义（必须诚实标注降级）**

- `size` **严格枚举** `1024x1024`/`1536x1024`/`1024x1536`/`auto`，其它值 400 `invalid_size`；数值只经 `sizeToAspectRatio` 转成提示词里的构图比例 → 响应回显 `size_requested` / `aspect_ratio`；
- `quality`（`auto`/`low`/`medium`/`high`/`standard`/`hd`）只转成渲染精度措辞；
- `background:"transparent"` 直接 **400 `unsupported_parameter`**（上游只能出不透明图），`auto`/`opaque` 接受；
- `mask` 接受但不参与像素处理，响应固定 `mask_applied:false` + `mask_note`；
- `output_format`：`png` 用 pngjs/jpeg-js 真实转码且**不缩放**；`webp` 无编码器 → 保留上游原格式并回 `output_format_applied`；
- `response_format:"url"` → 网关签名 URL（TTL 1 小时），**不再返回 `data:` URL**；
- `stream:true` → SSE `image_generation.partial_image` / `image_generation.completed`（edits 为 `image_edit.*`），上游生成阶段失败发 `event: error`；参数类错误在提交 SSE 前返回 HTTP 4xx（`prepare` 先于 `openSSE`）。

**图片缓存（`src/openai/image-cache.js` + `src/db.js`）**

- `image_hashes`：`sha256`（精确命中）/ `dhash`（64 bit 感知哈希）/ `color_signature`（4×4 网格平均 RGB，48 个 float）/ `alias_image_id` / `model` / `identity_id` / `width` / `height` / `format` / `mime_type`；
- `image_sessions`：`root_image_id` / `current_image_id` / `model` / `identity_id` / `messages_json` / `turn_count` / `total_chars`；
- 匹配顺序：`gallery_image_id` → SHA-256 精确 → 同模型画廊内 dHash 汉明距离 ≤ 4/64 **且** 颜色签名平均绝对误差 ≤ 12（`perceptual`）→ 新会话（`miss`）。

**两个必需的非显然机制（删掉就会回退）**

1. **`alias_image_id` 别名**：用户二次编辑发的是**参考图**，缓存里存的是**产出图**，两者字节不同。不为参考图建 hash 记录并 alias 到产出图，`findByExact` 永远 miss、落到 dHash。
2. **颜色签名约束**：纯色/低对比图的 dHash 会退化（任意两张纯色图汉明距离≈0）。只靠 dHash 会让「红色纯色图命中蓝色纯色图」；`COLOR_MAX_DISTANCE = 12` 是必要约束。

**编辑链三条硬约束**

1. **链绑定身份**：`generated-image` 三件套回放跨身份会被上游 400/503，用 `selectIdentity({ sessionKey: 'image-session:<rootImageId>' })` 固定；
2. **不设消息条数上限**：`image_sessions.messages_json` 永远追加完整前缀（曾有的 `MAX_SESSION_MESSAGES = 64` 已删除）。截断会让上游 prefix cache 全部失效并静默丢掉参考图；真超限交给上游报 `conversation_limit`；
3. **「复用会话」= 复用网关保存的消息前缀**：duck.ai `/duckchat/v1/chat` 是无状态消息数组，`durableStream.conversationId` 每身份一个，没有按图的会话句柄。文档与错误提示不得写成「上游会话复用」。

**基础设施改动**

- `src/app/http/multipart.js`（新）：无第三方依赖的 multipart 解析器，重复字段合并数组、`image[]` 归一化为 `image`；
- `src/app/http/body.js`：新增 `MAX_MULTIPART_BYTES = 64 MiB`（仅 `/v1/images/edits`）与 `readRawBody` / `readRequestBody`；其它端点仍 `MAX_BODY_BYTES = 4 MiB`；
- `src/app/routes/v1/index.js`：`authorizeV1` 对 `/v1/images/content/` 前缀跳过 Bearer；`src/app/routes/v1/images.js` 注册三个端点（content 用 `prefix: true`）；
- `src/admin/routes/images.js`：画廊保存后调用 `ctx.imageCache.indexImage`，手工生成的图同样可被 edits 命中；
- **`imageEndpoint: true`**：只存在于传给 `chat()` 的 params，用于让测试 mock 区分「图片端点」与「chat 带 image 工具」（后者 `imageGeneration:true` 也会置位）。`DuckClient` 不会把它写进上游 body。`/v1/images/*` 与 `/admin/api/images/generate` 都必须设。

**测试**：`tests/openai-image-edits-v270.test.js`（16 例）、`tests/openai-images.test.js`、`tests/image-format-v235.test.js`、`tests/image-gallery.test.js`、`tests/cdn-keepalive.test.js`。

## 10. 文档索引

| 文档 | 内容 |
| --- | --- |
| `docs/ADMIN_API_V2.md` | 管理 API 全量契约（v2…v2.19，§ 编号对应版本） |
| `docs/API.md` | 对外 OpenAI 兼容 API + 前端行为 |
| `docs/PROTOCOL.md` / `PROTOCOL-ERRORS.md` | duck.ai 协议、错误码与网关映射 |
| `docs/COMPACTION-RESEARCH.md` / `COMPACT.md` | 压缩源码研究 + 网关实现 |
| `docs/MODEL-CATALOG-SOURCE.md` | 模型列表/参数的真实获取方式 |
| `docs/CONTEXT-TOKENS.md` | 每模型上下文/token 上限分析（待确认实现） |
| `docs/DUCKAI-FEATURE-MAP.md` | 全量 API/网页功能地图与缺口清单 |
| `docs/IDENTITY-*.md` / `PAIRING-IMPL.md` / `SYNC-DEVICES.md` | 身份/配对/Sync 设备 |
| `docs/PROXY.md` / `PROXY-IMPL.md` | 代理配置与实现 |
| `docs/INCIDENT-2026-11-01-device-deletes.md` | 设备误删事故复盘与恢复 |
| `docs/X-VQD-HASH-1-DEEP-ANALYSIS.md` | x-vqd-hash-1 源码级深度分析、随机 suite、偶发 418 根因与 v2.62/v2.63 修复与验证 |
| `docs/ACCEPTANCE.md` / `QA.md` | 版本验收记录 / 测试矩阵与限界 |
| `docs/RELEASING.md` | 发布模型：CI 制品绑定、tag 规则、手动补发与核验 |
| `ARCHITECTURE.md` / `README.md` | 总体架构与上手说明 |
