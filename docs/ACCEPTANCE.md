# 验收实测记录（v2 / v2.1 / v2.2 / v2.3 / v2.4 · 验收执行者 独立执行）

> 版本：v2（React + shadcn 控制台；BREAKING：强制 API Key / RPS 队列 / 日志拆分 / 付费模型 / 会话式连接测试 / 严格中断）
> v2.1：会话「重新生成/重试」+ 推理（reasoning）展示与 `reasoningEncrypted` 标记。
> v2.2：**稳定匿名身份**（journeyId/deviceId/durable-stream 密钥持久化，重启不漂移）+ 身份/ Sync & Backup / DuckDuckGo 订阅控制页。
> v2.3：**代理**控制页（HTTP/HTTPS/SOCKS4/SOCKS5，本机 127.0.0.1:10808 实测），解锁 duckduckgo.com 与 Sync transport。
> v2.4：**匿名分身池**（多身份、会话唯一绑定、每身份 rps=1、订阅身份路由付费模型）+ **配对二维码** + 上下文裁剪守卫。
> 时间：2026-11-01（本地时间）；执行者：验收执行者（非实现方），真实网关 → 真实 duck.ai。
> 详细契约：`docs/ADMIN_API_V2.md`、`docs/IDENTITY-SYNC.md`、`docs/PROXY.md`、`docs/IDENTITY-POOL.md`；协议实现：`docs/PROTOCOL.md`、`docs/PROTOCOL-ERRORS.md`、`docs/IDENTITY-RESEARCH.md`。

## 1. 自动化验收（全部通过）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 单元 + mock 集成 | `npm test` | **222 / 222 PASS**（exit 0；含 v2.4 身份池/路由/上下文 31 项） |
| 冒烟（进程内 mock，含搜索） | `node scripts/smoke.js --mock --search` | **9 / 9 PASS** |
| 冒烟（对运行中 v2 网关，跳过上游） | `node scripts/smoke.js --no-upstream --admin-token <token>` | **4 PASS / 4 SKIP**（exit 0） |
| React 构建校验 | `node scripts/build-check.mjs` | **10 / 10 PASS**（含 v2.4 身份池/二维码文案） |
| 页面/契约检查 | `node scripts/page-check.mjs` | **15 / 15 PASS**（含 identities 契约） |
| OpenAI 官方 SDK（mock 上游） | `node scripts/sdk-check.mjs` | **4 / 4 PASS**（openai v7：models / chat 非流 / chat 流 / responses） |
| 前端构建 | `npm run build:web` | 成功：CSS 35.2KB、JS 602KB、`/admin/assets/index-DcCiVsjJ.js` |

前端自身：mock 全功能 jsdom E2E **51/51**（含重试、429 错误消息重试、加密推理提示）；v2.2 身份页 jsdom E2E **25/25**；真实 v2 网关只读联调 **16/16**，浏览器控制台无报错。

## 2. 真实上游 E2E（v2 行为）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 强制 API Key | ✅ | 无 key/错 key → 401 `invalid_api_key`；正确 key → 200（`/v1/models` 20 条含免费/付费标记） |
| 2 | 真实对话（严格模式） | ✅ | `POST /v1/chat/completions` → 200 `"OK"`；严格校验未误杀正常事件 |
| 3 | RPS 队列串行 | ✅ | 2 个并发请求时 `/admin/api/overview` 快照 `inFlight=1, waiting=1`；日志 `queueWaitMs=2385ms`；上游限流时第二个按预期 429（队列本身正常） |
| 4 | 会话式连续对话 | ✅ | 真实上游 SSE：`session → delta×N → done`，消息写入 session；UI 多轮「你好！」成功；刷新后 4 条消息仍在 |
| 5 | 付费模型拦截 | ✅ | 默认 `claude-opus-5-5` 请求 → 403 `model_requires_subscription`；`/v1/models` 标记 `paid:true, available:false`；付费模型在 UI 中分组禁用 |
| 6 | 日志/统计拆分 | ✅ | 上游日志 `source=v1/admin-test` 与后台 API 日志互不混淆；`stats.upstream/stats.admin` 独立；`queueWaitMs` 字段存在 |
| 7 | 严格中断 | ✅（mock 注入） | 未知事件/缺 `[DONE]`/缺挑战头/图片缺失 → 立即 abort + 502 `upstream_protocol_mismatch`/`upstream_no_image`；流中失败只发 error 事件 |
| 8 | React 控制台 | ✅ | 六页逐页人工验证：概览/连接测试/设置/API Key/日志/示例；左侧控制台布局；截图见 `docs/screenshots/` |
| 9 | **重新生成 / 重试（真实上游）** | ✅ | 在连接测试页对最后一轮（此前为 429 错误）点「重新生成」→ SSE 流式返回新回复、消息标记「已重新生成」，`retriedFrom` 写入会话；截断语义正确（旧回复被替换，历史保留到该轮 user） |
| 10 | **推理内容可见** | ✅ | 真实上游 reasoning 明文通过 `reasoning` 事件流式下发并写入消息；UI「推理过程」可展开（截图 `admin-chat-reasoning.png`）；匿名档若仅加密摘要则显示「推理已加密（匿名档不提供明文）」 |
| 11 | **稳定匿名身份（不漂移）** | ✅ | `data/identity.json` 持久化 journeyId(32hex)/deviceId/RSA-OAEP-256 密钥对/conversationId；**3 次重启后 journeyId=`4fc34e96…`、fingerprint=`1a1d431f…` 完全一致**，`source=file`、`stable=true`；重启前后 `GET /admin/api/identity` 字段一致 |
| 12 | **durableStream 身份请求** | ✅ | 显式开启后真实 chat **200**（「稳定」），health `durableStreamRequests=3/5、rejectedCount=0`；上游接受本实现的 JWK（带 `use:"enc"` 与稳定 conversationId）；仍保留 400 自动降级与计数 |
| 13 | **Sync & Backup 本地能力** | ✅ | `POST /sync/enable` 生成 mainKey/encryptedPrivateKey(JWE)/recoveryCode(3348B)；恢复码 GET 返回字符串并可往返导入；配对码为 v2 结构 + `duckduckgo.com/sync/pairing/#&code2=` URL；`pair` 在当前环境返回 **503 `sync_transport_unavailable`** 且本地状态不变；设备列表/本机标记正常 |
| 14 | **DuckDuckGo 订阅激活** | ✅ | 伪造合法 JWT → 200，解析 email/tier=plus/expiresAt；非法 token → 422 `token_invalid`；过期 → 422 `token_expired`；DELETE 注销回 free；接口与 `GET identity` 均不泄漏 token 明文（`verified` 仅代表本地解析+上游可达，非 token 有效性） |
| 15 | **身份页 UI** | ✅ | `#/identity` 三卡片：匿名身份（指纹/稳定性徽章/轮换/导出导入）、Sync & Backup（恢复码一次展示/配对码/导入/blocked 提示/设备）、订阅（token 输入/激活/验证/注销/tier 徽章）；真实数据渲染、无 console 报错（截图 `admin-identity.png`） |

截图：`docs/screenshots/admin-overview.png`、`admin-chat.png`、`admin-chat-models.png`、`admin-chat-retry.png`、`admin-chat-reasoning.png`、`admin-settings.png`、`admin-keys.png`、`admin-logs.png`、`admin-examples.png`、`admin-identity.png`、`admin-proxy.png`。

## 2.1 v2.3 代理实测（验收执行者 浏览器 + 网关 API）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 代理页 `#/proxy` | ✅ | 左侧导航「代理」；状态卡/配置卡；真实数据渲染、无 console 报错（截图 `admin-proxy.png`）；UI「测试连接」显示「测试通过 · HTTP 代理 · 延迟 1.98s · HTTP 200 · 出口 IP 203.0.113.10」 |
| 2 | HTTP 代理（127.0.0.1:10808） | ✅ | `POST /admin/api/proxy/test` → `ok:true, status:200, exitIp:203.0.113.10`；`/duckchat/v1/status` 200 + 挑战头；duckduckgo.com 200 |
| 3 | SOCKS5 代理（127.0.0.1:10808） | ✅ | 同上 test 通过（~1.2s）；**真实 chat 200**（SOCKS5 通道，挑战→SSE 全程走代理） |
| 4 | 启用后全链路 | ✅ | `PUT /admin/api/proxy` 即时生效；`/healthz.proxy={enabled:true,mode:http,active:true,exitIp}`；网关 `POST /v1/chat/completions` 经代理 **200**；`sync.transport` 由 `blocked` → **`available`**（duckduckgo.com 可达） |
| 5 | 失败与校验 | ✅ | 不可达代理 → `ok:false, code:proxy_connect_failed`；非法 PUT → 400 `invalid_proxy` 且不改配置；密码不回显、空密码不覆盖；关闭后回 `direct` |
| 6 | 代理解锁的能力 | ✅ | 当前环境原本仅 `duck.ai` 可直连；启用代理后 `duckduckgo.com` 可访问（Sync transport available；pair 返回 501 `sync_handshake_unimplemented` 属既定边界）；出口 IP 203.0.113.10 |

## 2.2 v2.4 身份池 / 配对二维码 / 上下文守卫（验收执行者 实测）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 身份池存储与迁移 | ✅ | `data/identity-pool.json` 首启把 `data/identity.json` 迁移为 `id_default`（label 默认身份，原文件保留）；`GET /admin/api/identities` → pool `{total,enabled,subscribed,activeId,bindingCount,maxIdentities}` |
| 2 | 生成 / 导入 / 导出 | ✅ | `POST /identities/generate {count:2}` → 两个身份 journeyId/fingerprint 均不同；导出→导入往返一致；删除生成身份后池恢复 `id_default` |
| 3 | 会话唯一绑定 | ✅ | 创建 3 个会话均写入绑定；连续 8 个会话分布 `{默认:1, 分身1:4, 分身2:3}`（hash 映射）；**重启网关后** `GET 会话` 的 identityId 与绑定文件一致 |
| 4 | `X-Session-Id` 路由 | ✅ | 同 sessionId 两次真实请求均返回 `X-Duckai-Identity-Id: id_default` 且第二次相同（same=true）；真实 chat 200 |
| 5 | 每身份 RPS=1 | ✅（模块/QA） | 同身份并发串行（≥1s、peakInFlight=1），不同身份并行；`GET /identities/routing` 暴露每身份 waiting/inFlight/rps |
| 6 | 付费模型路由 | ✅ | `allowPaidModels=true` 且会话绑定未订阅身份 → 403 `model_requires_subscription`（不触达上游）；绑定订阅身份后请求路由到该身份并触达上游（收到上游 404/额度错误，证明路由生效） |
| 7 | 配对二维码 | ✅ | 身份页生成配对码后出现 `<img src="data:image/png;base64,...">`（15KB QR，内容= code2 URL），提示「在另一台设备打开 DuckDuckGo → Sync & Backup → 扫描」，支持下载 PNG / 复制链接（截图 `admin-identity-qr.png`） |
| 8 | 身份池页面 | ✅ | `#/identities` 真实数据：3 身份（默认/分身1/分身2）、11 条绑定、每身份队列、路由策略 hash + salt（截图 `admin-identities.png`）；浏览器 console 无报错 |
| 9 | 上下文守卫 | ✅（QA mock） | 发送前按 `context.maxInputChars=12000 / maxMessages=40` 裁剪并标记 `context_trimmed`；上游 `ERR_CONVERSATION_LIMIT`(409)/`ERR_INPUT_LIMIT`(413) 在 `onLimit=trim` 时裁剪重试一次（QA 覆盖 6 项） |

**上下文结论（源码）**：免费模型单条输入上限 `inputCharLimit=16,000 字符`；会话超长时服务端返回 `ERR_CONVERSATION_LIMIT`，duck.ai 前端**自动摘要压缩**（`fetchSummary` + `SERVICE_APPLY_COMPACTION`，摘要作为 `initialContext`，只发送 covered 前缀之后的消息），失败时展示 Summarize 按钮；服务端还会下发 `[SUMMARY_REFRESH_HINT]`/`[SUMMARY_INVALID]` 触发按 token 阈值刷新摘要。网关侧 v2.4 增加了裁剪守卫（不生成真摘要，仅保证可用性）。

截图：`admin-identities.png`、`admin-identity-qr.png`；详细契约见 `docs/IDENTITY-POOL.md`。
## 2.3 v2.5 并发与扫码配对修复（验收执行者 实测）

| # | 问题 | 修复与结果 |
| --- | --- | --- |
| 1 | 会话 A 流式时切到 B 无法发送（不同身份本应并行） | 根因是前端**全局** `streaming` state + 单个 AbortController，`canSend=!streaming` 锁住全部会话。已改为**按会话**流式（独立 controller/状态/草稿），会话列表显示「生成中」徽章；实测 A 长文流式期间切到 B 可正常发送，两个会话同时「生成中」，B 3.33s 完成、A 继续且互不影响（浏览器截图/录屏验证） |
| 2 | 后端是否存在隐藏串行化 | 审计确认：命中身份路由的请求只走 `pool.run(identityId)` **每身份队列**，不进全局 queue；`sessions.beginStream` 仅锁同会话（并发 → 409 `session_busy` + Retry-After）。mock：不同身份两会话 336ms（≈max），同身份 2000ms（≈sum）；真实 10808：两会话不同身份均 200、重叠执行（A 7485ms / B 3309ms） |
| 3 | 连接测试页偶发错误 | 同会话并发返回明确 409 `session_busy`（可重试），不同会话不再互相 abort；503 错误体补齐 `hint/detail`，前端可展示；per-session 流不再串写 |
| 4 | 扫码后官方客户端提示「绑定失败」 | 根因：旧二维码只是本地 code2，**未向 DuckDuckGo Sync 注册频道、无 host 握手**。已实现 `PairingHost`：`PUT https://sync.duckduckgo.com/sync/v2/exchange/<uuid>`（实测 204）注册频道 → 1s 轮询 → RSA-OAEP/A256GCM 信封 → hello 握手 → exchange；`POST /admin/api/sync/pairing` 返回真实可扫码 URL，UI 先 start 再出二维码并轮询状态（waiting/hello/exchange/completed/failed/timeout，30s 空闲/5min 超时），支持停止/重新生成/下载 PNG/复制链接 |
| 5 | 官方 App 完成账号加入 | **如实说明**：host 已能注册频道、握手与 exchange，但官方 App 账号加入还需要**真实 DuckDuckGo 官方恢复码**；已新增可选「DuckDuckGo 官方恢复码」配置（`GET/PUT/DELETE /admin/api/sync/official-recovery-code`，脱敏保存）与 UI 输入；未配置时 host 返回 `recovery_code_unavailable`，App 仍可能提示绑定失败——这是协议限制，不是二维码/网络问题（截图 `admin-identity-pairing.png` 已标注实验性） |

自动化：`npm test` **242 / 242 PASS**（新增并发 4 项、web-concurrency 2 项、pairing 模块 10 项、pairing-api 4 项）；`build-check` **11 / 11**、`page-check` **16 / 16**（含 pairing 契约）。
## 3. ARCHITECTURE §1 / v2 验收清单

| # | 标准 | 结果 |
| --- | --- | --- |
| 1 | `/v1/models` 返回模型列表（含免费/付费区分） | ✅ |
| 2 | 非流式 + 流式对话返回真实输出 | ✅（v2 严格模式实测） |
| 3 | `reasoning_effort` 被上游接受 | ✅（免费档推理为加密摘要，见 PROTOCOL §4.5） |
| 4 | `web_search` 响应包含来源（url_citation） | ✅（mock/tests + v1 真实抓包；v2 映射保持一致） |
| 5 | `/v1/images/generations` 返回 base64 | ✅（mock/tests + v1 真实图片；v2 映射保持一致） |
| 6 | `/admin` React 控制台可用 | ✅（截图 + page-check） |
| 7 | 自动化测试通过 | ✅ 168/168 |
| 8 | 强制 API Key | ✅ |
| 9 | RPS 队列（默认 1 req/s，其余排队） | ✅ |
| 10 | 日志/统计拆分 | ✅ |
| 11 | 付费模型默认 403 | ✅ |
| 12 | 会话式连接测试（持久化） | ✅ |
| 13 | 上游不符预期立即中断 | ✅（mock + 真实严格模式） |

## 4. 匿名额度说明（真实观测）

- duck.ai 匿名档位按出口 IP 限流：高频请求先 `418 ERR_CHALLENGE/ERR_BN_LIMIT`，进一步 `429 ERR_RATE_LIMIT`；
  冷却约 50–60 秒（持续高强度测试后可能更久）。
- v2 的 RPS 队列（默认 1 req/s、并发 1）已把本地并发收敛为串行；上游仍可能因共享 IP 额度返回 429，
  此时网关返回 OpenAI 风格 429 + `Retry-After`，会话 UI 以错误气泡展示且不继续后续步骤。
- 建议：真实使用保持低频、串行；演示前等待冷却窗口。

## 5. 复跑命令

```bash
npm test
node scripts/smoke.js --mock --search
npm run build:web && node scripts/build-check.mjs
node scripts/page-check.mjs
node scripts/smoke.js --no-upstream --admin-token <data/config.json 中的 auth.adminToken>
node scripts/live-check.mjs --api-key <data/keys.json 中的 key>   # 真实上游，额度过热时可能 BLOCKED
```

## 2.6 v2.9 身份设备化与设备槽拖拽（验收执行者 实测）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 身份池首列=设备名称 | ✅ | 默认身份 `DuckAI@main`（「默认 · 不可删除」徽章+复制），其他身份 `DuckCPA@<4hex>`，原 label 作小字副标题（截图 `admin-identities-v29.png`） |
| 2 | 默认身份保护 | ✅ | `DELETE /admin/api/identities/id_default` 及 ?force → **409 `default_identity_protected`** + hint「默认身份用于获取手机配对 key」 |
| 3 | 设备槽拖拽 | ✅ | 身份页两栏：左「身份池设备」/右「DuckDuckGo 设备列表·设备槽」，拖拽加入/移除、「有未保存更改」、保存 `PUT /sync/device-slots {identityIds}` 后生效并刷新（截图 `admin-identity-slots.png`） |
| 4 | 默认身份可移除但保留账号 | ✅ | 默认身份初始在右栏，可拖出；slot 移除只注销设备，官方恢复码/配对账号仍保留 |
| 5 | Sync 多设备注册 | ✅ | 真实账号：`PUT [id_default, 分身]` → 200，`DuckAI@main` + `DuckCPA@xxxx` 均注册成功（per-device login+PATCH，DDG 要求 PATCH 用该设备自己的 token）；手机 My Devices 可见 |
| 6 | 设备名可读化 | ✅ | `listDevicesDetailed` 用 account_info 私钥解密 info：`Android 手机`/`Chrome` 等可读；无法解密条目 name/type=null（不泄露 JWE） |
| 7 | 每身份 deviceName | ✅ | `PATCH /admin/api/identities/:id {deviceName}`（1–100）；create/generate 自动 `DuckCPA@<4hex>`；默认身份迁移为 `DuckAI@main` |
| 8 | 429 限流 | ✅ | DuckDuckGo Sync `/login` 418 → 429 `sync_rate_limited`（Retry-After/hint/retryAfterMs），2 分钟冷却；前端显示「限流中，请 X 秒后重试」 |

自动化：`npm test` **289 / 289 PASS**；`build-check` **13 / 13**；`page-check` **18 / 18**（含 device-slots 契约）；真实联调 `PUT device-slots` 双设备 200 → 注销 200。


## 2.7 v2.12 compact 语义修正与摘要折叠块（验收执行者 实测）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 自动压缩仅白名单模型 | ✅ | 9 个白名单模型（claude-haiku-4-5/5-5、sonnet-4-6/5-5、opus-4-8/5-5、gpt-5.4-mini、gpt-5.6-terra/sol）；`gpt-6-luna` 不支持自动压缩，工具栏显示「不支持自动压缩」 |
| 2 | 触发按 pair/activation（非字符） | ✅ | `activationTargetPairCount` 优先（target>covered 且 <=activePairs），否则 fallback `activePairs-covered>=4 && activePairs>=4`；字符阈值降为兜底 200000；源码见 `docs/COMPACTION-RESEARCH.md` |
| 3 | 服务端 DONE 标记解析 | ✅ | `[SUMMARY_REFRESH_HINT]`（URL 编码 JSON，含 thresholdTokens）→ `session.pendingCompaction`；`[SUMMARY_INVALID]`、`[LIMIT_CONVERSATION]`（先 compact 重试再 trim）；标记从正文剥离 |
| 4 | 摘要可见（折叠块） | ✅ | 消息流顶部「上下文摘要 · 覆盖 N 条消息」默认折叠，展开显示全文（等宽/可选中），支持复制、编辑（PATCH summary）、清除压缩（DELETE，恢复全量消息）；头部徽章联动展开（截图 `admin-chat-summary-fold.png`） |
| 5 | 模型能力 API | ✅ | `/v1/models` 与 `/admin/api/models` 一致：`compaction_supported`、`activation_target_pair_count`、`input_char_limit`、`context_window_chars`；gpt-6-luna=false/0/16000，gpt-5.4-mini=true |
| 6 | 原生 summarize | ✅ | 真实账号 `gpt-5.4-mini` → `POST /duckchat/v1/summarize` **200**；`gpt-6-luna` → 404 `ERR_MODEL_UNAVAILABLE`（与白名单一致）；匿名出口偶发 418 已按 warn 回退 |
| 7 | 完整 API/功能地图 | ✅ | `docs/DUCKAI-FEATURE-MAP.md` 枚举 `/duckchat/v1/*`、SSE 事件与标记、Sync 端点、网页功能，并标注已实现/部分/缺失（缺口清单见文档 §6） |

自动化：`npm test` **343/343 PASS**；`build-check` **16/16**；`page-check` **22/22**（mock 网关，含 v2.12 压缩能力/summary PATCH/DELETE）；smoke 9/9；proxy-live 11/11。真实会话因上游共享出口 418 `ERR_BN_LIMIT` 标记 BLOCKED（模型能力接口真实 200）。

## 2.8 v2.15 订阅池 + 配对 UX 修复 + 主设备标记（验收执行者 实测）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 订阅为一等实体（`data/subscriptions.json`，0600） | ✅ | `POST/GET/PATCH/DELETE /admin/api/subscriptions`、`/:id/verify`；token 去重；响应脱敏（不含明文 token） |
| 2 | 一个订阅绑定多个身份 | ✅ | 实测 `sub_…` 绑定 `id_default` + 另一个身份，`bindingCount=2`；删除订阅返回 `unbound:2` 并全部解绑 |
| 3 | 身份池订阅字段 | ✅ | `GET /admin/api/identities` 返回 `subscriptionId/subscriptionLabel/subscriptionTier/subscriptionExpiresAt`；付费路由仍只选 `subscribed` |
| 4 | 「订阅」标签页 | ✅ | 侧边栏「订阅」+ `#/subscriptions`：统计卡、订阅列表、新增/改名/校验/删除；jsdom 实测渲染 |
| 5 | 身份池选择器绑定 | ✅ | 行操作「绑定订阅」弹窗为 Select（选项来自 `/subscriptions`，显示 label/tier/已绑数），提交 `{subscriptionId}`；「订阅」列显示名称+tier，未绑定显示「未绑定」 |
| 6 | 配对成功不再误报冲突 | ✅ | `GET /admin/api/sync/pairing`：`accountMerged=true` 时 `accountConflict=false`；实测配对后账号已合并到手机账号（`383b793c…`），设备 `Android 手机 / Chrome / Edge / DuckAI@main` 同账号 |
| 7 | 扫码阶段明确提示 | ✅ | 配对面板 `pairing-phase-hint`：exchange/joiner_awaiting 时提示「手机已扫码，请回到手机点允许」；完成 toast 区分 joiner/host 与「两端已同账号」 |
| 8 | 主设备标记 | ✅ | `/admin/api/sync/server-devices` 返回 `primaryDeviceId` 与每设备 `primary`；前端显示「主设备（本机）」 |

自动化：`npm test` **347/347 PASS**（新增 `web-subscriptions-v215`、`pairing-merged-v215`；`--test-concurrency=1` 避免 jsdom 全局 fetch 与并发用例互相干扰）；`build-check` **16/16**；`page-check` **22/22**。

## 2.9 v2.16 默认身份页 + Sync & Backup 重设计（验收执行者 实测）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 标签页更名「默认身份」 | ✅ | 侧边栏、页面标题、`document.title` 均为「默认身份」；截图 `admin-default-identity-v216.png` |
| 2 | 移除身份页残留订阅卡片 | ✅ | 页面不再出现「DuckDuckGo 订阅」卡片；订阅入口统一到「订阅」页 |
| 3 | Sync & Backup 与设备列表跨整行 | ✅ | 两卡 `xl:col-span-2`，截图确认纵向单列布局 |
| 4 | Sync 模式（backup / syncOnly） | ✅ | `POST /admin/api/sync/mode` 200；`GET /sync.mode` 实时回读；`syncOnly` 下配对不落盘恢复码（代码路径已接入，日志可查） |
| 5 | 删除 Sync & Backup 数据 | ✅ | `POST /admin/api/sync/delete-data` 无 confirm → 400；前端弹窗需手输 `DELETE` 才可提交；截图 `admin-sync-delete-dialog.png`（本实测未真正执行删除，避免破坏当前账号） |
| 6 | 订阅页/选择器实机验证 | ✅ | `admin-subscriptions-v216.png`（订阅页空态+新增按钮）、`admin-identity-subscription-selector.png`（身份池「绑定订阅」弹窗：无订阅时引导） |

自动化：`npm test` **347/347**、`build-check` **16/16**、`page-check` **22/22**；新 bundle `index-BvynXg_j.js`。

## 2.10 v2.17 Sync This Device Only（更正 v2.16 误解）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 纠正语义 | ✅ | 源码 `DUCKCHAT_SYNC_SETUP_THIS_DEVICE_ONLY="Sync This Device Only"` + `signUpForPairing()`；对应 `/sync/signup`，不是「只同步不备份」 |
| 2 | `SyncClient.signup()` | ✅ | 单测断言 POST `/signup` body（user_id/hashed_password/credential_id/keys[0] ai_chats/JWE 5 段/RSA JWK）、恢复码可解析、无 token 回退 login |
| 3 | `POST /admin/api/sync/create-own-account` | ✅ | 已配置账号缺 confirm → 400 `sync_account_exists`（实测）；`{confirm:true}` → 200 且自动注册设备（mock API 测试） |
| 4 | 前端两个入口 | ✅ | 截图 `admin-sync-this-device-only.png`：Sync With Another Device（生成配对码）/ Sync This Device Only（创建本机账号），并显示当前账号来源 |
| 5 | 移除错误的「仅同步」开关 | ✅ | 页面不再出现「仅同步（Sync only）」；`GET /sync.accountSource` 取代其用途 |

自动化：`npm test` **351/351**、`build-check` **16/16**、`page-check` **22/22**（Sync 未配置时相关用例 SKIP）。

## 2.11 v2.17.1 创建本机账号打通（真实账号）

| 报错/现象 | 根因 | 修复 | 结果 |
| --- | --- | --- | --- |
| `device_id ... was 0` | signup body 缺 device triple（duck.ai `PV()`） | `/signup` 增加 `device_id/device_name(JWE)/device_type(JWE)` | ✅ |
| `public_key->alg ... was 0` | Node JWK 导出无 `alg`（浏览器自动带） | `public_key` 补 `alg:RSA-OAEP-256`/`use:enc`/`key_ops` | ✅ |
| 账号来源显示错误 | pairing store 只认 manual/pairing | 保留 `self` | ✅ |

真实创建成功：账号 `4f0be20c-37b2-4825-a59f-0ca4a107f080`，`DuckAI@main` 已注册（`primary:true`），
恢复码 `source:self`，UI 显示「当前账号：本机独立备份账号（Sync This Device Only）」。
截图：`docs/screenshots/admin-sync-own-account-enabled.png`。

## 2.12 v2.18 配对日志 / 设备按钮化 / 重命名与删除 / 重复设备修复

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 配对失败原因可查 | ✅ | 日志显示第一次扫码 idle 超时（手机未确认），第二次成功；`docs/ADMIN_API_V2.md §24.1` |
| 2 | 二维码右侧交互记录 | ✅ | `data-testid=pairing-message-log`：双向消息 + 类型/HTTP/时间 + 阶段提示；截图 `admin-pairing-message-log.png` |
| 3 | 设备列表去拖拽 | ✅ | `draggable` 元素 0 个；左右栏用「加入 / 移除」按钮 + 保存；截图 `admin-device-list-buttons.png` |
| 4 | 设备二级菜单 | ✅ | 每行「⋮」→ 重命名设备 / 从设备列表移除；`PATCH /identities/:id {deviceName}` |
| 5 | 身份池重命名图标 | ✅ | 设备名旁铅笔按钮（`aria-label=重命名设备 …`）+ 弹窗；截图 `admin-pool-rename-device.png` |
| 6 | 重复 DuckAI@main 修复 | ✅ | 根因：全局 identity 与 pool 默认身份是两份设备记录；统一用 pool 默认身份，并清理旧设备；当前账号仅一台 DuckAI@main |

自动化：`npm test` **351/351**、`build-check` **16/16**、`page-check` **22/22**；新 bundle `index--pILyu0k.js`。

## 2.13 v2.19 模型目录分析 / 思考去重 / 内联摘要 / continuation 修复 / 日志翻页

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 模型列表获取方式分析 | ✅ | `docs/MODEL-CATALOG-SOURCE.md`：bootstrap `GET /duckchat/v1/capabilities`（flags/experiments）+ 内置模型元数据 hook（available/plus/pro）；字段 `model/modelName/modelVariant/modelType/inputCharLimit/inputImageSupport/toolChoice`；**无 `/models` 端点** |
| 2 | 每模型上下文/token 上限分析（仅分析） | ✅ | `docs/CONTEXT-TOKENS.md`：bundle 无 `maxTokens/contextWindow`；只有字符 `inputCharLimit`(16000) + 服务端 `[SUMMARY_REFRESH_HINT].thresholdTokens` / `[LIMIT_CONVERSATION]`；不压缩模型达到上限 → `DUCKCHAT_ERROR_CONVERSATION_LIMIT`「Start a new chat」，源码**不会自动新会话**；可压缩模型 → 「Summarize and Continue」 |
| 3 | 思考内容重复修复 | ✅ | 根因：reasoning `done` 帧的 `summaryText` 被当作增量追加，与 `text-delta` 重复；现在 `done` 仅在无流式明文时作兜底（`sse.js`/`index.js`） |
| 4 | 摘要内联到触发点 | ✅ | 摘要卡插在 `anchorIndex`（=coveredMessageCount）之后；头部徽章联动滚动高亮；截图 `admin-chat-inline-summary.png` |
| 5 | 天气类问题 502 修复 | ✅ | 根因：上游以 `continuation` 帧（user-location 审批）结束而非 [DONE]；新增 `_resumeContinuation`（token + 自动批准 approvals + responseId 复用一个 + 原 body 重发），400 时回退显式 `metadata.toolChoice={WebSearch:true}`；实测网关返回 **200** 且内容正确 |
| 6 | 日志翻页优化 | ✅ | 每页 20/50/100/200 可选 + 跳转页码 + 上一页/下一页；实测 173 条 / 9 页、跳转到第 3 页成功；截图 `admin-logs-pagination.png` |
| 7 | 日志 502 可诊断 | ✅ | 网关日志保留 `errorDetail`（eventIndex/reason）；新错误码 `upstream_client_tool_unsupported` 用于无法满足的 client-output 工具 |

自动化：`npm test` **353/353**（新增 `continuation.test.js`）、`build-check` **16/16**、`page-check` **22/22**；新 bundle `index-DgyvDdaa.js`（日志页修复后重新构建）。

## 2.14 v2.20 /v1/models 上下文与压缩字段（按文档实现）+ 真实上限测量

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | `/v1/models` 新字段 | ✅ | `context_window_chars=20000`、`max_input_chars=19500`、`input_char_limit=16000`、`max_output_tokens=4096`（`estimated:true`）、`compaction_supported`、`compaction_trigger`、`compaction_threshold_tokens`、`activation_target_pair_count`、`session_limit_behavior`；`/admin/api/models` 同步；`capabilities` 内同名字段 |
| 2 | `session_limit_behavior` | ✅ | gpt-6-luna=`new_chat`、gpt-5.4-mini=`summarize_and_continue`；规则=压缩白名单 → 摘要后继续，否则只能新会话（源码 `DUCKCHAT_ERROR_CONVERSATION_LIMIT`） |
| 3 | 超长输入错误映射 | ✅ | 上游 429/`context_length_exceeded` → **HTTP 413 `context_length_exceeded`**（此前误报 502 `upstream_error`）；实测 19,600 字符返回 413 |
| 4 | 真实测量脚本 | ✅ | `scripts/limit-probe-gateway.mjs`（走连接测试链路，含身份池/队列/压缩）与 `scripts/limit-probe.mjs`（直连协议层）；结果 JSON 在 `data/tmp/limit-gateway-*.json` |
| 5 | 单条输入上限实测 | ✅ | 中文：19,500 通过 / 19,900、20,000 被拒；**ASCII**：19,500 通过 / 19,600 被拒 → 按**字符**而非 token；因此 `max_input_chars=19500`、`context_window_chars=20000`（保守）；`input_char_limit=16000` 仅为 duck.ai 前端 UI 软限制 |
| 6 | 会话/压缩行为实测 | ✅ | gpt-6-luna 8 轮 / 24,286 字符全部 200，无压缩（未触顶）；gpt-5.4-mini 10 轮 / 30,164 字符，第 6、10 轮触发 `compacted` 后继续 → 验证 `summarize_and_continue` |
| 7 | 输出长度实测（下界） | ✅ | “尽量长写作”请求：gpt-6-luna **6,427 字符**、gpt-5.4-mini **4,335 字符**；无输出截断错误；`max_output_tokens=4096` 保留 estimated 标记 |

自动化：`npm test` **353/353**（模型字段断言更新）、`build-check` **16/16**、`page-check` **22/22**（新增 compaction/session_limit 契约）。
文档：`docs/CONTEXT-TOKENS.md`（方法 + 实测表）、`docs/MODEL-CATALOG-SOURCE.md`、`docs/API.md`、`AGENTS.md` §9。

## 2.15 v2.21 模型配置页 + 客户端压缩 + 入口检测修复

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 模型配置页（前端） | ✅ | `#/model-config`：每个模型可编辑上下文窗口 / 单条输入 / 输出上限，快捷预设「duck.ai 默认 / duck.ai 实测上限 / 自定义」，保存/重置/生效值展示；实测预设→保存→行内生效（8,192 自定义）→重置回默认，截图 `docs/screenshots/admin-model-config.png` |
| 2 | 模型配置 API | ✅ | `GET/PUT /admin/api/models/config`；校验未知模型/越界/字段关系（400 `invalid_model_override`）；写入 `config.models.overrides` 后 `/v1/models` 立即生效（实测 32000/30000/8192） |
| 3 | 会话上限 409（不自动压缩） | ✅ | 上游 `conversation_limit_reached` 直接返回 409 + hint（提示新建会话或 `POST /v1/compact`），不再 trim 重试；单测断言上游只调用 1 次 |
| 4 | 客户端压缩 API | ✅ | `POST /v1/compact` 实测真实上游 200：返回摘要（7 条覆盖 / 3 对 / 145 字）+ 保留最近 2 条消息 |
| 5 | 入口检测修复（429 unsupported entrypoint） | ✅（已修，长期观察） | 根因：`meta.stack` 发的是 Node `file:///…challenge.js` 帧；浏览器 stack 指向 `entry.duckai.<hash>.js`（抓包对照）。修复后解码确认 stack 为 `https://duck.ai/dist/duckai-dist/entry.duckai.965285ea…js:2:…`，`x-fe-signals` 非空；修复后连接测试 200。详见 `docs/PROTOCOL-ERRORS.md` §3.1.1 |
| 6 | 回归 | ✅ | `npm test` 全绿（新增 model-config / compact-api / entrypoint-meta 三组）、`build-check`、`page-check` |

## 2.16 v2.21 复核（协作团队实机验证 + 复核发现并修复 1 个缺陷）

团队状态：验证 / 协议层 / 网关后端 三名协作者均已正常启动并完成真实任务（模型解析为 `模型`，与 验收执行者 一致）。

| # | 复核项（协作者执行） | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 验证：全量验证矩阵 + spot-check（） | ✅ PASS | `npm test` 366/366、`build-check` 16/16、`page-check` 22/22；`models/config` 10 模型 defaults 20000/19500/4096；PUT 32000/30000/8192 生效→null 重置；`/v1/compact` 200 且 kept=2；三类非法输入均 400 `invalid_model_override`；写入 `docs/QA.md` §12 |
| 2 | 协议层：入口检测修复复核（） | ✅ PASS | 真实挑战 `meta.stack` = `Error\nat l (https://duck.ai/dist/duckai-dist/entry.duckai.965285ea….js:2:2151366)`，无 `file:///`/`node:internal`；`DUCKAI_NATIVE_STACK=1` 可复现旧行为；`x-fe-signals` 非空；近 2h upstream 28/28 全 200、0 次 429/unsupported entrypoint |
| 3 | 协议层：模型目录/压缩源码分析（） | ✅ 完成 | `docs/MODEL-CATALOG-SOURCE.md` §1.4/§1.5、`docs/CONTEXT-TOKENS.md` §E：模型元数据是前端常量（无 `/models` 端点）、真实字段含 `availableTo/inputCharLimit/inputImageSupport/supportedTools`、非压缩模型上限不自动新开会话 |
| 4 | 网关后端：后端契约复核（） | ⚠️ 15/16 PASS | 发现 **1 个真实缺陷**：`normalizeModelEntry()` 在上游只通过 `capabilities.maxOutputTokens` 给值时仍标 `estimated:true` |
| 5 | 缺陷修复 | ✅ 已修 | `src/openai/models.js:137-141`：仅当 raw 与 capabilities **都**缺 `maxOutputTokens` 才标估算；新增回归用例（`tests/openai-models.test.js`，总计 367/367）；`docs/ADMIN_API_V2.md` §25.2 校验表按实际实现更正（未知字段忽略、只给 input 不做关系校验、`{}` 等效默认、覆盖 output 置 estimated=false） |

修复后回归：`npm test` **367/367**、`build-check` **16/16**、`page-check` **22/22**（网关已重启加载修复）。

## 2.17 v2.22 每模型工具开关 + 不支持工具策略 + 目录刷新

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 模型配置页新增「工具」列 | ✅ | 只对 `supported:true` 的 tool 显示 Switch（gpt-6-luna 两个、claude-haiku 仅联网搜索、mistral 显示“上游不支持任何工具”且无开关）；不支持项仅列名不显示按钮 |
| 2 | 全局「不支持的 tool 报错」开关 | ✅ | 默认关闭=静默清理；开启后 400：`unsupported_tool`（function）/ `tool_not_supported`（模型不支持或被关闭）/ `tool_disabled`（服务端关闭）；实测开关切换 + 保存成功后配置落盘 `models.tools` |
| 3 | 每模型工具开关生效 | ✅ | 关闭 luna 的 `image_generation` → `/v1/models` 的 `tools` 仅剩 `web_search`，`tools_disabled=["image_generation"]`；请求 image_generation 默认被丢弃（200），strict 下 400 |
| 4 | 校验 | ✅ | 给 mistral 开 tool → 400「模型不支持 web_search（可选项：无）」；未知模型/未知 tool/非布尔均 400 |
| 5 | 刷新上游能力按钮 | ✅ | 头按钮 → `POST /admin/api/models/refresh`，页面显示「已刷新上游能力快照（时间）· 模型目录 10 个（内置静态表）· flags N 个」；截图 `admin-model-config-tools.png` |
| 6 | 模型目录来源澄清 | ✅ | 文档写明：静态内置表，无定时刷新；duck.ai 无 `/models` 端点，`/capabilities` 仅 flags/实验（启动 1 次 + 手动刷新按需） |
| 7 | 回归 | ✅ | `npm test` **373/373**（新增 5 例工具策略/刷新）、`build-check` 16/16、`page-check` 22/22 |

## 2.18 v2.23 模型配置交互重构（自动保存 / 单参数重置 / 危险卡片）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 「刷新上游能力」移入「模型覆盖配置」卡片 header 右侧 | ✅ | 页头不再有该按钮；卡片 header 右侧渲染 + 点击后显示快照信息条 |
| 2 | 去掉保存按钮，改为防抖自动保存 | ✅ | 改一个输入框 → 页头「修改后自动保存」→「已自动保存 · 02:56:03」，行内“生效”值同步为 25,000；无保存按钮 |
| 3 | 每个模型每个参数可单独重置 | ✅ | 输入框右侧 RotateCcw 按钮（未覆盖时禁用）；点击后清空该字段并自动保存，生效值回到默认 20,000 |
| 4 | 最底部新增危险卡片 + 完整重置 | ✅ | 「危险 / 高级操作」卡片：重置全部模型配置（二次确认）→ `POST /admin/api/models/config/reset` → 覆盖/工具/开关全部复位（实测 override=null、tools_enabled 恢复、drop_unsupported_tool=true） |
| 5 | 「不支持的工具如何处理」并入危险卡片 | ✅ | 独立卡片已删除；开关改名「静默清理不支持的 tools」，**默认开启**；开启=自动丢弃（观测 200），关闭=报错（观测 400 `unsupported_tool`） |
| 6 | 语义反转（后端） | ✅ | `config.models.tools.dropUnsupported`（默认 true）；`strictUnsupported` 已废弃（PUT 会 400 提示）；`/v1/models` 与 `models/config` 用 `drop_unsupported_tool` |
| 7 | 回归 | ✅ | `npm test` **374/374**（新增 reset 端点用例）、`build-check` 16/16、`page-check` 22/22；截图 `admin-model-config-danger.png` |

## 2.19 v2.24 日志下载 / 日志保留策略 / Token 消耗统计

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 日志下载（可选上游或面板日志） | ✅ | 页头「下载日志」下拉 6 项（上游/面板 × JSONL/CSV/JSON）；实测 CSV 下载 toast「已下载 上游日志：duckai-cpa-upstream-logs-….csv」，CSV 表头含 token 列；`GET /admin/api/logs/download` 三种格式均带 `Content-Disposition` |
| 2 | 日志按钮位置 | ✅ | 「下载日志」「清空日志」移入「请求日志」卡片 header 右侧（Tabs 左边），页头只留「刷新」；截图 `admin-logs-toolbar.png` |
| 3 | 危险卡片：日志最大存储条数 + 最大保留时间 | ✅ | 日志页底部「危险 / 高级操作」卡片；PUT 300/5 生效（`pruned` 生效、立即裁剪），非法值 400 `invalid_log_retention`；写入 `logging.maxEntries/maxAgeDays` |
| 4 | 概览 Token 消耗总览（分模型 / 全部） | ✅ | 新增卡片：总/输入/输出 tokens + 请求数 + 模型筛选下拉 + 「按模型」表；实测 gpt-6-luna 3 请求 53 tokens |
| 5 | Token 可追踪到具体身份的模型 | ✅ | 「按身份 × 模型」表：id_7e9beb2c（页面槽位 9）29 tokens / id_0946c74c（页面槽位 15）24 tokens；`GET /admin/api/usage?model=` 可过滤 |
| 6 | 持久化 + 不受清空日志影响 | ✅ | 累计写入 `data/usage.json`；单测断言清空上游日志后 total 不变 |
| 7 | 顺带修复：page-check 污染身份池 | ✅ | 原逻辑每次运行 `identities/generate` 后不删除，导致池从 10 涨到 20（满）→ 409；已改为 try/finally 强制删除 + 池满时 SKIP，并清理 17 个历史测试身份（池 20 → 3） |
| 8 | 回归 | ✅ | `npm test` **378/378**（新增 4 例）、`build-check` 16/16、`page-check` 22/22（连续两次运行池大小不变） |

## 2.20 v2.25 订阅「免复制 JWT」登录（源码分析 + 一键书签）

| # | 能力 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 订阅绑定流程源码分析 | ✅ | `docs/SUBSCRIPTION-LOGIN.md`：token 从 `GET https://quack.duckduckgo.com/api/auth/v2/token?...`（cookie 凭据，401=未登录）或 Electron 的 `/duckchat/v1/auth/token` 获取；登录走 PKCE（`/duckchat/v1/auth/authorize?code_challenge=` → cookie `ddg_auth_code_verifier` → `/auth/callback` → `/auth/token`），auth 请求 15s 超时、无轮询、token 请求并发合并 |
| 2 | 网关登录会话 | ✅ | `POST /admin/api/subscriptions/login-session` 生成 48-hex 会话（TTL 300s）+ `bookmarklet` + `captureUrl` + `relayUrl`；`GET/DELETE .../:id` 查询/取消 |
| 3 | 免复制捕获 | ✅ | 书签在 duck.ai 源内 `fetch` 取 token 并 POST `/capture`（无 admin token，CORS 白名单）；实测 200 + `Access-Control-Allow-Origin: https://duck.ai`，订阅入池、会话 `completed` |
| 4 | 错误路径 | ✅ | 未知会话 404、重复提交 409、非法 token 422 且会话 failed（单测 + 实机均验证） |
| 5 | 管理页 UI | ✅ | 订阅页新增「免复制 JWT 登录（推荐）」卡片：生成登录链接 → 步骤说明 → 复制书签脚本/会话链接 → 状态徽章「等待授权…」→ 2 秒轮询 → 自动变「已绑定」并刷新列表；截图 `admin-subscriptions-login.png` |
| 6 | 回归 | ✅ | `npm test` **383/383**（新增 5 例）、`build-check` 16/16、`page-check` 22/22 |

> ⚠️ 验证用**合成 JWT**（本项目 `parseSubscriptionToken` 不验签，只解析 claims）：当前 Chrome 未登录 DDG，
> 无法取真实 `access_token`。真实链路只差「用户在自己已登录的浏览器点一次书签」。

## 2.21 v2.26 免复制登录可用性修复（书签 / CSP / LNA）+ 真实 Pro 绑定

| # | 问题 | 修复 | 证据 |
| --- | --- | --- | --- |
| 1 | 地址栏粘贴 `javascript:` 变成搜索 | UI 改为「拖到书签栏 / 右键添加到书签」，并给出 Console 方式；黄色提示明确「不要粘贴到地址栏」 | 截图 `admin-subscriptions-login.png`（方式 A/B 引导） |
| 2 | 书签点击 `Failed to fetch` | 根因 duck.ai CSP `connect-src` 不含 duckduckgo.com → 脚本改用同源 `/duckchat/v1/auth/token` | 浏览器实测该端点 200、返回 `access_token` |
| 3 | 同源取到 token 后仍无法回传 | Chrome Local Network Access 拦截公网→127.0.0.1；脚本回退 `window.open` 打开管理台（顶层导航不受限），管理台同源 capture 并立即清除 URL 里的 token | 实测 `window.open` → 管理台自动绑定；capture 补 `Access-Control-Allow-Private-Network: true` |
| 4 | hash 路由把 `?sessionId=&token=` 重写掉 | `hash-route.ts` 仅在 hash 为空时补默认路由，不再重写带查询串的 hash | 管理台能读到 token 并提交 |
| 5 | 订阅显示「未验证 / 到期 —」 | capture 写入 `source=login, verified=true`；`normalizeTs` 支持 ISO 字符串 | 列表显示「Pro · 已验证 · token 到期 11/03 14:11:02」 |
| 6 | 真实 Pro 绑定 | ✅ | tier=pro、email=user@example.com、verified=true，会话 completed |
| 7 | 回归 | ✅ | `npm test` **386/386**、`build-check` 16/16、`page-check` 22/22 |

## 2.22 v2.27 订阅页布局调整 + 自刷新（refresh token）+ 删除身份需先解绑订阅

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 订阅页 header 的「刷新 / 新增订阅」移入订阅列表卡片 | ✅ | 页头不再有按钮；「订阅列表」卡片 header 右侧渲染两个按钮（`data-testid=subscription-refresh/subscription-add`） |
| 2 | 登录卡片按步骤重排 | ✅ | 步骤 1「打开 duck.ai」按钮 → 步骤 2 方式 A（拖书签 + 复制书签脚本）→ 步骤 3 方式 B（复制控制台脚本）→ 状态徽章 + 复制会话链接；截图 `admin-subscriptions-auto-refresh.png` |
| 3 | 订阅 token 自刷新 | ✅ | 源码证明 `ddg_auth_refresh_token`（30 天、HttpOnly）可换新 access token 并轮换；网关保存后每 5 分钟巡检、到期前 30 分钟自动续期 |
| 4 | 自刷新实测 | ✅ | 真实 Pro：`refreshed:true rotated:true tier:pro expiresAt 21:00:39Z refreshCount:3`；绑定身份后 `authExpiresAt` 同步更新 |
| 5 | 删除身份需先解绑订阅 | ✅ | `DELETE /admin/api/identities/:id` → 409 `identity_has_subscription`（含 subscriptionId/tier/hint）；前端弹窗「解绑订阅并删除」；加 `?force=true` 可解绑后删 |
| 6 | 回归 | ✅ | `npm test` **391/391**（新增 5 例续期/删除保护）、`build-check` 16/16、`page-check` 22/22 |
## 2.23 v2.28 订阅默认名 / 设置页布局与抖动 / duck.ai 提示词生成器

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 订阅默认名称改为绑定时间 | ✅ | capture 默认 `绑定 MM-DD HH:mm`（例：`绑定 11-03 13:26`），单测断言正则；实测新捕获的订阅名即时间 |
| 2 | 设置页 header 不再放按钮 | ✅ | 移除「重新加载 / 保存设置」，header 只显示标题与描述 |
| 3 | 设置页抖动（自动刷新） | ✅ | 根因：`overviewModels` 每 5s 新数组 → `load` 依赖变化 → `setLoading(true)`；改为不订阅 overview 后，11 秒内 `/config` 请求数 = 0（此前 3 次） |
| 4 | 保存下沉到各卡片 | ✅ | 队列/提示词/工具/日志四张卡片各有「保存」按钮，只提交自己的配置段；实测保存提示词成功且 `prompts.source=duckai` 落库 |
| 5 | 提示词按源码逻辑生成 | ✅ | `src/duck/prompt.js` 复刻 duck.ai「Customize responses」拼接顺序与原文；`src/duck/duckai-roles.json` 从 bundle 提取 24+6 个角色 |
| 6 | 默认来源为 duck.ai | ✅ | `prompts.source` 默认 `duckai`；设置页默认显示「duck.ai 默认（源码生成器）」；单测断言 `/admin/api/config` 默认值 |
| 7 | 模型与超时卡片迁移 | ✅ | 「设置」页删除该卡片；「模型配置」页新增「默认模型与超时」（默认模型/超时/允许付费模型，防抖自动保存，实测改 150000 后 `duck.timeoutMs=150000`） |
| 8 | 回归 | ✅ | `npm test` **399/399**（新增 8 例生成器/端点/配置）、`build-check` 16/16、`page-check` 22/22 |
## 2.24 v2.29 连接测试身份路由 + 模型配置限制列合并/推理等级

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 先请求再绑定身份（不再创建即绑定） | ✅ | `POST /admin/api/test/sessions` 返回 `identityId=null`；首个消息请求后回填（单测 + 实机） |
| 2 | 付费模型不再因绑定 free 身份而报错 | ✅ | 付费模型 `claude-opus-5-5` 首发 200，助手消息 `model=claude-opus-5-5`，会话身份自动改为订阅身份 `id_default` |
| 3 | 自动改绑 | ✅ | `routeDetailed({rebindOnSubscriptionMismatch:true})` 返回 `rebound:true`；单测覆盖「先绑 free → 付费请求 → 改绑订阅身份」 |
| 4 | 身份在请求后返回给前端 | ✅ | SSE `done` 带 `identityId/identityLabel`；连接测试页新会话发送后会话行出现「默认身份」徽章 |
| 5 | 模型配置三列合并为一列三行 | ✅ | 表头变为「限制（上下文 / 单条输入 / 输出）」，每行三段输入 + 重置 + 默认值；截图 `admin-model-config-limits-merged.png` |
| 6 | 显示可接受的推理等级 | ✅ | 新增「推理等级」列（`none/low`、`none/low/medium`；不支持时显示「不支持推理等级」），来自 `modelConfigPayload.reasoning_efforts` |
| 7 | 回归 | ✅ | `npm test` **401/401**（新增 2 例路由；更新 2 例旧契约）、`build-check` 16/16、`page-check` 22/22 |
## 2.25 v2.30 双池路由（只绑一次 + 切换模型改绑）+ 绑定缓存 TTL + 绑定分页

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 付费池 / free 池分离，请求前判断模型再路由 | ✅ | `_candidates()`：付费=仅订阅身份；free=未订阅优先（无则回退）。单测覆盖 |
| 2 | 只绑定一次 | ✅ | 同池重复请求返回 `rebound:false` 并复用绑定（单测断言）；`updatedAt` 刷新滑动 TTL |
| 3 | 中途切换模型才重新绑定 | ✅ | 实测：免费模型 → 分身 2（free 池）；切付费 → 默认身份（pro，`rebound:true`）；再切回免费 → 分身 2 |
| 4 | 绑定缓存 7 天自动清理 | ✅ | `pool.bindingTtlDays` 默认 7；启动/路由前/每 10 分钟清理；单测：8 天前绑定被移除，0=永不过期 |
| 5 | 天数可配置（身份池页） | ✅ | 新增「会话绑定缓存」卡片 + `GET/PUT /admin/api/identities/settings`；实测改成 3 天 → `config.pool.bindingTtlDays=3`，已恢复 7 |
| 6 | 会话绑定分页，默认 5 行 | ✅ | 身份池 → 会话绑定：每页 5 条、第 1/13 页、共 63 条（截图 `admin-identities-binding-pagination.png`） |
| 7 | 回归 | ✅ | `npm test` **405/405**（新增 4 例双池/TTL/设置）、`build-check` 16/16、`page-check` 22/22 |
## 2.26 v2.31 付费额度 / 会话多选删除 / SQLite 存储 / 会话历史页

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 找到额度 API 并显示进度 | ✅ | 源码定位 `GET /duckchat/v1/status` → `fixedCostWindowUsage.windows`；`GET /admin/api/identities/usage` 返回 |
| 2 | 付费身份显示每日/每周额度 | ✅ | 实测 `id_default`（Pro）：每日 35.2%、每周 5.0%（含重置时间），截图 `admin-identities-quota.png` |
| 3 | free 身份不可查则不显示 | ✅ | 匿名请求 status 无 `fixedCostWindowUsage`；接口返回 `supported:false, reason:free_identity`；页面不渲染 |
| 4 | 连接测试会话多选 + 批量删除 | ✅ | 复选框、全选、`POST /admin/api/test/sessions/bulk-delete`；实测勾选 2 个 → 对话框「批量删除 2 个会话？」，截图 `admin-chat-bulk-delete.png` |
| 5 | 列表数据改 SQLite | ✅ | `data/duckai.db`：identities/bindings/pool_meta/subscriptions/logs/usage_events/history；旧 JSON 首启自动导入 |
| 6 | 会话历史页（按身份折叠、时间倒序） | ✅ | `#/history`：身份分组折叠、组内按更新时间倒序、只读详情（系统上下文 + 按时间消息）；截图 `admin-history.png` |
| 7 | 会话保留策略（二选一：30 天未更新清理） | ✅ | `config.history.retentionDays`（默认 30，0=不清理），每 30 分钟清理；页面可改 |
| 8 | 真实会话入库 | ✅ | 连接测试真实调用后 `GET /admin/api/history` 出现 `id_bb9a73f7` 分组与消息 |
| 9 | 回归 | ✅ | `npm test` **409/409**（新增 4 例）、`build-check` 16/16、`page-check` 22/22 |
## 2.27 v2.32 free 身份额度耗尽 → 临时冷却 + 按需改绑

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 从源码找出 free 额度上限提示 | ✅ | `[LIMIT_ENTITY]` → `ERR_USER_LIMIT`（“maximum number of messages for one day … tomorrow”）；账号级 `[LIMIT_ACCOUNT]` → `ERR_ACCOUNT_LIMIT`；对话级 `[LIMIT_CONVERSATION]` 区分开 |
| 2 | 找到额度刷新时间 | ✅ | `[FIXED_COST_WINDOW_USAGE]` 的 `windows[].resetAt`（day = UTC 零点）；无窗口时 `pool.quotaCooldownMinutes` 兜底 |
| 3 | 刷新前临时禁用身份 | ✅ | `markCooldown` 写入 `cooldownUntil`，冷却身份不参与路由；实测「分身 1 冷却」时不参与新会话路由 |
| 4 | 已有会话不提前解绑 | ✅ | 实测：冷却期间手工绑定的 session 绑定保持 `id_0b68dfde` 不变 |
| 5 | 请求到来才改绑并持久化 | ✅ | 实测：绑定冷却身份的 session 发起请求 → 路由到 `id_bb9a73f7`，绑定同步持久化为新身份 |
| 6 | 未调用则保持原身份 | ✅ | 逻辑保证（无请求不触发改绑）；单测覆盖「冷却不清除绑定」 |
| 7 | 恢复后自动解除 | ✅ | `pruneCooldowns`（启动/路由前/每 10 分钟）清理过期冷却；也有手动 `DELETE /identities/:id/cooldown` |
| 8 | UI | ✅ | 身份池显示红色「额度冷却」徽章 + 到期时间 + 「解除冷却」按钮；截图 `admin-identities-cooldown.png` |
| 9 | 回归 | ✅ | `npm test` **413/413**（新增 4 例冷却/按需改绑/全冷却 429/API）、`build-check` 16/16、`page-check` 22/22 |
## 2.28 v2.33 v1 调用排查：单次上游调用 / 日志可追溯 / responses 写历史

| # | 问题 | 结论与修复 | 证据 |
| --- | --- | --- | --- |
| 1 | 为什么「调用了两次」 | 网关每条 HTTP 请求只调用一次上游（唯一 `callUpstream`）；连续实测 `/v1/responses` 非流式/流式/带 tools 均只产生 **1 条** upstream 日志。用户此前看到的两次是**两个不同的客户端请求**（相隔 7 秒、不同身份）。新增 `requestId` 便于区分 | 单测 `一次 /v1/responses 请求只产生一条 upstream 日志`；实测日志 |
| 2 | v1 会话没出现在会话历史 | 根因：`/v1/responses` 未接入历史记录（只有 chat/completions 有）。已为流式/非流式补上 | 实测两条 responses 请求均出现在历史，单测覆盖 |
| 3 | 日志显示 sessionId 与绑定身份 | 日志新增 `sessionKey` / `requestId`，页面「会话 / 身份」列展示 sessionKey + 身份 + requestId 前缀；连接测试日志用测试会话 id | 截图 `admin-logs-session-identity.png` |
| 4 | 回归 | ✅ | `npm test` **415/415**（新增 2 例）、`build-check` 16/16、`page-check` 22/22 |
## 2.29 v2.34 前端刷新按钮统一下沉到卡片（header 只放信息）

| # | 页面 | 调整 | 结果 |
| --- | --- | --- | --- |
| 1 | 全部页面 header | 右侧只保留 QueueStatusChips（执行中/排队/RPS/均等）；所有页面 `PageHeader.actions` 清空（仅模型配置保留“修改后自动保存”文字指示，不是按钮） | ✅ 静态检查 + 实机 7 个页面确认 |
| 2 | 概览 | 第一行新增「自动刷新」控制条：默认折叠显示当前间隔/更新时间，可展开选择 关闭/5s/10s/30s/60s + 手动刷新；间隔持久化到 localStorage | ✅ `data-testid=overview-refresh-bar/refresh-toggle/refresh-interval-*`；截图 `admin-overview-refresh-bar.png` |
| 3 | 默认身份 | 移除 header 刷新按钮（页面本身不提供整体刷新；设备列表刷新保留在其所属卡片内） | ✅ header 无按钮 |
| 4 | 身份池 | header 的 刷新/新建/批量生成/导入身份 全部移入「身份列表」卡片 header 右侧；「会话绑定」卡片新增刷新 | ✅ 截图 `admin-identities-header-refresh.png` |
| 5 | 会话历史 | 刷新移入「会话列表」卡片 header 右侧 | ✅ header 无按钮 |
| 6 | 日志 | 刷新移入「请求日志」卡片操作组（下载/清空 与 tab 之间） | ✅ 截图 `admin-logs-refresh-in-card.png` |
| 7 | 代理 | 刷新移入「代理配置」卡片 header 右侧 | ✅ header 无按钮 |
| 8 | API Key | 刷新 + 创建 Key 移入「Key 列表」卡片 header 右侧 | ✅ header 无按钮 |
| 9 | 回归 | ✅ | `npm test` **415/415**、`build-check` 16/16、`page-check` 22/22（实机 7 页逐一确认） |
## 2.30 v2.35 天气类问题 502 修复 + 图片 base64 / OpenAI 格式

| # | 问题 | 根因 / 修复 | 证据 |
| --- | --- | --- | --- |
| 1 | v1 与连接测试问「今天天气怎么样」报错 | 上游以 LocationPrompt 审批挂起（continuation）；网关显式 `metadata.toolChoice.WebSearch` 使流不可续传 → 409 `continuation-restart-required: incompatible` → 502。修复：不再注入 WebSearch toolChoice；continuation 按浏览器抓包重建（reasoning part/encryptedText、canUseApproxLocation、无 metadata/durableStream、复用 responseId 与滚动挑战）；失败时按浏览器语义重启一次 | v1 `/v1/chat/completions`（gpt-5.6-terra）**200** 返回天气+sources；连接测试 200；`npm test` 覆盖 continuation 契约 |
| 2 | 生图只返回思考内容和图片，格式不是 OpenAI | `/v1/images/generations` 返回 `data:[{b64_json,revised_prompt,format,mime_type}]`；`/v1/chat/completions` 的 `message.images` 改为 `{type:"image_url",image_url:{url:data URI},b64_json,format,mime_type}`（OpenRouter/LobeChat 约定），流式 `delta.images` 同构 | 实测 `/v1/images/generations` 200：b64 251KB/175KB、真实 JPEG；chat 生图 `message.images` 含 data:image/jpeg；单测 `tests/image-format-v235.test.js` |
| 3 | JPEG 被当成 PNG（MIME 错误） | duck.ai 实际返回 JPEG 但帧内 format 缺失/错误 → 新增 `src/duck/image-format.js`，按魔数探测 png/jpeg/webp/gif/avif/bmp，统一 format/MIME/data URI | 单测 + 实测 `format=jpeg`、`output_format=jpeg` |
| 4 | 回归 | ✅ | `npm test` **420/420**（新增 5 例：continuation 契约 + 图片格式），`build-check` 16/16，`page-check` 22/22 |
## 2.31 v2.36 定位开关 + 会话历史工具/图片展示

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 源码里的定位开关映射到网关设置 | ✅ | duck.ai `DUCKCHAT_ENABLE_APPROX_LOCATION` / 请求体 `canUseApproxLocation` → 新增 `tools.location`（默认 **false**），设置页「工具」卡片可开关 |
| 2 | 默认不允许定位 | ✅ | 默认请求 `canUseApproxLocation:null`；LocationPrompt 审批自动 `approved:false` + `canUseApproxLocation:false`；实测 v1 天气 **200**（模型反问城市），不再 502 |
| 3 | 定位可手动开启 | ✅ | 设置页开关保存后 `GET /admin/api/config` 显示 `tools.location:true`；关闭后恢复 false |
| 4 | 会话历史显示位置/生图工具调用 | ✅ | 历史记录写入 `toolCalls`（WebSearch/LocationPrompt/GenerateImage）；页面显示「位置调用 · 已拒绝」「图片生成 · 已完成」徽章，可展开参数/结果 |
| 5 | 会话历史显示生成图片 | ✅ | `images[]`（base64+format）写入 SQLite；页面以 data URI 回放（截图 `admin-history-tools-images.png`，naturalWidth=1122） |
| 6 | 回归 | ✅ | `npm test` **425/425**（新增 5 例：定位默认/API、历史 extras、v1 历史图片、continuation 拒绝定位）、`build-check` 16/16、`page-check` 22/22 |
## 2.32 v2.37 连接测试与会话历史共用消息组件（工具调用统一展示）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 两个页面使用同一个消息解析/展示组件 | ✅ | 新建/复用 `webapp/src/app/components/chat-message.tsx`：`ChatMessageBubble` + `ToolCallList`；连接测试原本已用，会话历史改为同一组件（只读，无重试按钮） |
| 2 | 两边显示效果类似 | ✅ | 用户右侧气泡 / 助手卡片 / 模型徽章 / 时间 / 思考折叠 / 来源列表 / 生成图片，均来自同一组件 |
| 3 | 都可显示工具调用 | ✅ | 后端新增 `normalizeToolCalls`（工具调用 + 审批决策 + 生成图片自动补 GenerateImage）；连接测试 assistantMessage 与会话历史记录都写入 `toolCalls`；前端统一渲染「位置调用 / 图片生成 / 联网搜索」徽章，可展开参数与结果 |
| 4 | 连接测试持久化工具调用 | ✅ | `sessions.normalizeMessage` 保留 `toolCalls`；实测测试会话 assistant 带 `GenerateImage`（参数含图片提示词）与 `LocationPrompt 已拒绝` |
| 5 | 实机 | ✅ | 连接测试：图片生成会话显示「图片生成」+图片；会话历史：同会话同款气泡 + 图片；天气历史显示「位置调用 · 已拒绝」 |
| 6 | 回归 | ✅ | `npm test` **426/426**（新增 normalizeToolCalls 单测）、`build-check` 16/16、`page-check` 22/22 |
## 2.33 v2.38 天气 418 修复：定位关闭时 `canUseApproxLocation` 必须是 false

| # | 问题 | 根因 / 修复 | 证据 |
| --- | --- | --- | --- |
| 1 | 询问「今天天气怎么样」偶发/持续 418（ERR_CHALLENGE） | 关闭定位时网关发 `canUseApproxLocation:null`（浏览器抓包关闭设置后是 **false**）→ 上游仍弹 LocationPrompt → 拒绝/续传路径在匿名档被判定异常返回 418。修复：关闭时初始请求发 `false`，不再触发定位询问 | 浏览器抓包 body 对比；`PROTOCOL-ERRORS.md` §8.4 |
| 2 | 关闭定位行为 | free 身份连续两次天气请求 **200**；连接测试天气 **200**，工具调用为 `WebSearch`（不再出现 LocationPrompt 拒绝） | v1 + 连接测试实测 |
| 3 | 开启定位行为 | 设置开关开启 → 初始发 null → 自动批准审批 → 付费模型天气 200 且带位置回答 | 实测后已恢复默认关闭 |
| 4 | 回归 | 426/426 全绿（更新 2 条断言）、build-check 16/16、page-check 22/22 | ✅ |
## 2.34 v2.39 自定义 tools：网关级 function calling + 外部工具

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 上游能否注册自定义 tool | ❌（源码/实测确认） | 请求体无 tools schema；`metadata.toolChoice` 未知工具被忽略；`supportedTools` 固定枚举；`x-duckai-client-tools` 仅 bridge 已知能力（实验开关默认 false） |
| 2 | 网关支持 OpenAI `tools[].function` | ✅ | 协议注入最后一条 user 消息 + 解析；client 模式返回 `tool_calls`/`finish_reason:"tool_calls"`；实测真实上游：`get_weather({"city":"北京"})` → tool_calls；回传 role:tool 后得到最终回答 |
| 3 | 外部工具（auto 模式） | ✅ | 外部工具 stdio/http 客户端 + mock server；实测 HTTP 外部工具：initialize→tools/list→tools/call→结果回填→最终回答（`18°C` 来自 外部工具数据） |
| 4 | 配置/管理页 | ✅ | `tools.functionCalling.*` / `tools.externalTools.*` 可 PUT；设置页新增函数调用开关、client/auto、外部工具 servers JSON（`settings-tool-function-calling` 等） |
| 5 | 限制 | 记录 | `/v1/responses` 暂未支持 function tools；tool 调用依赖模型遵循提示词（不遵循时按普通回答处理，不伪造 tool_calls） |
| 6 | 回归 | ✅ | `npm test` **435/435**（新增 function calling 4 例 + 外部工具 5 例）、`build-check` 16/16、`page-check` 22/22 |
## 2.35 v2.40 会话 ID 展示 / JSON 清理 / 生图后续会话修复 / client tools 调研

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 连接测试展示具体会话 session | ✅ | 选中会话 header 显示「会话 ID sess_xxx + 复制」；左侧会话列表每项显示完整 session id（`data-testid=active-session-id` / `session-id-<id>`） |
| 2 | 会话历史展示具体会话 session | ✅ | 详情 header 显示「会话 ID xxx + 复制」（history-session-id）；列表项显示 sessionKey（history-session-<histId>），无 X-Session-Id 的请求显示 `auto:<hash>` |
| 3 | SQLite 后不再生成多余 JSON | ✅ | identity-pool.json / subscriptions.json / logs.json / usage.json / stats.json / keys.json / testsessions.json / chat-summaries.json 全部停写；仅剩 config.json（配置）、identity.json（敏感身份）、pairing.json（恢复码） |
| 4 | 生图后继续会话 400 | ✅ 修复 | 根因：客户端 使用 `/v1/responses`，下一轮把上一轮 output 里的 `image_generation_call` item 原样放回 input，网关报 400 `Unsupported input item type "image_generation_call"`。现在接受并转成 assistant 占位文本（不含 base64） |
| 5 | 生图后空消息 | ✅ 修复 | `/v1/responses` 只有图片时补 `message` item + `output_text`「已生成 N 张图片（base64 位于 image_generation_call.result 字段）」；实测 round1 有文本、round2 继续对话 200 |
| 6 | client tools 调研 | ✅ | `docs/CLIENT-TOOLS-RESEARCH.md`：真正自定义 client tools 不可行（上游固定 supportedTools + loadUserSkill 固定契约，实验开关默认 false）；只能走网关 function calling + 外部工具（已实现） |
| 7 | 回归 | ✅ | `npm test` **438/438**、`build-check` 16/16、`page-check` 22/22（首次 compact 因上游 418 冷却失败，重跑通过） |
## 2.36 v2.42 移除自定义 tools（网关级 function calling + 外部工具）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 删除前端「函数调用」开关 / 执行模式 | ✅ | 设置 → 工具卡片仅保留 联网搜索 / 图片生成 / 允许定位 三个开关（截图 `admin-settings-tools-clean.png`） |
| 2 | 删除前端外部工具开关与 servers JSON | ✅ | `settings-tool-external*` / `settings-tool-function*` testid 均不存在 |
| 3 | 删除后端 function calling | ✅ | 删除 `src/openai/function-calling.js`；`models.js` 不再解析 `type:"function"`；`chat.js` 不再注入协议/返回 tool_calls；`role:"tool"` 返回 400 |
| 4 | 删除 外部工具 能力 | ✅ | 删除 `外部工具客户端`、`src/tools/`、index/server 的 外部工具 装配与 `ctx.externalTools` |
| 5 | 删除配置项 | ✅ | `tools.functionCalling.*` / `tools.externalTools.*` 从默认配置、可编辑路径、校验、重启路径、`data/config.json` 全部移除 |
| 6 | 保留内置 tools | ✅ | `tools.webSearch` / `tools.imageGeneration` / `tools.location` 与 `/v1` 的 web_search/image_generation 行为不变；function tool 默认静默丢弃、strict 400 `unsupported_tool` |
| 7 | 回归 | ✅ | `npm test` **429/429**（删除 9 个 function calling/外部工具 用例）、`build-check` 16/16、`page-check` 22/22 |
## 2.37 v2.42 测试离线化（不再调用真实 API）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 单测不得访问真实 duck.ai / duckduckgo.com | ✅ | 新增 `tests/helpers/no-external-network.js`：非 `127.0.0.1/localhost` 的 `fetch` 一律抛 `ERR_TEST_EXTERNAL_NETWORK_BLOCKED` 并记录；由 `tests/helpers/test-server.js` 导入即启用 |
| 2 | 需要上游成功/失败路径时用 mock | ✅ | 新增 `tests/offline-network-v242.test.js`：`verifySubscriptionOnline({ fetchImpl })` 成功/不可达、`detectSyncTransport({ fetchImpl })` available/blocked 全部用假 fetch |
| 3 | 全量测试无外网请求 | ✅ | `NODE_OPTIONS=--require ./recon-tmp/net-spy.cjs npm test`：429→434 用例全过；网络探针记录 **0** 条非本机请求（审计脚本仅本地使用，不提交） |
| 4 | 回归 | ✅ | `npm test` **434/434**、`build-check` 16/16、`page-check` 22/22 |
## 2.38 v2.44 客户端工具桥（Completions ↔ Responses）+ 图片上下文修复

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | tools 协议自动转换，无需白名单维护 | ✅ | 新增 `src/openai/tool-protocol.js`：两种 tools 形状归一化为 CanonicalTool；chat 输出 `tool_calls`、responses 输出 `function_call`；下一轮接受 `role:"tool"` / `function_call_output` |
| 2 | 真实上游工具调用 | ✅ | `gpt-5.6-terra` + `read_file`：chat 返回 `finish_reason:"tool_calls"`；回传 role:tool 后得到最终回答；responses 返回 `function_call` item（`read_file {"path":"package.json"}`） |
| 3 | 生图后继续对话图像丢失 | ✅ 修复 | 根因：v2.40 把 `image_generation_call` 转成文本占位；现在回放为真实 image part（挂下一轮 user）。上游只收 PNG/WebP，新增 `image-convert.js` 把 JPEG 转 PNG 并缩到 512px |
| 4 | 真实图像上下文验证 | ✅ | 生成深蓝海报 → 仅回放图片并问「主要是什么颜色」→ 返回「深海军蓝色」；图片编辑追问 200（修复前 502/400） |
| 5 | 配置/UI | ✅ | 设置 → 工具新增「客户端工具」开关（`settings-tool-client-tools`）；`tools.clientFunctionCalling.enabled` 默认 true 并已写入 `data/config.json` |
| 6 | 回归 | ✅ | `npm test` **447/447**、`build-check` 16/16、`page-check` 22/22 |
## 2.39 v2.45 工具协议稳定前缀（保证上游 prefix cache）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 会话增量/前缀稳定 | ✅ | 工具协议从“最后一条 user”改为“第一条 user”（`injectProtocolIntoFirstUser`）；历史消息不再因下一轮协议消失而改变 |
| 2 | 前缀逐字节一致 | ✅ | 新增测试：第二轮请求的 `messages[0..turn1.length)` 与第一轮 deepEqual；协议只出现一次 |
| 3 | 模型仍能调用工具 | ✅ | 真实上游 `gpt-5.6-terra`：协议在第一条 user 时，第二轮仍输出 `read_file` tool_call；回传 role:tool 后得到最终回答 |
| 4 | 不引入真实缓存依赖 | ✅ | `/v1/*` 仍无状态、发送完整历史；duck.ai 实测无跨请求上下文缓存（会话 A/B 数字记忆测试为“不知道”）；稳定前缀只是让上游 prefix cache 可复用 |
| 5 | 回归 | ✅ | `npm test` **448/448**、`build-check` 16/16、`page-check` 22/22 |
## 2.40 v2.47 服务端会话 + 精确 upstream 前缀（前缀 cache / 图片压缩）

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | Responses `previous_response_id` | ✅ | `responses` 表保存 canonical + 精确 upstream 前缀 + output；下一轮只发新 input 可重建完整历史 |
| 2 | Chat Completions 服务端会话 | ✅ | 显式 `X-Conversation-Mode: server` + `X-Session-Id`；完整历史前缀复用 / `X-Conversation-Delta: true` 只发新消息；冲突 409 |
| 3 | 精确前缀（图片压缩只一次） | ✅ | `upstream_json` 保存已注入协议/已压缩图片的 duckMessages；toolsHash/systemPrompt 不变时直接拼接，不重新处理旧消息 |
| 4 | 真实上游验证 | ✅ | Chat 会话：记住 24680 → 第二轮答 24680 → delta 第三轮答 24681；冲突 409；Responses 链：13579；图片链：回放后答“红色” |
| 5 | 存储/清理 | ✅ | 新表 `conversation_state`；`responses`/`conversation_state` 按 30 分钟清理过期记录；`store:false` 不保存 |
| 6 | 回归 | ✅ | `npm test` **456/456**、`build-check` 16/16、`page-check` 22/22 |
## 2.41 v2.48 提示词注入可观测 + 手动压缩工具轨迹

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 会话历史显示完整提示词注入 | ✅ | `history.injection_json` + 详情 `injection`（protocolText / firstUserContent / clientTools / chain）；历史详情页可展开查看 |
| 2 | 日志体现注入 | ✅ | upstream 日志字段 `clientTools/protocolInjected/upstreamMessageCount/conversationChain`；日志页显示工具协议徽章 |
| 3 | 上游请求调试视图 | ✅ | `GET /admin/api/history/:id/upstream` 返回真实 upstream messages；图片 base64 脱敏为 `[image data ...]` |
| 4 | 手动压缩保留工具轨迹 | ✅ | `/v1/compact` 的 `normalizeCompactMessages` 编码 `[tool_call]` / `[tool_result]`，图片标记 `[图片 xN]` |
| 5 | 回归 | ✅ | `npm test` **460/460**、`build-check` 16/16、`page-check` 22/22 |
## 2.42 v2.49 自动 PDF 上下文溢出 + tokenizer usage

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | Free 身份 PDF 能力 | ✅ | 匿名 Free + GPT-6 Luna：10 页/78k 字符、15 页内可读；50 页被拒（单文件 ≤15 页） |
| 2 | 单页/多页排版 | ✅ | 单页 10 万字符只解析前 250 行；改为 **250 行/页** 多页排版；15 页上限 |
| 3 | 自动 PDF 溢出 | ✅ | chat >20k 字符：历史转 PDF（含图片），当前 user + file part；真实上游回答 `ZEBRA-2468` |
| 4 | Responses 溢出 | ✅ | `/v1/responses` >20k 输入：历史转 PDF；真实上游回答 `RESP-9753` |
| 5 | tokenizer usage | ✅ | chat `prompt_tokens=29044`（含 PDF）；responses `input_tokens=29042`；`estimation:"tokenizer"` |
| 6 | 手动压缩保留 | ✅ | 自动压缩在 PDF 溢出路径跳过；`/v1/compact` 仍是真正摘要 |
| 7 | 回归 | ✅ | `npm test` **465/465**、build-check 16/16、page-check 22/22 |
| 8 | 图片嵌入 PDF | ✅ | 历史图片转 PDF 后真实上游回答「红色」；`createContextPdf` 单测包含 `/Subtype /Image` |
| 9 | 历史 PDF 展示 | ✅ | 溢出请求的历史记录只保存当前 user + PDF 元数据（不存 base64）；前端显示 `conversation-context.pdf · 2 页` chip；`ReadDocument` 显示「文档读取」 |
## 2.43 v2.50 双 PDF + 会话复用 + 手动压缩 PDF

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 两个 PDF 上传 | ✅ | 真实 Free 身份同时上传 client-tools.pdf + context PDF；模型读取 context 最后一页代码 TWO-PDF-CONTEXT-CODE-8899 |
| 2 | 工具说明单独 PDF | ✅ | client-tools.pdf 1 页（工具协议 + 读取全部页面说明）；context PDF 从第 1 页开始 |
| 3 | 同一会话复用 context PDF | ✅ | chat 第二轮复用同一 PDF；真实上游第二轮 usage prompt_tokens=7393（含 PDF）并回答 PDF-only 代码 REUSE3-8642 |
| 4 | Responses 复用 | ✅ | 单测：两轮 responses 的 context PDF b64 相同 |
| 5 | 手动压缩生成 PDF | ✅ | `/v1/compact` 返回 context_pdf 元数据并写入 context_pdfs |
| 6 | 历史样式/PDF chip | ✅ | PDF chip 在用户气泡内；历史去掉注入指令；双 PDF chip 均显示 |
| 7 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22 |
## 2.44 v2.51 PDF 文本弹窗

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 点击 PDF chip 显示文本 | ✅ | 用户气泡内 chip 点击后 Dialog 显示完整 PDF 文本（client-tools / context 均可） |
| 2 | 文本持久化 | ✅ | context_pdfs.text_content + history files[].text（≤200k，不存 base64）；复用 PDF 也保留文本 |
| 3 | 旧记录兼容 | ✅ | 旧记录无 text 时弹窗提示「未保存 PDF 文本」 |
| 4 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22 |
## 2.45 v2.52 稳定会话 + PDF 固定首条 user + 压缩可见

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 同一会话不分裂 | ✅ | 无 X-Session-Id 时用首条 user + 模型的稳定 auto key；两轮长会话历史只更新同一条 `auto:ac6aacde...` |
| 2 | PDF 固定在首条 user | ✅ | 第一轮 `只回复 OK` 带 conversation-context.pdf；第二轮新 user 无 PDF，PDF 未移动 |
| 3 | 压缩触发可见 | ✅ | 历史提示词注入面板显示 `上下文 PDF 复用 · 1 页` 徽章（contextPdf） |
| 4 | client-tools.pdf 文本 | ✅ | 新记录 tools PDF 有完整文本（449 字符）；旧记录无文本 |
| 5 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22 |
## 2.46 v2.53 工具协议迁移到 client-tools.pdf + 测试默认离线

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | PDF 模式不再把工具协议塞进 user 文本 | ✅ | >20k + read_file：真实上游返回 1 个 tool_call；firstUser 仅 171 字符（含 PDF 说明），不再有 9864 字符协议 |
| 2 | 工具协议在 client-tools.pdf | ✅ | client-tools.pdf 文本 468 字符；conversation-context.pdf 26421 字符 |
| 3 | 历史 protocolText 显示 PDF 用途 | ✅ | protocolKind=client-tools-pdf；protocolText 143 字符说明；完整工具协议在 PDF 弹窗 |
| 4 | 测试默认不请求上游 | ✅ | page-check 默认跳过 `/test/sessions/messages` 真实消息；需 `--allow-upstream` 才执行 |
| 5 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22（默认离线） |
## 2.47 v2.54 会话标识兼容 + 系统消息解析修复

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 压缩后保持同一 session | ✅ | 支持 `prompt_cache_key` / `x-conversation-id` / body conversation_id；真实 pc-test-9911 两轮长会话只更新同一历史记录 |
| 2 | 无标识时稳定 auto | ✅ | 首条 user + 模型哈希；两轮只更新一条 auto 历史 |
| 3 | 系统消息解析错误 | ✅ | history 跳过 system/developer；前端过滤；auto:14cd 不再出现巨大 system pill |
| 4 | 测试默认离线 | ✅ | page-check 默认跳过真实 `/test/sessions/messages`；469 单测离线通过 |
| 5 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22 |
## 2.48 v2.55 客户端工具始终生成 tools PDF + 会话标识

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 短请求也生成 client-tools.pdf | ✅ | session 01a 重发：无 context PDF 但生成 client-tools.pdf（1 页/468 字符），上游返回 tool_calls=1 |
| 2 | 不再注入 9,864 字符协议文本 | ✅ | 历史 protocolKind=client-tools-pdf，protocolText=143 字符 PDF 用途说明 |
| 3 | 工具 PDF 无 context 时说明正确 | ✅ | `includeContext=false`：说明“本次没有单独 context PDF，请阅读工具后调用” |
| 4 | 会话标识 | ✅ | 支持 X-Session-Id / conversation_id / prompt_cache_key；真实 pc-test 两轮同一历史 |
| 5 | 系统消息解析 | ✅ | history 跳过 system/developer，前端过滤；无巨大 compact pill |
| 6 | 回归 | ✅ | npm test 469/469、build-check 16/16、page-check 22/22 |
## 2.49 v2.56 手动压缩 canonical 状态 + PDF 重建（/73）

> 复审对象：客户端手动压缩 marker（`Another language model started to solve this problem`）链路。
> 新增测试：`tests/manual-compaction-pdf.test.js`（5 项）；全程 `MockDuckClient`，不访问真实 duck.ai。
> 命令：`node --test --test-isolation=none tests/manual-compaction-pdf.test.js` / `npm test`。

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 首轮长会话带 tools → client-tools.pdf + conversation-context.pdf | ✅ | 第 1 轮 26k 字符 + read_file：上游 messages 同时含两个 PDF；context PDF 文本包含首轮旧 user 唯一标记 |
| 2 | 第二轮旧历史 + marker + 新 user → 同一 session、双 PDF 挂 hot 第一条 user | ✅ | 同 `X-Session-Id` 第 2 轮：`files=[client-tools.pdf, conversation-context.pdf]` 均挂在第一条 user；context PDF 文本含旧 user + marker 摘要全文 |
| 3 | context PDF 包含压缩前内容，旧历史不进入 hot | ✅ | 上游消息正文无旧 user/旧 assistant；PDF `text` 含 `QA-OLD-BEFORE-MARKER`/marker 摘要；hot = marker + 新 user |
| 4 | 历史只保留压缩后视图（旧 user 不残留） | ✅ | `GET /admin/api/history/:id` messages = marker + 新 user + assistant；旧 user 不在任何用户/助手正文；`injection.compression.trigger=manual`、`coveredMessageCount>=2`、`injection.contextPdf` 元数据存在 |
| 5 | canonical 持久化（SQLite）且压缩前后 session 不变 | ✅ | `conversation_state` canonical 无旧 user；compression.summaryHash/contextPdfScope 存在；响应头 `X-Session-Id` 与历史 `sessionKey` 压缩前后相同 |
| 6 | 连续普通轮次复用 PDF，不重复生成 | ✅ | 第 3 轮普通消息：context PDF b64 与第 2 轮一致；`context_pdfs.updated_at` 不变；历史 `injection.contextPdf.reused=true` |
| 7 | 会话标识三组：X-Session-Id / conversation_id / prompt_cache_key | ✅ | 三组各自：首轮长会话生成 PDF；压缩轮响应头回写同一 key、历史 sessionKey 相同、旧 user 不残留（各 1 用例） |
| 8 | /v1/responses 同样支持 marker | ✅ | responses 两轮：双 PDF 挂第一条 user、hot 无旧 user、历史压缩视图、injection.compression.trigger=manual |
| 9 | 回归 | ✅ | `npm test` **474 / 474 PASS**（新增 5 项；此前 469） |

### 2.49.1 观察项

- 历史中的 context PDF 附件只保留元数据（filename/mimeType/pages/bytes/textChars），**不保存 PDF base64**；
  其 `files[].text` 仍含旧对话文本（供排查/查看），因此「旧 user 不残留」按**消息正文**判定：
  `messages.filter(role=user|assistant).content` 不含旧文本。若要求连 PDF 文本也不出现在历史 JSON，需要后续再收紧。
- marker 精确匹配大小写敏感子串；fixture 放在旧历史末尾的 user 摘要消息，符合 客户端 默认形状。
- 测试使用独立临时 dataDir + 自建 `responseStore`/`history`，运行后清理，不污染真实 data/。

## 2.50 v2.57 真正压缩：摘要 PDF + 自动溢出完整上下文对照（/75）

> 用户澄清后的语义：**20k 自动溢出**仍把完整旧上下文放进 context PDF；**真正压缩**
> （客户端 marker / `/v1/compact`）只把摘要放进 context PDF，旧完整 PDF 被同 scope 覆盖。
> 新增测试：`tests/summary-pdf-compaction.test.js`（3 项）；同时按新语义更新
> `tests/manual-compaction-pdf.test.js`（5 项）。全程 `MockDuckClient`，不访问真实 duck.ai。

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 压缩前：自动溢出 PDF 含完整旧上下文 | ✅ | >20k 无 marker：`context_pdfs.textContent` 含 `OLD-CONTEXT-UNIQUE` 与旧 assistant；双 PDF |
| 2 | 客户端 marker：PDF 只含摘要、旧 PDF 被覆盖 | ✅ | 同 session 压缩后同 scope `textContent` 含 `QA-SUMMARY-ONLY-UNIQUE`、**不含** OLD-CONTEXT-UNIQUE；`pdfB64` 变化、`updated_at` 更新 |
| 3 | hot/history 不含旧对话，也不把摘要当普通 user 文本 | ✅ | 上游 user/assistant 正文不含旧 user/旧 assistant/摘要；hot 仅 marker 之后消息；历史正文同样干净；PDF chip 的 `text` 为摘要（预期） |
| 4 | client-tools.pdf 仍在 + compression 元数据 | ✅ | 双 PDF 挂在 hot 第一条 user；`injection.compression.trigger=manual`、`summaryHash`、`coveredMessageCount>=2`、`protocolKind=client-tools-pdf` |
| 5 | 后续普通轮次复用摘要 PDF | ✅ | 第 3 轮 context PDF b64 与压缩后一致、`updated_at` 不变；文本仍只含摘要 |
| 6 | `/v1/compact`：摘要 PDF 只含 summary、覆盖旧完整 PDF | ✅ | 先自动溢出（旧完整 PDF）→ compact（mock summary）→ `textContent === SUMMARY_TEXT`、不含原始长 messages；`pdfB64` 变化；`conversation_state.compression.trigger=compact` |
| 7 | `/v1/compact` 后续同 session 复用 | ✅ | 后续 chat：挂载同一摘要 PDF（b64/updatedAt 不变），文本只含摘要 |
| 8 | 回归 | ✅ | `npm test` **477 / 477 PASS**（新增 3 项；原 474；同时修正 5 项旧语义断言） |

### 2.50.1 说明

- 历史 context PDF 的 `files[].text` 保留摘要全文（供 chip 弹窗查看），但 **messages 正文**不含旧 user/摘要；
- 真正压缩后同一 session 的 canonical/hot 只保留 marker 之后消息；旧完整上下文仅存在于压缩前的自动溢出 PDF（已被覆盖）；
- 自动溢出路径（>20k、无 marker）仍为完整上下文 PDF，本轮回归通过，未被真正压缩逻辑影响。

## 2.51 v2.58 图片-only 输出 + 跨轮图片上下文回归（/78）

> 复审对象：图片-only 响应（responses / chat）、跨轮占位文本回放、连续图片持久化。
> 新增测试：`tests/image-only-context-v258.test.js`（6 项）；全程 `MockDuckClient`，不访问真实 duck.ai。
> 回归：`npm test` **483 / 483 PASS**（此前 477，新增 6 项）。

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | responses 图片-only（非流式）：image_generation_call.result + 文本都在 | ✅ | output 同时含 `message` 与 `image_generation_call`（result=PNG base64）；`output_text` 非空；history assistant images 保留 |
| 2 | responses 图片-only（流式） | ✅ | SSE 含 `response.image_generation_call.in_progress/completed`、`response.output_item.added`、`response.completed`；completed output 有 image item |
| 3 | chat/completions 图片-only：message.images 真实 data URI + history images | ✅ | `message.images[0].image_url.url=data:image/png;base64,...` 且 b64_json 可解码；history assistant images 有记录 |
| 4 | 同 session 下一轮只回占位文本：上游仍带真实 image part | ✅ | 占位文本被替换「（上一轮生成的图片）」；`duck.calls.chat.messages` user.images 含 data URI（buildUpstreamMessages 生成 image part） |
| 5 | 跨轮 history 不把图片降级成普通文本 | ✅ | 修复前 history user 仅文字标记（已报 网关后端 修复 `recordHistoryOnLog`）；修复后 history user 消息保留 `images:[{b64,format}]` |
| 6 | 连续两轮图片不丢 | ✅ | 第 2 轮再生成 B；第 3 轮上游同时带 A（1×1）+ B（2×2）image part；history 保留两张 b64 |
| 7 | 全程离线 mock | ✅ | 无真实请求；测试网络护栏未触发 |

### 2.51.1 观察项

- 上游会对输入图片重新编码（PNG 尺寸/压缩可能变化），测试按**图片尺寸/像素**区分两张图而不是 base64 字面量；
- 占位文本识别规则：`已生成 N 张图片` 或 `base64 位于 image_generation_call.result`；
- `conversation_state.images_json` 去重最多 8 张；history 每消息最多 4 张。

## 2.52 v2.59 Authoritative session：canonical + client diff + append（/80）

> BREAKING：网关成为会话权威，客户端只给 session id + 新输入；旧历史只用于 diff。
> 新增测试：`tests/authoritative-session-v259.test.js`（6 项）；并更新 `tests/chat-session-v247.test.js`
> 的旧 409 断言（短历史=delta，完整冲突=新 code）。全程 `MockDuckClient`，离线。
> 回归：`npm test` **489 / 489 PASS**（此前 483，新增 6 项）。

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | chat 首轮 full 建 session；第二轮 full replay 只 append 新 user，不重复，assistant 写回 canonical | ✅ | 第二轮 upstream 前缀与第一轮逐字节相同；tail=assistant1+新 user；canonical users 无重复；`client_json`（state.client）已保存 |
| 2 | chat 第二轮只发最新 user → append，同一 session 不重建 | ✅ | upstream 含旧 Q1/A1 + 新 Q2；canonical users=[Q1,Q2] 无重复 |
| 3 | responses previous_response_id / 同 session delta/full → append 不重复 | ✅ | previous_id+新 input：第二轮前缀稳定；第三轮 full replay canonical users=[Q1,Q2,Q3] 无重复 |
| 4 | 冲突 → 409 `session_history_mismatch`；显式 fork 可重建 | ✅ | 同长冲突历史 409；`X-Session-Fork: true` → 200、epoch 递增、canonical 重建 |
| 5 | history 来自 canonical：旧消息/图片不丢，v2.58 图片占位恢复 | ✅ | 第二轮占位文本恢复真实 image part（user.images）；history 保留旧 user/assistant 与 image b64 |
| 6 | 普通轮次 upstream 前缀逐字节稳定 | ✅ | 第二轮 messages 前缀 deepEqual 第一轮（cache 前缀） |
| 7 | 旧 conversation_state 无 client_json 初始化不炸 | ✅ | 直接写入无 client_json 的旧行 → 请求 200；旧 canonical + 新 user append |
| 8 | 首轮响应回写 X-Session-Id / X-Session-Epoch | ✅ | 首轮 epoch=0（修复前缺失） |
| 9 | 回归 | ✅ | `npm test` **489 / 489 PASS**；旧 `chat-session-v247` 冲突用例按新语义更新 |

### 2.52.1 本轮发现并修复的问题

1. **图片占位在 authoritative diff/prefix-reuse 丢图**：chat diff 使用原始 body（未用 replay 结果）、prefix-reuse 的 tail 用 `normalizeChatMessages` 丢 images；已由 网关后端 修复（raw images 映射回 tail；responses 同步修）。
2. **首轮 X-Session-Epoch 缺失**：已修（首轮回写 0）。
3. **`/v1/compact` 后 conversation_state.compression 丢失**：`epoch` 列 NOT NULL，compact 传 null 导致 INSERT 失败被吞；已修（缺省 0 + MAX 保留）。

## 2.53 v2.62 x-vqd-hash-1 环境探针根因修复（偶发 418）

> 主题：duck.ai JSA 挑战随机 suite + 上游精确校验 `client_hashes`；旧 jsdom 扁平环境在
> page-state/layout suite 上必然算错 → 偶发 `418 ERR_CHALLENGE`。修复：仿真 duck.ai 页面
> （#jsa iframe + CSP meta + `__DDG_*` 全局 + 布局 shim + iframe 内 eval）。
> 详细分析：`docs/X-VQD-HASH-1-DEEP-ANALYSIS.md`；专项报告：`recon/2026-11-06/analysis/`。
> 新增测试：`tests/challenge-env.test.js`（4 项）；回归：`npm test` **493 / 493 PASS**（此前 489）。

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 还原挑战随机 suite 目录（42 个唯一实时样本） | ✅ | 4 类：`pxjzr`(JS_API, 11)、`h8jbt`(INNER_HTML, 12)、`q7klm`(LAYOUT, 12)、`vz95n`(PAGE_STATE_JSA, 7)；tag = `challenge_id` 后缀 |
| 2 | 证明上游在真实 chat 阶段精确校验 `client_hashes` | ✅ | 同一挑战：旧实现头 → `418 ERR_CHALLENGE`；仿真头 → `200`；`invalid-model` 探针只到 404 粗校验 |
| 3 | 量化旧实现失败率 | ✅ | 裸 jsdom 仅 23/42（55%）与真实 Chrome 指纹一致；layout=0/12、page-state=0/7 正确，即约 45% 请求必 418 |
| 4 | Chrome ground truth | ✅ | 真实 Chrome 156 隐藏 srcDoc iframe 执行 42 个原始载荷：仿真环境 **42/42** 逐字节一致 |
| 5 | 修复：页面仿真 + 布局 shim + iframe 内 eval | ✅ | `src/duck/challenge.js`（v2.62）：`JSA_PAGE_HTML`、`installLayoutShims`、`_createChallengeRealm`、`_evaluateChallenge`；`legacyChallengeEnv`/`DUCKAI_LEGACY_JSA_ENV=1` 可对照 |
| 6 | 真实上游 live 验证（修补后的 ChallengeManager） | ✅ | fresh `/status` 挑战 + 滚动挑战各一次真实 chat：**200 / 200**（`solves=2`、`solveErrors=0`、`envFallbacks=0`）；复测滚动挑战为 `q7klm` 布局 suite |
| 7 | 四类 suite 仿真头真实 chat | ✅ | generic / innerHtml / layout / pageState 全部 200（5/5）；修复前 layout/pageState 为 418 |
| 8 | 回归 | ✅ | `npm test` **493 / 493 PASS**（含新增 4 项：page-state、layout、legacy 对照） |

### 2.53.1 结论与后续

- **已验证**：偶发 418 主因是 `client_hashes` 环境指纹（page-state/layout suite），不是 challenge 链/TTL；修复后该类 418 消除。
- **已验证**：`meta.origin/stack/duration/debug` 当前部署下不被严格校验（真实 Chrome 页面带 `file:///` 脏栈仍 200）；`server_hashes` 随机 nonce 只需回显；`debug` 恒为 XOR(“{}”)。
- **待确认/后续**：未知第 5+ 类 suite（建议监控 `challengeRetries`/418 与 suite tag）；挑战签发时间 TTL、`/capabilities` 挑战跨链、continuation 头语义仍是状态机层面的放大器（见 `recon/2026-11-06/analysis/gateway-418-audit.md`）。
- **部署注意**：代码改动需重启网关（`node src/index.js`）后生效；旧运行实例仍使用旧挑战求解环境。


## 2.54 v2.63 残余 418 路径修复（continuation / 重试 / 归因 / 状态机健壮性）

> 主题：在 v2.62 环境探针修复之后，继续修 `gateway-418-audit.md` §11 列出的残余路径。
> 不改变「上游串行 / strictProtocol / 会话权威」等既有契约；新增 8 项离线回归。
> 回归：`npm test` **501 / 501 PASS**（此前 493，新增：`challenge-lifecycle-v262.test.js` 5、
> `summarize-retry-override.test.js` 2、`continuation.test.js` +1）。

| # | 修复 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | continuation 重发不再把响应头**原始挑战 base64** 当 `x-vqd-hash-1`；改为 `acquire()` 解出的**已解值**（浏览器抓包语义） | ✅ | `src/duck/index.js` `_resumeContinuation`；`tests/continuation.test.js` 断言 header=`solved-vqd` 且 ≠ raw |
| 2 | continuation 遇 418 自动 invalidate + 换新挑战重试一次；`continuationRetries` 计数 | ✅ | 新增 continuation 418 用例：3 次请求后成功、`continuationRetries=1` |
| 3 | `summarizeNative` 增加 418/429 重试（最多 3 次，每次重新 acquire），并记录 `summaryRetries` | ✅ | `tests/summarize-retry-override.test.js`；418 → 200 且 header 为已解值 |
| 4 | `overrideCode` 归因：`DuckError.overrideCode`、`stats.lastOverrideCode`、`stats.overrideCodes`（按 `code:type` 计数，health 可见） | ✅ | chat 持续 418（`d78d`）3 次尝试归因；summarize 418（`f741`）归因 |
| 5 | 挑战可观测性：`challenge.stats()` 增加 `lastChallengeSuite`（challenge_id 后缀）、`lastClientHashes`（明文环境指纹）、`envFallbacks`、`externalChallengeSkips`、`stalePendingDropped`、`versionRefreshes` | ✅ | `tests/challenge-lifecycle-v262.test.js` |
| 6 | 未求解滚动挑战增加 `pendingTtlMs`（默认 120s）：过旧则丢弃并重新 `/status`，避免发送已被上游视为过期的挑战 | ✅ | 同上（pendingTtlMs=20ms → stalePendingDropped=1、/status 重新请求） |
| 7 | 版本 tag/sha 缓存 TTL 30min→5min，并在求解前按需刷新首页（`meta.stack`/`__DDG_*` 防陈旧） | ✅ | 同上（versionTtlMs=5ms → 求解前重新抓首页） |
| 8 | `/capabilities` 等旁路挑战头改为 **idle-only 采纳**，不再覆盖进行中的滚动链（浏览器根本不消费该头） | ✅ | 同上（pending 期间采纳返回 false → externalChallengeSkips=1） |
| 9 | `x-fe-signals.end` 改为浏览器语义（相对 `start` 的毫秒差，而非 epoch+37） | ✅ | `buildFeSignals` 用例；真实上游 /status/chat 均接受 |

### 2.54.1 真实上游验证与 BLOCKED 记录

- v2.62 已真实验证：fresh `/status` 挑战 + 滚动挑战各一次 chat → **200/200**（滚动挑战恰为 `q7klm` 布局 suite）。
- v2.63 continuation 实机验证：`scripts` 侧匿名额度/出口 IP 触发上游 **`451 ERR_COUNTRY_NOT_SUPPORTED`** 软限流
  （手动同头请求也可复现；非代码回归）。修复的正确性由离线用例锁定：
  `tests/continuation.test.js` 断言续传 header 是**已解值**而非原始挑战、418 后续传重试成功。
  - BLOCKED 原因：上游临时软限流（451），与本次代码无关；复现命令
    `node 本地验证脚本/live-continuation-check.mjs`（额度恢复后可跑）。
- 剩余未修（设计级，需产品决策）：多身份并发 / admin 旁路 `/status`（`identity-pool` 每身份队列与 usage 轮询）、
  未知第 5+ 类 suite（已加 `lastChallengeSuite`/`lastClientHashes` 观测，出现新 overrideCode 即可发现）。

## 2.55 图片生成后继续回复的会话历史修复（v2.64）

> 问题：连接测试「图片-only」assistant 后继续发送下一条 user，连接测试页正确，但「会话历史」把下一条 user
> 拼接到生图请求后面，assistant 图片丢失。
>
> 根因：`buildConversation()` 只接受非空文本，跳过了 `content:'' + images` 的 assistant，导致历史 transcript
> 把两条 user 合并；同时 chat 的 `upstream_json` 没有保存生成图片，prefix-reuse 下一轮丢失图片。
>
> 回归：`npm test` **514 / 514 PASS**（新增 `sessions.test.js` 图片历史用例、`image-only-context-v258.test.js`
> 生图后继续回复用例）。

| # | 修复 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | `buildConversation()` 保留图片-only assistant（content 空但有 `images`），不再与相邻 user 合并 | ✅ | `tests/sessions.test.js` |
| 2 | 连接测试写入 history 时保留消息 images；历史详情/列表对 `sess_*` 优先使用 `test_sessions` 消息（兼容旧记录） | ✅ | `src/admin/routes/sessions.js`、`src/admin/routes/history.js` |
| 3 | chat 保存 `upstream_json` 的 assistant 快照附带生成图片，下一轮 prefix-reuse 由 `buildUpstreamMessages` 挂到新 user | ✅ | `tests/image-only-context-v258.test.js` 生图后继续回复 |
| 4 | 上游调试视图对 `b64` 字段脱敏 | ✅ | `tests/history-injection-v248.test.js` |
| 5 | 现有 `sess_bde98296aebf5a8d040cdf3f` 的旧 history 记录按 test session 重建（8 条消息，图片独立） | ✅ | 详情 API 实测：user → assistant(image) → user → assistant(image) |

## 2.56 windows 平台分支：Bun 单文件 exe（build + 实机验证）

> 分支：`windows`（2026-11-06）。目标：在 main 的 Node/Docker 分发之外，提供 Windows x64 单文件
> `duckai-cpa.exe`：`bun build --compile` 打包完整依赖图，`--asset` 内嵌 `web/`、`config/`、`package.json`；
> 双击启动即运行 `src/index.js`，数据默认写到 exe 同目录 `data/`。
> 构建机要求：Windows x64 + Node 24 + **Bun 1.4.4**（系统 bun 已从 1.3.14 升级到 1.4.4）。

### 2.56.1 改动清单

| 文件 | 说明 |
| --- | --- |
| `src/platform.js`（新增） | 编译态检测（`~BUN`/`$bunfs` 虚拟根）、`APP_ROOT`/`EXE_DIR`/`DEFAULT_DATA_BASE`；纯函数可单测 |
| `src/config.js` | `PROJECT_ROOT` 改为 `APP_ROOT`；`resolvePaths()` 数据目录基准改为 `DEFAULT_DATA_BASE`（编译时 = exe 目录） |
| `src/db.js` + `src/platform/sqlite-bun.js`（新增） | Bun 没有 `node:sqlite` → 回退 `bun:sqlite` 兼容层（exec/prepare/all/get/run/close、WAL、事务）；Node 24 仍走原生 `node:sqlite` |
| `src/duck/prompt.js` | `duckai-roles.json` 改为静态 JSON import（编译后 `new URL(..., import.meta.url)` 指向 exe，运行时读不到） |
| `scripts/build-exe.mjs`（新增） | Bun 定位/版本校验、web 产物检查、幂等 css-tree 补丁、`bun build --compile --trim --asset=…`、产物校验 |
| `package.json` | 新增 `build:exe` 脚本 |
| `.github/workflows/build-windows-exe.yml`（新增） | 手动 `workflow_dispatch`：windows-latest 构建并上传 artifact |
| `tests/platform-paths.test.js`（新增） | 编译态/源码态路径解析单测 |
| `scripts/verify-exe.mjs`（新增） | exe 端到端离线验证（HTTP 断言 + 重启持久化） |
| `docs/BINARY-BUILDS.md` / `docs/BINARY-VERIFICATION.md`（新增） | 构建与验证文档 |
| `README.md` / `AGENTS.md` | 新增 Option C / windows 分支说明 |

### 2.56.2 构建结果（已验证）

- `node scripts/build-exe.mjs --skip-web-build`：**exit 0**，bundle **1630 modules**，产物
  `dist/windows-x64/duckai-cpa.exe` = **148,663,808 字节（148.7 MB）**，compile 约 1.6–5.7s。
- exe 元数据：ProductName `DuckAI CPA`、CompanyName `duckai-cpa`、FileVersion/ProductVersion `0.1.0.0`。
- `--trim` 实测体积收益可忽略（与不开启相差约 0.5 KB），仍默认开启；`--skip-trim` 保留作排障。
- `BUN_BIN` 指向 1.3.14 会被正确拒绝（版本过低）；`--skip-trim` / `--no-assets` / `--outfile` 组合均验证通过。
- 构建前会自动把 `node_modules/css-tree/lib/{data-patch,version}.js` 的
  `createRequire(import.meta.url)` 改为静态 JSON import（幂等；Bun 打包后运行时无法解析原写法）。

### 2.56.3 验证矩阵（全部通过）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 全量单测 | `npm test` | **522 / 522 PASS**，exit 0 |
| 构建产物自检 | `node scripts/build-check.mjs` | **16 / 16 PASS** |
| 页面级检查（对编译 exe 网关） | `node scripts/page-check.mjs --base-url http://127.0.0.1:8787 --admin-token … --api-key …` | **22 / 22 PASS**（Sync 未配置 2 项 SKIP） |
| mock 冒烟 | `node scripts/smoke.js --mock --search` | **9 / 9 PASS** |
| exe 端到端（离线） | `node scripts/verify-exe.mjs --exe dist/windows-x64/duckai-cpa.exe --timeout 30000` | **8 / 8 PASS**（首次启动 + 重启持久化） |

`verify-exe` 覆盖：`/healthz` 200 且 `ok=true`、`/admin/` 返回内嵌 HTML 且引用 3 个 `/admin/assets/*`、
静态资源 200 + content-type、`/admin/api/overview`、`/v1/models`（20 个模型）、
数据目录生成 `config.json` + `duckai.db`、重启后 adminToken 与默认 API Key 保持一致。
exe 被复制到临时目录运行（不依赖仓库内 `src/`、`web/`、`config/`），证明单文件分发成立。

### 2.56.4 实机（浏览器）验证

- 外部工具 `真实浏览器` 打开 `http://127.0.0.1:8787/admin/?token=…`：
  概览页、设置页均正常渲染并加载真实管理 API 数据（队列配置、提示词、工具开关、日志级别），
  控制台**无 error/warn**；截图 `docs/assets/windows-exe-admin-overview.png`
  （本地另存 `docs/screenshots/windows-exe-admin-overview.png`）。
- 页面内嵌资源直接由 exe 的虚拟文件系统提供（`node:fs` 读取 `B:\~BUN\root\web\…` 成功）。
- 环境变量覆盖验证：`DUCKAI_CPA_PORT=18787` + `DUCKAI_CPA_DATA_DIR=<绝对路径>` 启动成功，
  数据写入指定目录；默认模式数据写在 exe 同目录 `data/`，重启复用同一 adminToken / 身份。

### 2.56.5 依赖运行验证（编译 exe 内）

编译一个 `--trim` 探针 exe，验证打包后主要依赖可用：`createContextPdf`/`createToolsPdf`
（pdf-lib + fontkit，含 Windows 系统中文字体）、`gpt-tokenizer`、`jpeg-js`、`pngjs`、`socks` 均输出正常。

### 2.56.6 已知限制 / BLOCKED

- **真实上游（直连）不可用**：本当前环境出口 IP 直接访问 `duck.ai` 返回 `451 ERR_COUNTRY_NOT_SUPPORTED`
  （与 v2.63 记录一致）；`/healthz` 在直连降级时为 `upstream.ok=false`（仍 200），
  `verify-exe` 按离线语义断言。**经本机 HTTP 代理（127.0.0.1:10808）的真实上游链路已在 §2.56.7 验证通过**
  （`/status` 200、chat 非流式/流式均 200）。
- **Fastify 弃用警告**：exe 默认 fastify 适配器在 Bun 下可正常服务，stderr 有一条
  `FSTDEP023 disableRequestLogging deprecated`（不影响功能）。
- 未做 Windows 图标、代码签名、arm64/32 位、Linux 交叉编译；SmartScreen/杀软误报已在文档说明。
- CI `build-windows-exe` 仅做了本地 YAML/PowerShell 语法校验，未在 GitHub 实际运行。

### 2.56.7 exe 内 HTTP 代理异常修复（Bun fetch proxy）

> 现象（用户反馈）：exe 启用 HTTP 代理 `127.0.0.1:10808` 后，管理后台「测试连接」失败、
> 出口 IP 获取失败，`/healthz` 上游异常（451 / challenge_fetch_failed），`/v1/chat/completions` 无法出网；
> **同一代理在 Node 源码模式下完全正常**。

- **根因**：Bun 运行时（含 `bun build --compile` exe）与 undici `ProxyAgent` 不兼容——
  CONNECT/TLS 行为不一致，表现为 `ECONNRESET` / `TimeoutError`（`undici.fetch(...,{dispatcher})`）；
  Node 24 无此问题。Bun 原生 `fetch(url,{proxy})` 实测正常：经同一代理访问
  `https://duck.ai/duckchat/v1/status` → 200、`https://api.ipify.org` → 200（exitIp `70.***.***.***`（脱敏展示））。
- **修复**（`src/duck/proxy.js`）：运行时检测 Bun（`globalThis.Bun.version`）；HTTP/HTTPS 代理在 Bun 下
  改用原生 fetch 的 `proxy` 选项（`fetch()` 与 `test()` 两条路径都切换），Node 源码模式保持 undici。
  Bun 下 http(s) 不再创建 `ProxyAgent`（`getDispatcher()` 返回 undefined），`active` 状态由原生 proxy 路径维持；
  SOCKS4/5 仍走 undici，Bun 下未验证可靠性（启动/更新时打 warn 提示改用 HTTP 代理）。
- **回归**：新增 `tests/proxy-bun-fetch.test.js`（5 用例：proxy URI 构造、fetch 走原生 proxy 且不带 dispatcher、
  noProxy/禁用直连、test() target + exit IP、显式 host/port 覆盖）；`proxy-manager` / `proxy-api` 25/25 全绿；
  全量 `npm test` **527 / 527 PASS**。
- **编译 exe 实测**（Bun 1.4.4、`127.0.0.1:10808` HTTP 代理）：
  - `POST /admin/api/proxy/test` → `{"ok":true,"status":200,"latencyMs":483,"exitIp":"70.***.***.***"（脱敏展示）}`；
  - `/healthz` → `upstream.ok=true`、`upstreamStatus:"0"`、`challengeOk=true`；
  - 真实 `/v1/chat/completions`：非流式 200（"proxy-ok"）、流式 200（SSE chunks 正常）；
  - 管理后台「代理」页测试连接通过（HTTP 200 / 延迟 696ms / 出口 IP `70.***.***.***`（脱敏展示）），
    截图 `docs/assets/windows-exe-proxy-fixed.png`；概览页「上游正常」截图更新
    `docs/assets/windows-exe-admin-overview.png`；
  - `page-check` 对修复后 exe **22/22 PASS**；`verify-exe` **8/8 PASS**；`npm test` **527/527 PASS**。
- **控制台**：exe 为控制台程序，双击后控制台窗口常驻前台（服务运行期间窗口保持，首次启动的
  adminToken/API Key 打印在该窗口）；本次演示实例也已在可见控制台窗口运行（pid 15464）。
  文档 `docs/BINARY-BUILDS.md` §5 / §7.1 已补充。

## 2.57 多平台二进制 + 极简 Docker 镜像（platform-binaries 分支）

> 分支：`platform-binaries`（基于 `windows` 分支，2026-11-06）。目标：把「Windows 单文件 exe」扩展为
> **Windows / Linux（glibc/musl、x64/arm64）/ macOS（x64/arm64）单文件二进制**，并验证
> **Alpine + musl 二进制的极简镜像**（无 Node.js / node_modules）方案。

### 2.57.1 改动清单

| 文件 | 说明 |
| --- | --- |
| `scripts/build-exe.mjs` | 多目标构建：`--target=bun-windows-x64 / bun-linux-x64 / bun-linux-arm64 / bun-linux-x64-musl / bun-linux-arm64-musl / bun-darwin-x64 / bun-darwin-arm64`；默认=构建机；产物校验文件头（PE/ELF/Mach-O）；自动生成 `RUN-README.txt`；跨平台构建警告 |
| `scripts/build-exe.mjs`（node_modules 补丁） | 新增：`css-tree/lib/data.js`（mdn-data 静态 JSON import）、`jsdom computed-style.js`（内联 default-stylesheet.css）、`jsdom XMLHttpRequest-impl.js`（同步 XHR worker 懒解析）。根因：Bun `--compile` 会把 CJS `__dirname`/`require.resolve` **固化为构建机绝对路径**，二进制换机器/换平台即 ENOENT |
| `src/openai/context-pdf.js` | CJK 字体候选新增 Alpine 路径 `/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc` |
| `package.json` | 新增 `build:bin` + `build:linux-x64(-musl)` / `build:linux-arm64` / `build:darwin-x64/-arm64` |
| `Dockerfile` / `docker-compose.yml`（新增） | 多阶段：Node 24 构建 web + 用官方 Bun 镜像交叉编译 musl 二进制 → Alpine 3.20 运行层（ca-certificates + libstdc++ + 二进制，无 Node/npm/node_modules） |
| `.github/workflows/build-binaries.yml`（新增） | 仅 workflow_dispatch：windows-latest / ubuntu-latest / macos-13 / macos-14 matrix，原生构建 + `verify-exe` 冒烟 + artifact |
| `.github/workflows/build-docker-image.yml`（新增） | 仅 workflow_dispatch：构建 `Dockerfile`、启动容器做 HTTP 冒烟、输镜像体积 |
| `.github/workflows/build-windows-exe.yml` | 删除（由 `build-binaries.yml` 取代） |
| `.dockerignore` | 允许 `webapp/`、`scripts/` 进入构建上下文（二进制镜像在容器内构建），排除 `dist/` |
| `docs/BINARY-BUILDS.md` / `docs/BINARY-VERIFICATION.md` | 由 Windows 专用文档扩展为多平台（含极简镜像、Bun `__dirname` 坑、排障） |
| `README.md` / `AGENTS.md` | Option C 改为多平台二进制 + 极简镜像；AGENTS §9.3 更新 |

### 2.57.2 构建结果（已在本机全部构建，格式已校验）

| target | 产物大小 | `file` 识别 |
| --- | --- | --- |
| `bun-windows-x64` | 148,691,968 字节 | PE32+ console x86-64 |
| `bun-linux-x64` | 142,543,024 字节 | ELF x86-64 / glibc |
| `bun-linux-arm64` | 142,593,016 字节 | ELF ARM aarch64 / glibc |
| `bun-linux-x64-musl` | 136,132,008 字节 | ELF x86-64 / musl |
| `bun-linux-arm64-musl` | 135,011,432 字节 | ELF ARM aarch64 / musl |
| `bun-darwin-x64` | 131,575,264 字节 | Mach-O 64-bit x86_64 |
| `bun-darwin-arm64` | 122,827,874 字节 | Mach-O 64-bit arm64 |

全部 `node scripts/build-exe.mjs --target=…` exit 0；每个目录都生成 `RUN-README.txt`。
**Bun `__dirname` 坑的验证**：临时把 `node_modules/jsdom/.../default-stylesheet.css` 与
`xhr-sync-worker.js` 移走后，Windows 二进制仍能启动并提供 `/healthz`、`/admin/`、`overview`、`/v1/models`
（证明已不依赖构建机路径；此前版本在别的机器会启动失败）。

### 2.57.3 运行验证矩阵

| 平台 | 方式 | 结果 |
| --- | --- | --- |
| Windows x64 | `node scripts/verify-exe.mjs --exe dist/windows-x64/duckai-cpa.exe` | **PASS 8/8**（healthz/admin/assets/overview/models/SQLite/重启持久化） |
| Linux x64 glibc | WSL Ubuntu 24.04 实机 bash 冒烟（dist/linux-x64） | **PASS 13/13** |
| Linux x64 musl | Alpine 3.20 minirootfs + ca-certificates + libstdc++ chroot（与 Dockerfile 运行层一致，dist/linux-x64-musl） | **PASS 10/10** |
| macOS x64/arm64、Linux arm64 | 仅本机构建 + 格式校验 | **BLOCKED**（本机无 macOS/arm64；由 `build-binaries.yml` 原生 runner 覆盖，CI 未在本机实际运行） |

- 全量 `npm test`：**527 / 527 PASS**（Node 24；含 jsdom/css-tree 补丁后的 web/jsdom 用例）。
- `node scripts/build-check.mjs`：**16 / 16 PASS**。
- 极简镜像的「运行层」用 Alpine chroot 等价验证（ca-certificates + libstdc++ + musl 二进制），
  未用 Docker 实跑（本机未安装 Docker）。

### 2.57.4 极简 Docker 镜像分析（回答「能否用最精简镜像+二进制」）

- **可以，已提供 `Dockerfile`**：构建阶段生成 `bun-linux-x64-musl` 二进制；运行阶段
  `alpine:3.20` + `ca-certificates` + `libstdc++` + 单文件二进制，**没有 Node.js / npm / node_modules**。
- **尺寸下限由 Bun 运行时决定**：musl 二进制 136.1 MB（gzip -9 后 51.6 MB）；
  Alpine 运行层（含证书/libstdc++，不含 CJK 字体）约 15.8 MB 未压缩。
  估算镜像 **未压缩 ≈ 152 MB、压缩后 ≈ 56–58 MB**（Docker layer 压缩）；比 Node 镜像少掉
  Node 运行时与依赖树，但不可能做到几 MB。
- 可选：`--build-arg INSTALL_CJK_FONTS=true` 安装 `font-wqy-zenhei`（+16 MB），供上下文 PDF 中文渲染；
  默认关闭以保持最小（`src/openai/context-pdf.js` 已加入 Alpine 字体路径）。
- **BLOCKED**：本机无 Docker，`Dockerfile` 未实际 `docker build/run`；已用 Alpine chroot
  等价验证运行层，并提供 `build-docker-image.yml` 手动 CI（构建 + 容器 HTTP 冒烟 + 体积输出），
  但该 CI 未在本机 GitHub 上实际运行。

### 2.57.5 已知限制

- macOS 产物未签名/未公证：首次运行可能被 Gatekeeper 拦截（右键打开或 `xattr -d com.apple.quarantine`）。
- Windows 产物未签名：SmartScreen 可能提示。
- 交叉编译产物无法在构建机运行；Bun 会下载目标运行时（本机可能在仓库根生成 `.bun-cache/`，已忽略，可删）。
- SOCKS 代理在 Bun 下仍未验证（HTTP/HTTPS 代理已修复并验证，见 §2.56.7）。
- Docker 镜像未做多架构 manifest / 镜像签名；arm64 镜像可基于 `bun-linux-arm64-musl` 自行构建。

## 2.58 部署选项收敛：A=Docker 极简镜像 / B=直接运行二进制（旧镜像与 C 下线）

> 2026-11-06，`platform-binaries` 分支。用户要求：A 用 Docker + Compose 跑极简镜像；B 直接运行二进制；
> 不再保留 C；此前的 Node 镜像/发布包不再构建。

### 2.58.1 调整后的推荐方式

| 选项 | 内容 |
| --- | --- |
| **A（推荐）** | `Dockerfile`（多阶段，Alpine + musl 二进制）+ `docker-compose.yml`；`docker compose up -d --build`。可选 GHCR 预构建：`docker-compose.ghcr.yml`（同一极简镜像的发布产物） |
| **B** | 单文件二进制（Windows/Linux/macOS，glibc/musl，x64/arm64）；构建见 §2.57，直接运行 |
| ~~C~~ | 已删除（不再提供编译发布包/其它入口） |

### 2.58.2 删除/替换的文件与流水线

- 删除：旧的 Node 版 `Dockerfile`（同名的新极简 Dockerfile 已替换）、`Dockerfile.release`、旧 `docker-compose.yml`（Node 镜像）、
  旧 `docker-compose.ghcr.yml` 内容；`duckai-cpa-release.tar.gz` 发布链。
- 删除 workflows：`build.yml`（Node release artifact）、`publish-github-release.yml`、
  `reusable-github-release.yml`、旧 `publish-docker-image.yml`、`reusable-docker-image.yml`。
- 新增/替换：
  - `Dockerfile` = 极简镜像（Node 构建阶段 + Alpine 运行阶段）；
  - `docker-compose.yml` = 本地构建并运行极简镜像（`/data` 卷、UID 10001、healthcheck）；
  - `docker-compose.ghcr.yml` = 预构建极简镜像（GHCR）；
  - `.github/workflows/build-docker-image.yml` = 手动构建 + 容器 HTTP 冒烟 + 体积输出；
  - `.github/workflows/publish-docker-image.yml` = 手动发布极简镜像到 GHCR（唯一镜像发布入口）；
  - `.github/workflows/build-binaries.yml` = 多平台二进制构建（Windows/Linux/macOS 原生 runner）。
- 旧的 Node 镜像**不再生成**；已推送到 GHCR 的历史镜像/版本需要用户在 registry 手动删除
  （本工作区无法访问用户的 GHCR 设置）。发布新的极简镜像时用相同 tag（含 `:latest`）即可替换旧 tag 指向。

### 2.58.3 验证

| 检查 | 结果 |
| --- | --- |
| 全量单测 `npm test` | **527 / 527 PASS**（本次仅部署/文档调整，无 src 改动） |
| `node scripts/build-check.mjs` | **16 / 16 PASS** |
| workflow / compose YAML 语法 | 用 `Bun.YAML.parse` 解析全部 `.github/workflows/*.yml`、`docker-compose*.yml` 通过（见执行记录） |
| 极简镜像运行层 | 已在 §2.57.3 用 Alpine 3.20 chroot（ca-certificates + libstdc++ + musl 二进制）验证 **10/10 PASS** |
| `docker compose up -d --build` | **BLOCKED**：本机未安装 Docker，无法在本机实际构建/启动容器；`.github/workflows/build-docker-image.yml` 与 `publish-docker-image.yml` 可在有 Docker 的环境执行 |

### 2.58.4 已知注意事项

- GHCR 发布镜像平台为 `linux/amd64`；arm64 用户可用 `bun-linux-arm64-musl` 自行构建镜像或扩展 workflow。
- 极简镜像未安装 CJK 字体；需要上下文 PDF 中文时
  `INSTALL_CJK_FONTS=true docker compose build && docker compose up -d`（+16 MB）。
- 旧 Node 部署文档/命令已从 README 删除；`npm start` 仍可用于本地源码开发/测试（不属于对外部署选项）。
- 预构建镜像需要先手动运行 `publish-docker-image`，否则 `docker-compose.ghcr.yml` 的 `latest` 可能仍指向旧镜像。

## 2.59 Quick Start 改为「运行预构建产物」+ 二进制 Release 流水线（2026-11-06）

> 用户要求：README Quick Start 不写构建步骤，而是直接运行编译好的结果；A = 直接用 GHCR 镜像
> （推荐 compose，并补充 `docker run` 内联命令）；B = 跳到 latest release 页面自行下载二进制；
> 不再有 C。

### 2.59.1 README Quick Start 调整

- **Requirements**：A = Docker + Docker Compose（GHCR 预构建极简镜像，无需源码构建）；
  B = 目标机无需任何运行时，去 latest release 下载二进制。
- **Option A（推荐）**：`ghcr.io/landminehq/duckai-cpa:latest` + 内联 compose YAML
  （`docker compose up -d`），并补充等价的 `docker run` 内联命令；说明 `/data` 卷、UID 10001、
  `:latest`/`:version` tag、镜像大小、GHCR 未发布时的提示；CJK PDF 需本地构建（开发者）。
- **Option B**：直接链接 <https://github.com/LandmineHQ/duckai-cpa/releases/latest>，给出 7 个平台
  资产名（`duckai-cpa-windows-x64.zip`、`duckai-cpa-linux-x64.tar.gz`、
  `duckai-cpa-linux-x64-musl.tar.gz`、`duckai-cpa-linux-arm64{,-musl}.tar.gz`、
  `duckai-cpa-darwin-x64/arm64.tar.gz`）与解压/运行说明；不再写构建命令。
- 构建命令移到开发者文档 `docs/BINARY-BUILDS.md`；README 的 Publishing 小节拆成
  「Container image（publish-docker-image）」与「Binaries（publish-binaries）」两部分。

### 2.59.2 新增二进制发布流水线

`.github/workflows/publish-binaries.yml`（仅 `workflow_dispatch`）：

- matrix 原生构建：windows-x64、linux-x64、linux-x64-musl、linux-arm64、linux-arm64-musl、
  darwin-x64（macos-13）、darwin-arm64（macos-14）；
- 打包：Windows → `Compress-Archive` 生成 `.zip`；Linux/macOS → `tar -czf` 生成 `.tar.gz`
  （均包含二进制 + `RUN-README.txt`）；
- release job：下载所有 artifact，`gh release create`（不存在时）或 `gh release upload --clobber`
  （已存在时），版本号校验、可选 `prerelease`；非 prerelease 发布即成为 `/releases/latest`；
- 权限：`contents: write`；与旧的 GitHub Release 流水线不同，此流水线只发布**二进制资产**，不发布 Node 包。

### 2.59.3 验证

| 检查 | 结果 |
| --- | --- |
| `Bun.YAML.parse` 解析全部 workflows（含新增 publish-binaries） | **OK** |
| `node scripts/build-check.mjs` | **16 / 16 PASS** |
| `npm test` | 本轮仅 README/workflows/文档变更，未改 src；沿用上一轮 **527 / 527 PASS** |
| 实际发布 GHCR 镜像 / GitHub Release | **BLOCKED**：本机无 Docker、无 GHCR 凭据、未在 GitHub Actions 实跑；workflow 需在 GitHub 手动触发 |
| Release 资产是否已存在 | **待确认**：历史 release（如 0.1.0-beta.*）在本轮之前没有二进制资产；需先运行 `publish-binaries` 生成，README Option B 的 latest 下载才会有内容 |

### 2.59.4 注意事项

- README Option A 依赖 GHCR 的 `:latest`；在运行 `publish-docker-image` 之前，该 tag 可能仍指向旧 Node 镜像，
  需先发布新的极简镜像（`also_latest: true`）。
- `publish-binaries` 产出的资产名固定（不包含版本号），同一 release 内唯一；不同 release 之间可复用同名资产。
- 推送镜像/发布 release 均需仓库权限；本工作区未执行任何 push/发布操作。

## 2.60 修复 CI：使用正确的 GitHub-hosted runner 标签（macOS 14 已退役）

> 用户反馈触发二进制 workflow 时报
> `The configuration 'macos-14-arm64-us-default' is not supported`。
> 根因：GitHub Actions 的 **macOS 14 镜像已于 2026-11-02 退役**（macOS 13 更早已不可用）；
> workflow 里的 `runs-on: macos-13` / `macos-14` 已不是有效标签。GitHub 后端把 `macos-14`
> 解析到已退役的 arm64 配置 `macos-14-arm64-us-default`，于是报 “configuration ... is not supported”。
> 依据：<https://github.com/actions/runner-images> README（2026-11-06 抓取）的 Available Images 表。

### 2.60.1 正确标签（2026-11-06）

| 平台 | 正确 runner 标签 |
| --- | --- |
| Windows x64 | `windows-latest` / `windows-2025` / `windows-2022` |
| Linux x64 | `ubuntu-latest` / `ubuntu-24.04` |
| Linux arm64 | `ubuntu-24.04-arm` / `ubuntu-22.04-arm` |
| macOS 15 arm64 | `macos-15`（或 `macos-15-xlarge`） |
| macOS 15 x64 | `macos-15-intel`（或 `macos-15-large`） |
| macOS 26 arm64 | `macos-latest` / `macos-26` |
| macOS 26 x64 | `macos-26-intel` / `macos-latest-large` / `macos-26-large` |

> `macos-13`、`macos-14` 已退役，不要再使用。

### 2.60.2 调整（恢复各平台原生构建，不交叉编译）

- `.github/workflows/build-binaries.yml`：
  - `windows-x64` → `windows-latest`；
  - `linux-x64`、`linux-x64-musl` → `ubuntu-latest`；
  - `linux-arm64`、`linux-arm64-musl` → `ubuntu-24.04-arm`；
  - `darwin-x64` → `macos-15-intel`；`darwin-arm64` → `macos-15`；
  - 原生可运行目标（windows/linux-x64/linux-arm64/darwin-x64/darwin-arm64）恢复 `verify-exe.mjs` HTTP 冒烟；
    musl 目标仍跳过冒烟（glibc runner 不能跑 musl），但构建脚本校验 PE/ELF/Mach-O 文件头；
  - 原本的 `file` 格式检查改为 Node 读取 magic 字节（Git Bash 环境不一定有 `file`）。
- `.github/workflows/publish-binaries.yml`：matrix 使用同一组正确标签（`ubuntu-24.04-arm` /
  `macos-15-intel` / `macos-15`），打包/发布逻辑不变。
- 文档 `docs/BINARY-BUILDS.md` §3.3 更新 runner 矩阵与标签说明。

### 2.60.3 验证

| 检查 | 结果 |
| --- | --- |
| 两个 workflow YAML 语法（Bun.YAML.parse） | **OK** |
| runner 标签有效性 | 已按 actions/runner-images README 核对（macOS 14 退役公告；macOS 15/26、ubuntu-24.04-arm 均有效） |
| 多平台二进制本机构建 | 全部 7 个目标已在本机交叉验证通过（§2.57.2）；原生 runner 上仅需编译本平台 |
| GitHub Actions 实跑 | **BLOCKED**：本环境无法触发/观察仓库的 GitHub Actions |
| macOS/arm64 运行时冒烟 | 本次改为由 CI 原生 runner 执行（未在本地运行，BLOCKED） |

### 2.60.4 注意事项

- 如果仓库所在组织对 macOS arm64 标准 runner 有访问限制（私有仓库可能只提供 Intel），
  可把 `darwin-arm64` 改用 `macos-15-xlarge`（larger runner，需相应套餐）或保留交叉编译回退；
  当前默认按公开 runner 的标签配置。
- `macos-latest` 会随 GitHub 迁移到最新 macOS（当前指向 arm64）；需要可复现时固定 `macos-15`。
- 日志里若仍出现 `macos-14-arm64-us-default`，说明 workflow 文件还未更新到本提交或使用了缓存定义。

## 2.61 Release 页面自动生成「各系统下载表格」（含 draft 支持）

> 用户要求：GitHub Release（draft）页面里放一个表格，填写各系统对应文件的下载链接。

### 2.61.1 实现

`.github/workflows/publish-binaries.yml` 的 release job 现在会先根据 `version` 生成
`release-body.md`，再以 `--notes-file` 写入 Release 描述，内容包括：

- **Downloads 表格**：7 个平台 → 对应资产的直接下载链接
  `https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`：
  Windows x64、Linux x64 glibc/musl、Linux arm64 glibc/musl、macOS Intel / Apple Silicon；
- Quick start（解压/运行/数据目录/管理台地址/未签名提示）；
- Docker 指引与 `docs/BINARY-BUILDS.md` 链接。

新增 workflow 输入 **`draft`**（默认 false）：

- `draft: true` → `gh release create --draft`，release 为草稿，人工检查描述/资产后再在 GitHub 上 Publish；
- 已存在 release → 先 `upload --clobber` 覆盖资产，再用 `gh release edit --notes-file` 更新下载表格；
  `draft: true` 时同时执行 `gh release edit --draft`；
- 非 draft、非 prerelease 的 release 才会进入 `/releases/latest`。

### 2.61.2 验证

| 检查 | 结果 |
| --- | --- |
| workflow YAML 语法（Bun.YAML.parse） | **OK** |
| Release body 表格链接格式 | 按 GitHub Release 资产直链规则生成（`/releases/download/<tag>/<asset>`） |
| GitHub Actions 实跑 / draft 页面渲染 | **BLOCKED**：本环境无法触发 GitHub Actions，需在仓库里手动跑一次 `publish-binaries` 验证页面效果 |

### 2.61.3 备注

- draft release 的资产在发布前不可下载（GitHub 行为），因此 `draft: true` 时 `/releases/latest` 也不会包含它；
- 表格中的链接使用 release tag（`version` 输入），与资产名固定组合；重新发布同 tag 时链接保持不变；
- 如果想保留 GitHub 自动生成的 release notes，可在页面「Edit」里把自动 notes 追加到表格之后。

## 2.62 修复 Release 发布失败（gh release 流程加固 + 错误定位）

> 用户反馈：编译全部通过，但 `publish-binaries` 的发布步骤报错（日志只看到 `Run set -euo pipefail` 开头）。
> 由于缺少后续错误行，本次先加固所有常见失败点，并让失败日志可直接定位。

### 2.62.1 发布步骤加固

`.github/workflows/publish-binaries.yml` 的 `Create or update release`：

- **改用 GitHub API 判断 release 是否存在**（`GET /releases/tags/<tag>`），可识别 draft；
  原实现用 `gh release view`，在某些情况下找不到 draft，随后 `gh release create` 会报
  “release already exists”。
- **tag 已存在**时使用 `gh release create --verify-tag`（不再传 `--target`）；tag 不存在时才用
  `--target "$GITHUB_SHA"`，避免 “tag already exists / target” 类错误。
- **创建失败自动回退**：`gh release create` 失败时打印 warning，并按“已存在 release”方式
  `gh release upload --clobber` + `gh release edit --notes-file`（覆盖资产 + 更新下载表格）。
- 已存在的 release 不再尝试 `--draft` 回退（GitHub 不允许把已发布 release 改回 draft），只打印 warning。
- 新 release 仍按输入 `draft`/`prerelease` 创建。
- 最终展示改用 `gh api .../releases/tags/<tag>`（同时显示 draft/prerelease/assets）。
- **开启 `set -eux`**：日志会逐条打印执行的 gh/git 命令，失败时一眼能看出是哪一步；
  并加 `ERR` trap，失败时自动打印 release 当前状态。
- 所有 gh 命令显式 `--repo "${{ github.repository }}"`（不依赖本地 remote 推断）。

### 2.62.2 常见失败原因

1. **release/tag 已存在**（例如之前跑过一次 draft，或手工建过 `v0.1.0`）：已由 API 检测 + fallback 处理；
   若想重新开始，可在 GitHub 上删除对应 release/tag 后重跑。
2. **GITHUB_TOKEN 权限不足**（403 `Resource not accessible by integration`）：
   仓库 `Settings → Actions → General → Workflow permissions` 需要 **Read and write**；
   若组织策略限制，改用具有 `contents: write` 的 PAT secret（调整 workflow `GH_TOKEN`）。
3. **tag 名非法/重复**：`version` 必须符合 Docker/Git tag 规则；同一 tag 只能对应一个 release。
4. **draft 不能回退**：已发布的 release 设置 `draft: true` 不会生效（会打印 warning），
   要草稿请用新的 version 或先删除旧 release。

### 2.62.3 验证

| 检查 | 结果 |
| --- | --- |
| workflow YAML（Bun.YAML.parse） | **OK** |
| 发布逻辑静态检查 | API 检测/--verify-tag/fallback/`set -eux` 均符合 gh CLI 用法 |
| GitHub Actions 实跑 | **BLOCKED**：本环境无法触发仓库 CI；需在 GitHub 重跑一次并根据日志确认 |

> 如果重跑后仍失败：请把 `Run set -euxo pipefail` 步骤中**最后一个命令及其 stderr**
> （通常以 `gh: ...` 或 `HTTP 4xx` 开头）发出来，可直接定位是权限、tag 冲突还是 assets 问题。

## 2.63 修复 Release 步骤 `Unknown JSON field: "isLatest"`

> 用户日志：draft release 已成功创建（`Release 0.1.0-beta.3 created (draft=true)`），
> 随后步骤报 `Unknown JSON field: "isLatest"` 并 exit 1。

### 2.63.1 根因

失败来自发布步骤最后的状态输出：

```bash
gh release view "$VERSION" --json url,tagName,isLatest,isPrerelease,isDraft,assets ...
```

`gh release view --json` 可用字段里**没有 `isLatest`**（报错列出的可用字段：
`isDraft/isPrerelease/name/publishedAt/tagName/...`）。所以 **release 本身已创建成功**，
只是最后的展示命令失败。

### 2.63.2 修复

- 最新 `main` 已改用 `gh api repos/<repo>/releases/tags/<tag> --jq`（不依赖 `gh release view` 的字段集），
  不再使用 `isLatest`；
- 最终状态输出改为**非致命**：读取失败只打印 `::warning::`，不让“展示失败”影响发布结果；
- release 存在性检测增加 fallback：`releases/tags/<tag>` 对某些 draft 可能 404，
  再从 `releases?per_page=100` 列表按 `tag_name` 查找（含 draft）；
- 已有 draft（如本次的 `0.1.0-beta.3`）重跑 workflow 时会走“已存在”分支：
  `upload --clobber` 覆盖资产 + `gh release edit --notes-file` 刷新下载表格。

### 2.63.3 处理本次已创建的 draft

1. 把仓库更新到包含本提交的 `main`（`e5e9e58` 起已修复 `isLatest`，本提交再加固）；
2. 重跑 `publish-binaries`（同 version `0.1.0-beta.3` 即可）——会更新 draft 的资产与表格；
3. 在 GitHub 上打开该 draft 检查后点 **Publish release**：
   - draft 的 URL 显示 `untagged-...` 属正常，发布时会创建 `0.1.0-beta.3` tag；
   - 发布后 Release 描述里表格的
     `https://github.com/<repo>/releases/download/0.1.0-beta.3/<asset>` 链接才可下载。

### 2.63.4 验证

| 检查 | 结果 |
| --- | --- |
| workflow YAML（Bun.YAML.parse） | **OK** |
| `gh release view --json` 字段检查 | 已移除不存在的 `isLatest`；改用 `gh api` 原始 JSON + jq |
| GitHub Actions 实跑 | **BLOCKED**：本环境无法触发；需在更新后的仓库重跑验证 |

## 2.64 代理出口 IP 脱敏（默认隐藏，点击后显示真实值）

> 用户反馈：`docs/assets/windows-exe-proxy-fixed.png` 截图暴露了真实出口 IP。
> 要求为 IP 增加脱敏功能，点击后才显示真实 IP。

### 2.64.1 前端实现

- 新增 `webapp/src/app/lib/mask-ip.mjs`：
  - IPv4 → `70.***.***.***`（只保留第一段）；
  - IPv6 → 只保留前两组，其余 `***`；压缩形式（如 `::1`）整体 `***`；
  - 空值 → `—`；非 IP 文本 → `***`（避免错误信息里带出的地址泄露）。
- 新增 `webapp/src/app/components/masked-ip.tsx`：默认显示脱敏值，右侧眼睛按钮
  `aria-label="显示真实 IP"` / `"隐藏真实 IP"`，点击切换显示真实值；状态不持久化，刷新后回到脱敏。
- 管理后台「代理」页所有出口 IP 展示统一走该组件：
  - 状态卡「出口 IP」；
  - 「测试连接」结果行；
  - 测试成功的 toast 文案（改为脱敏值 + 提示可到状态卡点击查看）。
- `StatusRow` 的 `value` 类型扩展为 `ReactNode`（兼容组件），标题 tooltip 仅对纯文本生效。

### 2.64.2 验证

| 检查 | 结果 |
| --- | --- |
| `tests/mask-ip.test.js`（新增 4 用例：IPv4/IPv6/空值/非 IP/不泄露后两段） | **PASS** |
| `npm run build:web` + `node scripts/build-check.mjs` | **构建成功 / 16 / 16 PASS** |
| 浏览器实机（Windows 二进制，真实浏览器） | 默认显示 `70.***.***.***`；点击眼睛 → 显示真实 `70.39...`；再点 → 恢复脱敏 |
| 截图替换 | `docs/assets/windows-exe-proxy-fixed.png` 已替换为脱敏版本（无真实 IP）；`docs/screenshots/` 同步 |
| 文档 IP 清理 | `docs/ACCEPTANCE.md` 中 3 处真实出口 IP 已替换为 `70.***.***.***`；`docs/PROXY.md` 补充脱敏说明 |
| 全量 `npm test` | 见下方（新增 4 个用例） |

### 2.64.3 安全提示（git 历史）

- **当前 HEAD 已不含真实 IP 的截图/文本**；但该截图在旧提交（`ca83464`/`a74850a` 一带）的历史 blob 中仍存在。
  如果仓库是公开的，建议清理历史并轮换代理出口：
  ```bash
  # 示例：从历史中彻底移除该截图（需要 git-filter-repo）
  git filter-repo --path docs/assets/windows-exe-proxy-fixed.png --invert-paths
  # 然后重新添加已脱敏的截图并 force push
  ```
  仅替换当前文件不会清除历史 blob；若担心被检索，可同时更换代理节点/轮换出口 IP。
- 以后新增展示 IP/密钥的 UI，默认应使用 `MaskedIp`（或类似脱敏组件），不要直接渲染明文。

## 2.65 v2.65 生成图回放保真 + 图片入参解析（2026-11-16）

> 用户反馈：① API 请求里携带图片时，会话历史看不到图片附件；② 生图返回的高清图，继续对话后变糊
> （duck.ai 浏览器本身不变糊）。要求按 duck.ai 源码的行为排查修复。

### 2.65.1 抓包（chrome-devtools，真实 duck.ai 页面）

在真实 Chrome 里新开会话 → 生成一张图 → 追问一轮，抓第二次 `POST /duckchat/v1/chat` 请求体：

```json
{"model":"gpt-6-luna","messages":[
  {"role":"user","content":[{"type":"text","text":"画一只戴墨镜的卡通鸭子…"}]},
  {"role":"assistant","content":"","parts":[
    {"type":"generated-image","id":"<uuid>","result":"<原始 JPEG base64，125396 字符>","width":1024,"height":1024,"format":"jpeg","moderationToken":"<57 字符>"},
    {"type":"tool-invocation","state":"call","toolCallId":"call_…","toolName":"GenerateImage","toolArguments":"{…}"},
    {"type":"tool-invocation","state":"result","toolCallId":"call_…","result":"…"}]},
  {"role":"user","content":[{"type":"text","text":"这张图里鸭子戴的墨镜是什么颜色的？"}]}]}
```

关键点：生成图是 **assistant 的 `generated-image` part，原样 base64 不转码**，并**配套 tool-invocation 的
call/result**；`assistant.content` 为空串。请求头含 `x-duckai-continuation: resubmit-context`、
`x-duckai-consent-purposes`、`durableStream`。

### 2.65.2 根因

1. 网关旧实现（v2.44）把生成图当**用户新上传图**：JPEG→PNG（体积膨胀 8 倍）+ 缩 512px + 挂到 user 消息。
   上游按新图重新审核/重编码 → 续聊明显变糊；体积超过约 1MB base64 时直接
   **503 `ERR_MODERATION_UNAVAILABLE`**（实测 1.17MB / 1.01MB 失败、0.91MB 通过）。
2. **字段硬约束**（直连上游 A/B 实测）：
   - 只有 `result`+`format` → 400 `ERR_BAD_REQUEST`；
   - 补 `width`/`height` → 200（`moderationToken` 可选）；
   - 只发 `generated-image` 无 tool-invocation → 200 但模型回答「无法判断/看不到图」；
   - 补齐 call+result（toolCallId 一致）→ 模型正确答出颜色。
3. **身份池漏传 durableStream**：`identity-pool.js` 用 `...this.duckConfig` 构造 DuckClient，
   没有 `identity`/`durableStream`，导致所有走身份池的请求都不带 durableStream → 生成图回放 400。
   且该 400 被误判成「durableStream 被拒」→ 进程级降级，进一步放大故障。
4. 图片入参解析只认 `image_url`/`image`/`url` 里直接是 data URL 的形状；
   Anthropic/LiteLLM `{type:'image',source:{type:'base64',…}}`、`{type:'image',data,mime_type}`、
   `input_file`(image/*) 全部被**静默丢弃**（既不进上游也不进历史）。

### 2.65.3 修复

| 文件 | 改动 |
| --- | --- |
| `src/duck/index.js` | `buildUpstreamMessages` 生成图改回 assistant `parts`：`generated-image`（原样 base64 + width/height/format/moderationToken）+ `tool-invocation` call/result；`id`/`toolCallId` 用 base64 哈希保证跨轮稳定；空的 text part 不再发送；带生成图的请求不参与 durableStream 降级；新增 `generatedImageFallback` 兜底（400 → 512 PNG 通道重试一次，`_stats.imageReplayFallbacks`） |
| `src/duck/image-convert.js` | 新增 `imagePixelSize()`（解码取真实像素，带 64 条缓存），尺寸缺失时兜底 1024 |
| `src/duck/identity-pool.js` | 池内 DuckClient 补传 `identity` / `durableStream` |
| `src/openai/chat.js` / `responses.js` | `normalizeImage` / `image_generation_call` item 透传 `kind/id/width/height/moderationToken`；`normalizeImagePart` 支持 Anthropic/LiteLLM base64 形状、`input_file`(image/*)；远程 URL 改为 400 `image_url_remote_unsupported` |
| `src/openai/image-context.js` / `src/history.js` | 持久化/回放保留生成图元数据 |

### 2.65.4 验证

| 检查 | 结果 |
| --- | --- |
| 真实上游端到端（`X-Session-Id` 固定会话：生图 → 回放追问颜色） | **step1 200 / step2 200，模型答「红色」**（旧实现 502 `bad_request`） |
| 真实上游**跨会话/跨身份**回放（session A 生图、session B 回放） | **200，模型答「纯绿色」** → 上游不要求同一 conversationId，之前 400 全是 part 形状问题 |
| 真实上游**无任何会话标识**（池路由 least-loaded）两轮 | **200，模型答「纯蓝色」**（不再出现 502） |
| 真实上游直连 A/B（generated-image 字段组合） | 无 width/height → 400；有 → 200；无 tool-invocation → 200 但看不到图；有 → 正确识别颜色 |
| `node --test tests/image-only-context-v258.test.js` | 通过（含 width/height、tool-invocation 断言） |
| `node --test tests/responses-chain-v246.test.js` | 通过（previous_response_id 生图续编） |
| `node --test tests/image-input-shapes-v265.test.js` | 13/13 通过（形状 E/F/input_file/远程 URL 400） |
| `node --test tests/image-replay-fallback-v265.test.js` | 4/4 通过（400 → 512 PNG 通道重试；只重试一次；再失败仍上报；无图请求不重试） |
| 全量 `npm test` | 见 2.65.5 |

### 2.65.5 剩余风险 / 未覆盖

- **跨会话/跨身份不是问题**（2026-11-16 真机实测）：session A 生图、session B（不同身份）回放 **200 且答对颜色**；
  真正导致 400 的是 part 形状（缺 `width`/`height`、缺 tool-invocation）。
- 防御性兜底已实现：带生成图的请求若被上游 400，`chat()` 自动改用 PNG ≤512 的「用户上传图」通道**重试一次**
  （`_stats.imageReplayFallbacks` + warn 日志）；客户端最坏看到「略糊」，不会看到失败。
- `toolArguments` 用触发轮的用户文本合成（上游实测不校验内容）。
- 上游对图片体积仍有限制（约 1MB base64 量级）；用户上传图继续走 512 PNG 通道。
- 跨会话回放时若会话状态里没有图片尺寸，用 `imagePixelSize()` 解码真实像素兜底。

## 2.66 v3.0 整体重构验收（2026-11-26）

> 参照 `bohrium-club-auto` 工程思路对后端防超时保活、Recon 引擎、严格协议校验、PDF 上下文/工具桥、OpenAI 网关统一层及管理台视觉/工作流进行整体重构；保留现有 Node 24 + Vite/React/shadcn 栈与暖橙配色方案。

### 2.66.1 自动化检查（全部在最终代码修改后通过）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 全量离线测试套件 | `npm test` | **564 / 564 PASS**（exit 0；含 Pre-header CDN 保活、499 断连/502 日志状态、严格协议契约与 PDF、Recon、图片画廊、jsdom 前端并发等用例） |
| 前端构建 | `npm run build:web` | 通过（`2.82s`；生成 `web/index.html`、`web/assets/index-ZpXUFaQJ.js`、`web/assets/index-CsMwIk7p.css`） |
| 构建完整性校验 | `node scripts/build-check.mjs` | **16 / 16 PASS**（exit 0） |
| TypeScript 检查 | `.\node_modules\.bin\tsc.cmd -p webapp/tsconfig.json --noEmit` | 本次新增与修改前端文件 **0 报错**（仅仓库既有未改动文件存在历史严格类型错误） |

### 2.66.2 真实本地浏览器验收（隔离数据目录 `127.0.0.1:8799/admin/`）

| 路由 / 场景 | 结果 | 观察要点 |
| --- | --- | --- |
| `#/overview` | ✅ | 分组编号侧栏（`01/02/03`）、顶部状态芯片（执行中/排队/RPS/均等）及边框化概览卡片布局清晰，0 console 报错 |
| `#/chat`（ChatGPT 风格对话台） | ✅ | 全高工作区、可折叠左侧会话栏、顶部模型/推理切换、空态建议卡片、底部胶囊输入框与切换开关正常，0 console 报错 |
| `#/images`（独立图片创作工坊） | ✅ | 12 种风格预设 + `auto`、8 种可视化画幅、光影氛围、高级引导、参考图与画廊展示均正常；复检已修复的 `SelectTrigger` 文本，0 重复/截断、0 console 报错 |
| `#/recon` | ✅ | 基线快照、合约标记与对比操作卡片渲染正常，0 console 报错 |
| 深色模式切换 | ✅ | 切换为「深色」后暖橙主色与深色表面对比度清晰可读，0 console 报错 |

### 2.66.3 范围与未覆盖说明

- 本轮离线全量测试与浏览器实测均在隔离目录完成，**未**向真实 `duck.ai` 上游发送在线请求或触发实时画图/联网生图（严格协议、CDN 保活与 Recon diff 逻辑均已通过离线单测与 mock 集成覆盖）。

## 2.67 v2.66 工具与长上下文统一流水线（2026-12-04）

> 用户反馈：客户端工具（`tools[].function`）偶发丢失，长上下文溢出时 `client-tools.pdf` 有时不出现，工具定义在跨轮后消失；
> 同时参考 `bohrium-club-auto` 的 keepalive 更新，要求 OpenAI 接口与生图在“等待响应头”和“读取响应体”两个阶段都不被 CDN 空闲断开。

### 2.67.1 根因（逐条对应修复）

| # | 根因 | 后果 | 修复 |
| --- | --- | --- | --- |
| 1 | `buildToolProtocol` 静默 `slice(0, 12 KiB)` | 工具多/schema 大时后面的工具与参数字典被整段吞掉，模型完全不知道其存在 | 删除截断；完整协议上限 1 MiB，超限 413 `tools_schema_too_large` |
| 2 | `normalizeToolDefinitions` 对 description `slice(0, 2000)` | 长描述被静默改写，工具语义丢失且无任何错误 | 归一化保留完整描述；入口显式校验 >2000 字符返回 400 `invalid_tools` |
| 3 | 无 user 消息时 `attachPdfFile` 直接返回原消息 | 日志写“已附 tools PDF”，实际没附，形成假交付 | 创建仅 upstream 的 carrier；挂载返回 `attached:false` 时不再假装成功 |
| 4 | 只持久化 `toolsHash`，不保存定义 | 下一轮省略 `tools`（Codex/DSH 常态）即变成无工具上下文 | 新增 `toolsets` 表保存定义+协议+PDF；省略 `tools` 继承，`tools:[]` 清空 |
| 5 | 附件判重只看 filename | 工具集变化后同名旧 PDF 被保留，模型看到过期工具 | 按 artifact 内容哈希判重，同名不同内容确定性替换 |
| 6 | tools PDF 与 context PDF 共用失败分支 | 任一失败就连带撤销另一个，或回退成“半份”协议 | 两条 artifact 独立生成、独立回退 |
| 7 | Chat / Responses 各自维护 PDF/前缀条件 | 两侧行为漂移，一侧修复另一侧仍丢工具 | 抽出 `context-planning.js` + `context-assembly.js` 共享流水线 |
| 8 | 工具名/描述非法规整化时静默丢弃 | 客户端以为工具可用，实际被丢掉 | 名称 `^[a-zA-Z0-9_-]{1,64}$`、重复名、非字符串描述均 400 `invalid_tools` |
| 9 | `toolsets.pdf_layout` 写入 JSON、读取不反序列化 | 布局恒不相等，每轮重建 tools PDF | `getToolset` 读取时 `JSON.parse`，失败才回退原字符串 |

### 2.67.2 架构（Chat / Responses 共用）

```
planContextMemory            → 是否复用已存 context PDF / 是否本轮溢出
canReuseUpstreamPrefix       → 工具集+system+交付完整性是否允许 append
assembleContextMessages
  ├─ 阶段0 前缀校验（preserveExistingDelivery）
  ├─ 阶段1 context artifact（15 页上限，超限 413）
  ├─ 阶段2 upstream-only carrier + 清除旧布局
  ├─ 阶段3 tools artifact（失败/超页 → null，不抛）
  ├─ 阶段4 固定顺序挂载 client-tools.pdf → conversation-context.pdf
  ├─ 阶段5 PDF 指令或完整内联协议（二选一）
  └─ 阶段6 verifyToolDelivery 强制不变式
```

交付不变式：有工具时恰一份 `client-tools.pdf` 且无内联协议，或恰一份**完整**内联协议；否则装配层抛
500 `tool_delivery_invariant_failed`。前缀复用前用同一判定检查旧快照，不满足则 `tool_delivery_mismatch` 自动重建。

### 2.67.3 自动化检查（本次真实结果）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 工具/长上下文流水线 | `node --test --test-isolation=none --test-concurrency=1 tests/context-pipeline.test.js` | **19 / 19 PASS** |
| CDN 保活（含生图 / 压缩 / 499） | `node --test --test-isolation=none --test-concurrency=1 tests/cdn-keepalive.test.js` | **10 / 10 PASS** |
| 定向回归（8 文件：pipeline / context-pdf-v249 / client-tools-v244 / responses-chain-v246 / cdn-keepalive / duck-contract-and-pdf / openai-images / image-gallery） | 同上逐文件定向执行 | **64 / 64 PASS**（重构前、重构后各一次） |
| 历史展示回归（history-injection-v248 / manual-compaction-pdf / summary-pdf-compaction） | 同上逐文件定向执行 | **12 / 12 PASS** |
| 全量 | `npm test` | **586 / 586 PASS，fail 0，exit 0**（duration 292.8 s） |

`context-pipeline.test.js` 覆盖：上游 file part 合法字段、tools PDF 失败与超页均回退完整 inline 恰一次、
context PDF 失败不撤销工具、无 user carrier 不写历史、大 schema 不截断且超限 413、非法/重复/超长工具定义 400、
同名同内容幂等与同名异内容替换、前缀复用交付判定、工具集继承与清空、持久化 epoch 递增、旧定义缺失 409、
旧前缀缺交付自动 rebuild、默认 context PDF 持久化与历史 hot 视图、`toolsets` prune 双向。

`cdn-keepalive.test.js` 覆盖：SSE 心跳、JSON 前导空白、v1 与管理生图的 accepted 后慢 body 保活、
`/v1/compact` 与 admin session compact 的慢 summarize 保活、短会话 no-op 不保活、前置快速失败保留真实状态、
已提交后错误仍为合法 JSON/SSE、客户端断开记 499。

### 2.67.4 重构期的历史展示回归（已修复）

流水线重写后 `displayMessages` 一度取自**挂载前**的 `spillDisplay`，而 `attachManagedPdfFile` 返回的是新数组，
导致历史详情丢失附件元数据，全量出现 3 项回归：`tests/history-injection-v248.test.js:62`（历史应含 `client-tools.pdf`，
`file` 为 undefined）、`tests/manual-compaction-pdf.test.js:217`（PDF chip 文本应为摘要）、
`tests/summary-pdf-compaction.test.js:236`（应保留 context PDF 元数据，取值 undefined）。

修复：`displayMessages` 改为取挂载之后的 `duckMessages`；创建 upstream-only carrier 时仍回退 `historyMessages`
（保持无 user 场景 `assembled.displayMessages === messages` 的严格相等，carrier 不进入历史）；
内联协议用 `protocolText.replace(protocolText, '')` 从展示文本中剥离，避免历史重复显示整份协议。
修复后上述 3 文件 12/12 通过，全量 586/586 通过。

### 2.67.5 双路对抗式审查与裁决（2026-12-05）

对 v2.66 改动启动两个只读 `research` 子代理独立红队审查（工具流水线、保活与会话各一路），
主代理逐条按代码路径与可复现测试裁决，不照单全收。

#### 采纳并修复

| # | 审查发现 | 证据 / 影响 | 修复 |
| --- | --- | --- | --- |
| A | `/v1/compact` 写 `conversation_state` 时把 `toolsHash` 置空 | 压缩后同 session 省略 `tools` 会静默退化为无工具 | 写入前读回既有状态，保留 `toolsHash` 与 `systemPrompt` |
| B | 只凭 `[工具调用协议]` 标题判定工具已交付 | 用户合法粘贴该标题即触发 500 `tool_delivery_invariant_failed` | 交付判定改为 `inspectToolDelivery`：受管 file part 计数 + 完整协议精确匹配 |
| C | context-limit 重试只重建文本，绕过装配层 | chat / responses × 流式 / 非流式四条路径第二次上游丢工具与 context PDF | 新增 `createContextRetryBuilder`；重试重新装配，只替换 upstream 快照，不裁 canonical |
| D | prefix-reuse 时 `preserveExistingDelivery` 丢弃历史附件 | 历史详情看不到 `client-tools.pdf` / `conversation-context.pdf`，context 元数据丢失 | 把旧快照首条 user 的受管 PDF 元数据合回 `displayMessages` |
| E | `history.injection.protocolText` 截成 30k | 可达 1 MiB 的完整协议被截断，历史展示与审计不完整 | 上限改为 `MAX_PROTOCOL_CHARS`（1 MiB） |
| F | 从 `toolsets` 表恢复定义未校验一致性 | 旧行错配或渲染器升级后可能把另一套工具静默发给上游 | 复用 `normalizeRequestedTools` 严格校验，并核对 `hashToolset(定义) === 期望 hash`，不一致 409 |
| G | 缺省 epoch 被 `Number(null) === 0` 判成显式 0 | epoch ≥ 1 的稳定会话下一轮被隐式 fork，canonical 与 system prompt 全部丢失；chat 与 responses 共用 `diffSession`，影响面覆盖两者 | `diffSession` 区分缺省与显式 0：缺省不触发 fork，显式 `0` / `'0'` 保留原契约 |

缺陷 G 的实际根因与此前审查报告的猜测不同：第二轮新增 system 时 epoch 已正确由 0 增至 1，
第三轮并非 `system_prompt_changed` 重建，而是缺省 `requestedEpoch` 被判成显式 0 后直接 fork。
三轮 probe 的持久化结果为：epoch 0 / system `first system` → epoch 1 / 合并 system →
epoch 2 / system `null` 且 canonical 仅剩 `Q3`；纯函数 `diffSession({ requestedEpoch: null })`
在 `state.epoch = 1` 时同样返回 `mode: 'fork'`。修复后新增两条回归：三轮 Responses 用例断言
第二轮 epoch +1、第三轮 epoch 与 system 不变、canonical 为 `Q1/Q2/Q3`、第三轮上游前缀与第二轮逐字节一致；
纯函数用例锁定 `null` / `undefined` / `''` 不 fork 而 `0` / `'0'` 仍 fork。

#### 测试语义澄清（非产品缺陷）

`firstUserContent` 的既有契约是**实际发往上游的首条 user 文本**。context PDF 溢出后原始长历史已进入
`conversation-context.pdf`，上游首条 user 是热输入（测试中为 `Q2`）。原先要求它包含已被移入 PDF 的
22,000 字原文属于断言错误，已改为断言 `injection.firstUserContent === 实际上游首条 user.content`、
含热输入且不含旧长文本；两份 PDF chips、无 base64、context PDF reused 元数据等严格断言保持不变，
未为通过测试修改 `preserveExistingDelivery`。

#### 定向测试发现的额外回归

十文件定向套件首轮 79 pass / 1 fail：`tests/summary-pdf-compaction.test.js:329`
「后续请求应挂载摘要 context PDF」。根因是重构时在 `src/openai/chat.js` 给 `compressionPdf`
加载加了 `!storedConversation` 守卫，而 `/v1/compact` 会写入 `conversation_state`，
压缩后的普通轮次 `storedConversation` 为真，摘要 PDF 因此不再被读回。移除该守卫后，
`summary-pdf-compaction` / `manual-compaction-pdf` / `compact-api` 三文件 12/12 通过。

#### 未采纳（保留现状）

| 议题 | 保留理由 |
| --- | --- |
| 旧非空 SHA-1 `toolsHash` 无定义时返回 409 `session_tools_unavailable` | 有意设计：宁可让客户端重发 `tools`，不静默降级成无工具 |
| `tools: []` 显式清空 | 与“省略即继承”构成确定语义，不应改为继承 |
| 完整 legacy inline 协议可复用、12 KiB 截断的 inline 重建 | 完整交付可安全复用；截断交付本身不可信，必须重建 |
| `toolsets` prune 仅删 30 天且未被引用的记录 | 未发现误删活跃引用的路径 |
| `X-Session-Epoch` 响应头表示请求前 epoch | 既有契约，改动会影响客户端判断时序 |
| context PDF 15 页上限返回 413 | Free 实测硬限制，静默丢内容后果更严重 |
| 单条 user 超过 20k 字符的既有边界 | 与本次审查目标无关，未扩大改动范围 |
| 压缩路径没有 `onUpstreamAccepted` 钩子 | `summarizeMessages` 不接收 handlers；已记录为运维边界，`preHeaderKeepaliveDelayMs: 0` 等于关闭该路径保活 |

#### 本次真实验证结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 核心流水线 + 审查回归 | `context-pipeline.test.js` + `context-pipeline-review.test.js` | **36 / 36 PASS** |
| CDN 保活（含生图 / 压缩的错误边界） | `cdn-keepalive.test.js` | **12 / 12 PASS** |
| 压缩相关 | `summary-pdf-compaction` + `manual-compaction-pdf` + `compact-api` | **12 / 12 PASS** |
| 十文件定向套件（首轮） | 见 §2.67.3 命令 | 79 pass / 1 fail（摘要 PDF 回归，已修） |
| 十文件定向套件（修复后） | 同上 | **80 / 80 PASS，exit 0** |
| 全量 | `npm test` | **605 / 605 PASS，fail 0，exit 0**（duration 255.2 s） |

§2.67.3 表中的 586/586 属于前序重构阶段的结果；本节只登记本轮修复后的复测数字，
两者不互相替代。

### 2.67.6 未覆盖与约束

- 全程离线 mock，**未**向真实 `duck.ai` 发送请求；keepalive 时序基于本地 `preHeaderKeepaliveDelayMs` /
  `keepaliveIntervalMs` 缩短后的观测，生产默认值仍为 8000 / 10000 ms。
- 压缩摘要路径没有 `onUpstreamAccepted` 钩子，保活只由 pre-header 延迟触发；`preHeaderKeepaliveDelayMs: 0`
  在该路径等于关闭保活（`MockDuckClient.summarizeMessages` 新增的 `delayMs` 仅用于测试）。
- 未改动 `X-Session-Epoch` 响应头语义（仍表示请求前已持久化 epoch）；未新增前端改动，未运行前端构建。

## 2.68 v2.70 图片接口完整 OpenAI 化（2026-12-05）

> 用户诉求：参考现有图片工坊的参数与参考生图模式，把 `/v1/images/*` 调整为**完整的 OpenAI 格式**
> 生图与编辑接口；分辨率与画幅通过提示词注入；编辑时先查图片缓存，命中则复用会话（未到上限时），
> 未命中则新开会话。

### 2.68.1 用户确认的边界（「grill me」对齐结果）

`/grill-me` 是用户侧 slash command，agent 无法自行调用；改用 `ask_question` 做等价对齐，逐项确认如下。

| 议题 | 确认口径 | 落地 |
| --- | --- | --- |
| `size` | 严格只接受 `1024x1024` / `1536x1024` / `1024x1536` / `auto`，其它 400 | `OPENAI_IMAGE_SIZES` 白名单 + `invalid_size` |
| 缓存命中 | 先精确 SHA-256；未命中再同模型 dHash（汉明距离 ≤4/64） | `findByExact` → `findBySimilar`（dHash + 颜色签名） |
| 会话复用上限 | 不设限，永远复用，让上游报 `conversation_limit` | 删除 `MAX_SESSION_MESSAGES = 64`，`messages_json` 全量追加 |
| mask / background / quality | `mask` 接受但降级并标注；`quality` 映射提示词；`transparent` 400 | `mask_applied:false` / `qualityDirective` / `unsupported_parameter` |
| edits 请求形态 | multipart + JSON + 扩展 `gallery_image_id` | `multipart.js` + `collectReferenceImages` + `resolveEditTarget` |
| 落库与 url | 写入画廊；`url` 改为网关签名 URL | `imageGallery.save` + HMAC 签名 `/v1/images/content/*`（TTL 1 小时） |
| stream | 实现 SSE，转发 partial 与 completed | `image_generation.*` / `image_edit.*` |

### 2.68.2 实现对照

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| 公共参数校验 | `src/openai/images-api.js` `parseImagesParams` | prompt ≤ 32000、`n` 1–4、`size` 严格枚举、`output_compression` 0–100 |
| 参考图解析 | `collectReferenceImages` / `collectMask` | `image` / `image[]` / `images` / `image_url` / `input_image`；data URL 或裸 base64 |
| multipart | `src/app/http/multipart.js` | 无第三方依赖；重复字段合并数组；`image[]` → `image` |
| 请求体读取 | `src/app/http/body.js` | `MAX_MULTIPART_BYTES = 64 MiB` 仅 `/v1/images/edits`；其它仍 4 MiB |
| 输出格式 | `applyOutputFormat` | `png` 真实转码不缩放；`webp` 保留原格式并回 `output_format_applied` |
| 画廊落库 | `persistImage` / `src/admin/routes/images.js` | v1 与管理后台都调用 `imageCache.indexImage` |
| 签名 URL | `createImageUrlSigner` / `handleImageContent` | 密钥持久化 SQLite `meta.images.urlSigningKey`；`timingSafeEqual` 校验 |
| 路由 | `src/app/routes/v1/images.js` | `/generations`、`/edits`、`/content/:id`（`prefix:true`）；content 免 Bearer |

### 2.68.3 图片缓存与编辑链

新增表：`image_hashes`（`sha256` / `dhash` / `color_signature` / `alias_image_id` / `model` / `identity_id` /
`width` / `height` / `format` / `mime_type`）、`image_sessions`（`root_image_id` / `current_image_id` /
`model` / `identity_id` / `messages_json` / `turn_count` / `total_chars`）。

匹配顺序与响应 `edit_session.match`：`gallery_image_id` → `exact`（SHA-256）→ `perceptual`（dHash ≤ 4/64 且
颜色签名平均绝对误差 ≤ 12）→ `miss`（新会话）。

两个必需的非显然机制：

1. **参考图别名**：用户二次编辑发送的是参考图，缓存存的是产出图，字节不同。`indexReferenceImage` 为参考图
   建 hash 记录并 `alias_image_id` 指向产出图，否则永远 `miss`。
2. **颜色签名约束**：纯色/低对比图的 dHash 退化（任意两张纯色图汉明距离≈0），仅靠 dHash 会让红图命中蓝图。

三条硬约束：编辑链绑定身份（跨身份回放 `generated-image` 会 400/503）；`messages_json` 不截断；「复用会话」是
复用网关保存的消息前缀，不是上游会话句柄（duck.ai `/chat` 是无状态消息数组）。

### 2.68.4 本机验证结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 编辑端点专项（16 例：multipart / dHash / 命中 / 近似 / 颜色约束 / gallery_image_id / 404 / 缺图 / mask 降级 / size+quality 注入 / png 转码 / stream×2 / stream 参数类 4xx） | `node --test --test-isolation=none tests/openai-image-edits-v270.test.js` | **16 / 16 PASS** |
| 图片相关五文件（openai-images / image-format-v235 / openai-image-edits-v270 / image-gallery / cdn-keepalive） | `node --test --test-isolation=none --test-concurrency=1 <五文件>` | **38 / 38 PASS** |
| CDN 保活（含 v1 与管理生图 accepted 后慢 body、前置 429、提交后失败） | `node --test --test-isolation=none --test-concurrency=1 tests/cdn-keepalive.test.js` | **12 / 12 PASS** |
| 全量 | `npm test` | **621 / 621 PASS，fail 0**（duration 257.7 s；基线 605，本次新增 16 例） |

### 2.68.5 本轮审查发现并修掉的问题

| # | 问题 | 后果 | 修复 |
| --- | --- | --- | --- |
| A | `MAX_SESSION_MESSAGES = 64` 截断 `messages_json` | 与用户明确选择冲突；截断后上游 prefix cache 全部失效、参考图被静默丢掉 | 删除常量与截断分支，`createSession` / `appendTurn` 全量保存 |
| B | `updateSessionChain` 不返回新会话的 `root_image_id` | 首次编辑 `edit_session.root_image_id` 为 `null` | 返回 `{ id, rootImageId }`，miss 时回填 |
| C | `sizeToAspectRatio` 把 `1536x1024` 当成 `16:9` | 提示词让你要 16:9，实际 1536:1024 是 3:2；`aspect_ratio` 回显也是错的 | 改为 `1:1` / `3:2` / `2:3` / `auto` |
| D | `buildComposedPrompt` 在编辑时再推一条 `Framing:` | 提示词里出现两个 Framing 行 | 删除该分支；`composeImagePrompt` 统一输出 |
| E | `runStreaming` 先 `openSSE` 再 `prepare` | `gallery_image_id` 不存在等参数错误变成「HTTP 200 + SSE error 帧」 | `prepare` 上提到 `openSSE` 之前；新增回归用例 |
| F | 画廊删除不同步清理 `image_hashes` / `image_sessions` | 悬挂 hash 记录与指向已删图的别名；后续 edits 命中不到画廊 | `dropCacheEntries` + `removeImage` 额外 `UPDATE ... SET alias_image_id = NULL` |
| G | `findBySimilar` 在缺 `color_signature` 时直接放行 | 迁移前的旧行无法验证颜色，纯色图可能误配 | 缺颜色签名即 `continue`（宁 miss 不误配） |
| H | 管理后台 `/admin/api/images/generate` 未设 `imageEndpoint` | mock 走普通 chat behavior → 无图 → 400 `no_image_returned`；`cdn-keepalive` 两例失败 | 该路由也设 `imageEndpoint:true` |
| I | `resolveEditTarget` 的 exact 分支写了 `exact.aliasImageId ? 'exact' : 'exact'` | 三元式无意义，可读性误导 | 直接 `match: 'exact'` |

### 2.68.6 全量与未覆盖

- 全量 `npm test`：**621 / 621 PASS，fail 0**（duration 257.7 s）。此前基线 605，本次新增 16 例。
- 定向：`openai-image-edits-v270` 16/16、图片五文件 38/38、`cdn-keepalive` 12/12、`image-gallery` 2/2、`build-check` 16/16。
- 全程离线 mock，**未**向真实 `duck.ai` 发送请求；因此上游真实返回的图幅比例、partial 帧可用性、
  `conversation_limit` 触发点均未在真实上游验证。
- `size` / `quality` / `background` / `mask` / `output_compression` 在上游没有对应旋钮，只能提示词引导或标注降级；
  响应中的 `size_requested` / `aspect_ratio` / `quality` 是回显，不是保证值。
- `output_format:"webp"` 无编码器，保留上游原格式。
- `response_format:"url"` 的签名 URL 未做 CDN 级缓存穿透测试（`Cache-Control: private, max-age=300`）。

## 2.69 v2.71 DeepSeek Search & Fetch + 显式 web_search（2026-12-05）

### 2.69.1 新增端点

| 端点 | 实现 | 是否请求 upstream |
| --- | --- | --- |
| `POST /v1/tools/search` | 单轮 `DuckClient.chat` + 显式 `metadata.toolChoice.WebSearch`，`citations` → DeepSeek `results[]` | 是（1 次，走身份池与 rps=1 队列） |
| `POST /v1/tools/fetch` | 网关本地 GET + 逐跳 SSRF 校验 + Readability + Turndown | **否** |

两者都无状态：不写 `history` / `responses` / `conversation_state` / `context_pdfs`，不注入客户端工具协议。

### 2.69.2 关键修复：`contract.js` 曾拦截合法的 `WebSearch`

排查中发现 `src/duck/contract.js` 的 `ALLOWED_TOOL_CHOICE_KEYS` 只允许 `GenerateImage`，任何 `metadata.toolChoice.WebSearch` 都会在发出前被抛 `DuckContractError`（`forbidden body.metadata.toolChoice.WebSearch`）。这与协议文档直接矛盾：

| 证据 | 结论 |
| --- | --- |
| `docs/PROTOCOL.md` §4.3「联网搜索（`metadata.toolChoice:{"WebSearch":true}`）」+ 2026-11-01 真实抓包事件序列 | 该字段是**上游真实支持的搜索触发方式** |
| `docs/PROTOCOL.md` §3.3 字段表 | `metadata.toolChoice` 形如 `{"WebSearch":true}` / `{"GenerateImage":true}` |
| `docs/DUCKAI-FEATURE-MAP.md` §源码依据 2 | `toolChoice` 只接受内置工具名，非内置名被静默忽略 |
| `docs/PROTOCOL-ERRORS.md` §8.2 | v2.35 移除它的真实原因**只是续传判 `incompatible`**，不是上游拒绝 |

即：v2.35 为规避续传问题，把合法字段一并封了。本版本按协议文档放开。

### 2.69.3 变更清单

- `src/duck/index.js`：`chat()` 的 `toolChoice` 增加 `if (params.webSearch) toolChoice.WebSearch = true`；
- `src/duck/contract.js`：`ALLOWED_TOOL_CHOICE_KEYS` 加入 `'WebSearch'`（仍拒绝 `MyCustomTool` 等非内置名）；头注释更新；
- `src/config.js`：新增 `webTools` 配置段 + `normalizeWebToolsConfig`；`ADMIN_EDITABLE_PATHS` 加 `webTools.searchModel`；
- `src/web-tools/params.js`：参数校验（中文消息带范围）；
- `src/web-tools/url-policy.js`：SSRF 策略（IPv4/IPv6 全段 + IPv4-mapped + 逐跳重定向复核）；
- `src/web-tools/fetch-document.js`：抓取 + 转换（`redirect:'manual'`、流式 `maxBytes`、charset 嗅探、Readability 失败回退 body）；
- `src/web-tools/search-provider.js`：`citations` → `results[]` 映射（含 `orderSourcesForResults` 的被引用优先排序）、摘要 JSON 提取、并发 `need_content`；
- `src/web-tools/index.js` + `src/app/routes/v1/tools.js`：handler 与路由注册。

### 2.69.4 已验证（离线）

| 命令 | 结果 |
| --- | --- |
| `node --test --test-isolation=none tests/deepseek-tools.test.js` | **33 / 33 PASS** |
| `node --test --test-isolation=none tests/duck-client.test.js tests/duck-contract-and-pdf.test.js` | **19 / 19 PASS**（含新增「未请求时不注入」「两 toolChoice 共存」） |
| `node --test --test-isolation=none tests/continuation-v235.test.js` | **3 / 3 PASS**（含新增「首轮带 toolChoice、续传剥掉 metadata」） |
| `npm run build:web` | 成功（`web/assets/index-ZpXUFaQJ.js` 851.85 kB） |
| `node scripts/build-check.mjs` | **16 passed, 0 failed** |
| `npm test` | **659 / 659 PASS，fail 0**（duration 306.6 s） |

覆盖点：参数全范围错误码、401、`tool_disabled`、`model_not_supported`（含可用模型清单）、`citations` 映射与去重、`count` 截断、被引用优先排序、空 `citations`、摘要 JSON 非法时留空、`need_content` 抓取与单条失败降级、HTML→Markdown、纯文本、逐跳重定向、重定向超限、非 2xx、429 + `Retry-After`、`maxBytes`、`maxContentChars` 截断、不支持内容类型、默认拒绝内网（SSRF）、IPv4/IPv6 地址段判定。

### 2.69.5 真实上游实测（2026-12-05，`scripts/probe-websearch.mjs` + `scripts/probe-tools-search.mjs`）

用户授权消耗匿名额度后，经 `http://127.0.0.1:10808` 代理对真实 duck.ai 执行了两段探针。**网络前提**：直连出口被 `HTTP 451 ERR_COUNTRY_NOT_SUPPORTED` 拒绝；Node 的 `fetch` **不读** `HTTP_PROXY`/`HTTPS_PROXY` 环境变量，两支探针都显式传 `config.proxy`（可用 `PROBE_PROXY` 覆盖）。

**协议层（`probe-websearch.mjs`）**

| 观测项 | 实测值 |
| --- | --- |
| 实际发出的 `metadata` | `{"toolChoice":{"WebSearch":true}}` |
| 上游接受情况 | `canUseTools=true`，未报 4xx |
| `toolCalls` / `toolResults` | `1 ["WebSearch"]` / `1` |
| `onSearchResults` 流式回调次数 | 5 |
| `result.sources` / `result.citations` | 5 / 1 |
| `citations[0]` 真实形状 | `{id,url,title,domain,rootDomain,published:"September 01, 2024",chunkIds}` |
| `published` 填充率 | 4 / 5（形如 `"September 01, 2024"`，非 ISO；`toIsoDate` 经 `new Date()` 可正确转成 `2024-09-01`） |
| `siteName` 填充率 | **0 / 5** |
| `snippet` 填充率 | **0 / 5** |

结论：`site_name` 回落 `domain`、`snippet` 回落 `summary` 前 200 字符是**必要设计**，不是过度防御——上游这两个字段稳定为空。

**全链路（`probe-tools-search.mjs`，查询「Vue 3.5 主要新特性」，`count:5`）**

| 观测项 | 实测值 |
| --- | --- |
| `runDuckSearch` 耗时 | 13644 ms（另一次 16515 ms） |
| `model` | `gpt-6-luna` |
| 模型回复长度 | 1269 字符，末尾确实输出了 `{"summaries":[...]}` 代码块 |
| `results` 条数 | 5 |
| **`summary` 填充率（修复后）** | **5 / 5** |
| `need_content` 本地抓取 | **5 / 5 成功，零 `fetch_error`** |
| 抓取正文长度 | 2540–18848 字符，`truncated` 全 `false` |
| Readability 抽出的 title | 与上游 title 一致或更完整（如 `"Announcing Vue 3.5 | The Vue Point"`） |

**实测驱动的修复：`orderSourcesForResults`（被引用优先）**

首轮探针暴露 `summary` 只有 **2/5**。根因不在提示词：上游 `citations` 一次给出 10 条候选，模型正文只引用了编号 `1、2、7、9、10` 的 5 条，而原实现直接取 `sources` 前 `count` 条，把被引用的靠后条目截掉，其 `summary` 全部落空（重测那一轮引用的 `1、2、8、9、20` 同理，其中 `20` 号必然落在前 5 条之外）。

修复：新增 `orderSourcesForResults(sources, citations)`，把 `result.citations`（正文实际引用、按 `CITATION_MARKER_RE` 顺序）排到前面，未引用的候选按上游顺序补齐，再做 `count` 截断。用实测形态（10 条候选 + 引用 `[1,2,7,9,10]`）补了 2 个单测。重测后 `summary` 由 2/5 升至 **5/5**。

**仍未覆盖**

- Cloudflare 挑战页、纯 JS 渲染站点的 Readability 抽取质量未实测；
- 真实上游 409 `continuation-restart-required` 的兜底重启未实测（`CONTINUATION_BODY_ALLOWED_KEYS` 不含 `metadata`、continuation/fallback body 均显式 `delete metadata`、`tests/continuation-v235.test.js` 已有离线结构断言）；
- `/v1/tools/search|fetch` 未经由 HTTP 网关端到端跑过（探针直接调用 `runDuckSearch` / `fetchDocument`，路由与鉴权由离线用例覆盖）。

### 2.69.6 全量回归

`npm test`（`--test-isolation=none --test-concurrency=1`）：**666 / 666 PASS，fail 0，cancelled 0，skipped 0**，duration 314245.3741 ms（2026-12-05 全量回归实测）。

基线 623（`ce2c877`）。到 `252d97e` 为止新增 36 例：`tests/deepseek-tools.test.js` 33 例 + `duck-client.test.js` 2 例（未请求时不注入 / 两 toolChoice 共存）+ `continuation-v235.test.js` 1 例（首轮带 toolChoice、续传剥掉 metadata）。其中 `deepseek-tools.test.js` 的 2 例（`orderSourcesForResults` 的被引用优先排序、`summary` 不因截断丢失）来自 2.69.5 的真实上游实测：首轮实测暴露 `summary` 仅 2/5，修复后重测为 5/5。

2.69.7 的审查修复新增 **7** 例（659 → 666，与全量实测一致，`deepseek-tools.test.js` 33 → 40）：`url-policy` 的 6to4/NAT64 与 `192.0.0.0/16` 边界、`runDuckSearch` 选身份顺序、「无 `selectIdentity` 的上下文仍可用」、`date` 时区矩阵、读体超时 → 504、`paidModel` 同口径、e2e 身份池回归。定向实跑：`node --test --test-isolation=none tests/deepseek-tools.test.js` 在 UTC-4 与 `TZ=Asia/Shanghai` 下均 **40 / 40 PASS**（5622.8254 ms / 5732.8461 ms）。`node scripts/build-check.mjs`：**16 passed, 0 failed**。

### 2.69.7 对抗式代码审查（2026-12-05，两路 subagent）

派两个只读 subagent 对 `ce2c877..252d97e` 做对抗式审查：一路查**协议与安全**（路由/鉴权、SSRF、队列、错误语义、秘密泄露），一路查**接口契约与测试充分性**（字段降级、排序去重、测试盲点、文档一致性）。

**过程如实记录**：两路初版审查（安全侧 `edd0899b`、契约侧 `16e7727a`）都因**上下文超限**失败（`HTTP 400: The latest turn, system instructions and tools exceed the configured contextWindow`），原因是要求它们「通读全量 diff」。按「指定文件 + 指定疑点」收窄范围后重跑：安全侧 `e5a8c998` 返回实质报告；契约侧第一次重跑（`edd0899b` 复用）仍超限，改派 `9a779337` 后返回了**完整实质报告**。两路报告均已落地，无「由主流程替代审查者背书」的情形。

收窄审查粒度是本轮唯一的流程经验：给 subagent 的审查范围必须是「文件清单 + 编号问题」，不能是「通读区间内的全部改动」。

#### 采纳并修复

| 问题 | 证据 | 修复 | 回归用例 |
| --- | --- | --- | --- |
| Search 绕过身份池：`runDuckSearch` 未调 `ctx.selectIdentity`，`callUpstream` 因 `ctx.identityRoute?.identityId` 为空而退化到全局 queue（`src/app/http/context.js:72/96-141/148/164`），绕过 `IdentityPool.run` 的 per-identity `rps=1`（`src/duck/identity-pool.js:1857`）；而 `chat.js:1064`/`responses.js:635`/`compact.js:495` 都有这一步 | 源码调用链（契约审查） | `search-provider.js` 在 `callUpstream` 前 `await ctx.selectIdentity({ sessionKey: null, paidModel })`（无会话，不产生绑定） | 「上游调用前先选身份」断言调用次数、`{sessionKey:null, paidModel}` 与先后顺序；**「身份池回归」走真实 server + 真 IdentityPool**，断言响应头 `X-Duckai-Identity-Id`、该身份 `queueStats().requests >= 1`、`listBindings().total === 0`、upstream 日志 `identityId` 一致 |
| Search 未传 `paidModel`：`chat.js:1065-1067` 用 `config.duck.allowPaidModels === true && resolved.model.paid` 决定 `selectIdentity({paidModel})`，Search 只传 `{sessionKey:null}` → `context.js:98` 默认 `paidModel=false` → `identity-pool.js:1274` 的 `_candidates(false)` 只挑 free 身份。付费 `searchModel` + `allowPaidModels=true` 时会拿 free 身份跑付费模型 | 契约审查 | 新增 `resolveSearchModelDetails(config)` 返回 `{ id, paid }`，`runDuckSearch` 与 `chat.js` 同口径计算 `paidModel` | 「paidModel 与 chat.js 同口径」三组二维用例（付费+开启→`true`，付费模型+开启→`false`，默认→`false`），并先断言 `resolveSearchModelDetails` 的 `{id, paid}` |
| `isPrivateIPv4` 用 `a===192 && b===0` 把整个 `192.0.0.0/16` 拒掉（注释只写了两个 /24），`192.0.3.0/24` 起是已分配的全局单播 | 安全审查 + 复核 | 收紧为 `octets[2]===0 \|\| octets[2]===2` | 「文档段边界正确」包含 `192.0.3.1`/`192.0.9.9`/`192.0.255.254` 放行 |
| 6to4（`2002::/16`）与 NAT64 well-known prefix（`64:ff9b::/96`）内嵌的 IPv4 未解码，`2002:a9fe:a9fe::` 等价于 `169.254.169.254` | 安全审查 | 新增 `embeddedTransitionIPv4`，解出嵌入 IPv4 后复用 `isPrivateIPv4`；Teredo 等带位翻转的机制不做推断（猜错会误杀公网） | 「6to4 / NAT64 内嵌私网被拦，公网不误拦」5 拦 4 放 |
| 响应体读取阶段的超时不会被映射成 504：`AbortSignal.timeout()` 的 abort reason 是 `TimeoutError`（DOMException code 23，实测），而 `src/openai/errors.js:128` 的 `isAbortError` 只认 `AbortError`/`AbortSignal`/`ABORT_ERR`，异常会以非 `OpenAIError` 逃逸成 500 | 安全审查 + 实测 `reason.name` | `fetch-document.js` 新增 `mapReadFailure` 包住 `readBodyWithLimit`：超时 → 504 `fetch_timeout`，客户端断开 → 原样抛（server 记 499），`OpenAIError`（含 413）原样透传 | 「读体阶段超时 → 504 `fetch_timeout`」用「只发响应头不结束响应体」的本地站点触发 |
| `toIsoDate` 解析失败时返回 `text.slice(0, 40)` 原文，与 `docs/API.md` 承诺的「`date` 为 ISO 日期或 `null`」不符 | 主流程源码核查 | 解析失败返回 `null`；不再把不可解析的原文伪装成日期 | 「`date` 矩阵」的自由文本分支（`Sep 2024 前后`、`最近一周`） |
| **`toIsoDate` 时区 off-by-one**：`new Date('September 01, 2024')` 按**本地时区午夜**解析再 `toISOString()` 转 UTC，在 UTC+8 部署上得到 `2024-08-31`（早一天）。实测证据：`TZ=Asia/Shanghai` 下 `new Date('September 01, 2024').toISOString().slice(0,10) === '2024-08-31'`，同一表达式在 UTC-4 得到 `2024-09-01`。上游实测 `published` 正是 `"September 01, 2024"`（§2.69.5），因此这不是理论风险 | 契约审查 + 实测复现 | `toIsoDate` 全面重写：英文长日期（含缩写）与 ISO date-only 一律走 `Date.UTC` + 回读校验（`date.getUTCFullYear/Month/Date` 与入参比对，防止 `2024-02-31` 被滚成 3 月 2 日）；只有带显式时区（`Z`/`±HH:MM`）的字符串才按真实 instant 走 `new Date` | 「`date` 矩阵」10 条固定值断言 + 显式时区用例（`2024-09-01T23:30:00-04:00` → `2024-09-02`）。**未给 `npm test` pin `TZ`**：生产实现必须与运行时区无关，pin 只会掩盖缺陷。双时区实跑：UTC-4 与 `TZ=Asia/Shanghai` 均 40/40 通过 |
| `count` 在 `docs/API.md` 只写「1–50，默认 10」，易被读成承诺条数 | 契约审查 | 文档补「是返回条数上限，不承诺凑满」；实现不变（补齐只能靠编造） | 文档改动，无新增用例 |
| Search 响应会新增 `X-Duckai-Identity-Id` / `X-Duckai-Identity-Label` 头（`context.js:128-138`），等于向 API key 持有者暴露池内身份 id 与标签 | 契约审查 | **不特殊处理**，与 `/v1/*` 其他端点一致（`chat`/`responses`/`compact`/`images` 都走同一 `selectIdentity`）；仅在文档中记录为知情项 | e2e 用例直接断言该头存在，把行为固化下来 |

**反向验证的范围要说清**：上一批 4 个用例（`192.0.0.0/16` 边界、6to4/NAT64、读体超时、`date` 降级）做过 `git stash` 反向验证——撤掉三处源码修复后重跑，这 4 例全部失败（`stash pop` 已恢复），证明它们确实覆盖到缺陷而不是空跑。

本轮新增的两例（`paidModel` 二维、e2e 身份池）**未做 stash 反向验证**：`paidModel` 用例是对 `selectIdentity` 入参的直接断言，e2e 用例断言的是响应头 `X-Duckai-Identity-Id`、该身份 `queueStats().requests`、`listBindings().total` 与 upstream 日志 `identityId` 四个可观察量——若 `selectIdentity` 被移除，`identityRoute` 为空、这四个量都会同时不成立。时区修复另有独立证据：旧实现在 `TZ=Asia/Shanghai` 下把 `September 01, 2024` 判成 `2024-08-31`，新实现在 UTC-4 与 UTC+8 下都返回 `2024-09-01`。

#### 经复核**不成立**（不采纳）

| 审查意见 | 反证 |
| --- | --- |
| 压缩炸弹可绕过 `maxBytes` | undici 透明解码 `content-encoding`，`response.body` 给的是**解压后**流，`total += value.byteLength` 统计的就是解压后字节；`content-length` 预检读到压缩长度只会更早拒绝 |
| 重定向 `hop >= maxRedirects` 有 off-by-one | `maxRedirects=0` 允许初始请求、遇首个 3xx 即拒，语义正确；`maxRedirects=5` 恰好允许 5 跳 |
| `allowPrivateNetwork` 提前 return 会短路协议/凭据校验 | 提前 return 位于协议（`url-policy.js:137`）、内嵌凭据（`:140`）、hash 清理（`:143`）之后 |
| `ctx.proxy` 未注入，Fetch 与 `need_content` 会绕过代理直连 | `src/http/server.js:306` 的 `baseContext` 含 `proxy`，`src/app/http/context.js:52` 的 `...baseContext` 已并入 ctx；`web-tools/index.js` 与 `search-provider.js` 的代理分支有效 |
| `extractSummaries` 固定取第一个 `summaries` 块，会取错 | 实现从**最后一个**候选块向前遍历，`JSON.parse` 失败 `continue`，只接受 `summaries` 为数组的块 |
| `orderSourcesForResults` 之后结果不足 `count` 时应补齐 | `count` 是上限而非承诺条数；补齐只能靠未引用的候选或编造，前者已在 `orderSourcesForResults` 里按上游顺序追加，后者违反「不伪造」 |

#### 已知限制（未修，记录取舍）

- **DNS 重绑定 TOCTOU**：`assertUrlAllowed` 解析一次、`fetchImpl` 连接时再解析一次，攻击者可用 TTL=0 的权威 DNS 让两次结果不同。**未能修**：Node 内置 `globalThis.fetch` 不接受 undici 8.x 的 dispatcher（实测 `UND_ERR_INVALID_ARG: invalid onRequestStart method`），而 `src/duck/proxy.js:492` 显式丢弃 `dispatcher`，因此无法在当前 fetch 抽象层固化 IP。彻底修复需自建 undici Agent 并同时处理代理/直连与 SNI/Host，属于出网层重构，超出本端点范围。**不采用「连接前再校验一次」**：它只缩小窗口不消除，且制造虚假的安全感。
- **走代理时代理侧的解析不受本地策略约束**：SSRF 校验基于本机 DNS 解析，实际连接由代理完成时，代理可自行解析到内网。这是部署前提，不是代码缺陷。
- **风险主体**：`/v1/*` 已强制 Bearer API key（`src/app/routes/v1/index.js:32`），上述 SSRF 是「默认拒绝」的纵深防御，不等于对持有有效 key 的调用方的访问控制。
- **Readability 抽取质量**：Cloudflare 挑战页、纯 JS 渲染站点未实测（见 2.69.5）。
- **`need_content=true` 会抓取全部 `count` 条结果**：包括模型正文未引用、仅由 `orderSourcesForResults` 按上游顺序补齐的条目。`count=10` 时一次 API 调用最多发出 10 个出网请求（`contentConcurrency` 限并发，不限总量），因此 SSRF 面随 `count` 线性放大。**本轮不改**：DeepSeek 契约里 `need_content` 覆盖全部返回条目，只抓被引用条目会让未引用条目的 `content` 恒为空，反而违反契约。缓解手段是 `url-policy.js` 的默认拒绝（含 6to4/NAT64 解码、逐跳重定向复核）与 `webTools.maxBytes`/`timeoutMs`，调用方可用更小的 `count` 自行收敛。

#### 审查覆盖不到的（未覆盖，不声称已验证）

- **e2e 身份池用例的边界**：它证明「真实 server + 真实 IdentityPool 下，`/v1/tools/search` 会拿到池内身份并走该身份的队列」。它不证明并发场景下的 `rps=1` 节流时序（单请求无法观察排队），也不覆盖 `paidModel=true` 时 `_candidates(true)` 挑订阅身份的完整链路（离线环境没有 subscribed 身份）。
---

## 2.70 v2.71 连接测试：侧栏溢出与图文压缩（2026-12-05）

> 本节对应 `origin/main` 的连接测试与压缩修复；与上一节 Search/Fetch 是同一版本下并行开发的两组改动，合入时统一重编号以避免重复。

**用户诉求（原文要点）**：playground「连接测试」实测发现两个问题——
> （1）左侧会话预览列表超出侧栏，显示不完整；
> （2）右侧「压缩会话」点击后，上下文摘要没放在会话最底部而出现在会话中央，且压缩内容不完整、跳过了图片。
> 要求先检查分析原因，再计划修复。

### 2.70.1 根因

| # | 现象 | 根因 | 性质 |
| --- | --- | --- | --- |
| 1 | 会话列表超出侧栏被裁切 | Radix `ScrollArea` 的 Viewport 内部还有一层 **Content**，其内联样式为 `display: table; min-width: 100%`（用于测量 scrollWidth）。table 布局按内容撑开宽度；会话卡片的 `session id` 是连续长字符串（`sess_` + 24 hex），无换行点时把内容宽度撑到侧栏之外，溢出部分被 Root 的 `overflow-hidden` 裁掉 | 前端布局缺陷 |
| 2 | 摘要卡出现在会话中央 | 前端按 `summary.anchorIndex`（= `coveredMessageCount`）把摘要卡插在「被覆盖历史之后、保留消息之前」。手动压缩固定保留最近 `keepRecentMessages`（默认 6）条，因此摘要必然落在中部。这是 v2.19 的既定设计，不是渲染错误，但与「已压缩的历史在末尾汇总」的阅读预期相反 | 设计取舍需改 |
| 3 | 压缩跳过图片（通道丢失） | 两级丢弃：`src/openai/compact.js` 的 `summarizeConversation` 只把消息映射成 `{role, content}`；`src/duck/compact.js` 的 `summarizableMessages` 只保留文本，纯图片消息被过滤。且 duck.ai 原生 `POST /duckchat/v1/summarize` 的 `newMessages[]` 只接受 `{role,text}`，**结构上无法携带图片** | 后端缺陷 + 上游能力限制 |
| 4 | 压缩内容不完整（长历史） | chat 回退路径的 `fitTranscript` 把超预算转写文本裁成「只保留尾部」，早期历史被静默丢弃，仅留一行 `[...earlier conversation truncated...]` | 后端缺陷 |
| 5 | 重复压缩重复摘要旧历史 | 每次手动压缩都从会话起点重新 `splitForCompact`，`coveredMessageCount` 被覆盖为本轮条数；第二次压缩会把已压缩前缀再摘要一遍，下一轮 chat 也会重发该前缀 | 后端缺陷 |

### 2.70.2 修复

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 前端布局 | `webapp/src/components/ui/scroll-area.tsx` | 新增 `viewportClassName` 参数：Radix 的 `display:table` 在 **Viewport 的子级 Content** 上（不在 Viewport 本身），原先把 `[&>div]:!block` 写在 ScrollArea 根节点上只命中 Viewport，规则实际未生效（真实浏览器实测卡片仍 306.7px > 容器 255px）。新增参数后可把规则精确下钻到 Content |
| 前端布局 | `webapp/src/app/pages/playground.tsx` | `SessionsPanel` 根节点与列表容器加 `w-full min-w-0 overflow-hidden`；ScrollArea 传 `viewportClassName="[&>div]:!block"`；标题行补 `min-w-0`；**session id 改为独立块级行**（`mt-0.5 block w-full min-w-0 max-w-full break-all`），与「模型 · N 条 · 时间」分行显示；元信息行 `min-w-0`，`·`/条数/时间 `shrink-0` |
| 前端位置 | 同上 | 删除 `summaryAnchorIndex` 的三处插入分支，改为 `showSummaryCard` 固定渲染在 `messages.map` 之后、流式 `draft` 之前；移除 `Fragment` 导入 |
| 前端类型 | `webapp/src/app/lib/types.ts` | `SessionSummaryInfo` 补 `anchorIndex` / `anchorMessageId` / `trigger` / `imageCount` / `chunks` |
| 协议层 | `src/duck/compact.js` | `summarizableMessages` 保留 `images` 与 image-only 消息；新增 `countMessageImages`；`serializeMessages` 追加 `[图片 xN]`；删除 `fitTranscript`，新增 `chunkMessages`（按完整消息切块，单条超预算抛 413 `summary_input_too_large`）；含图强制跳过原生（`fallbackReason: 'multimodal_history'`）；`summarizeWithChat` 双路径（含图 → `renderHistoryPdf` 单次 chat 带 files；纯文本 → 分块滚动合并） |
| PDF 严格模式 | `src/openai/context-pdf.js` | 新增 `strictImages`：图片解码失败 / 格式不受支持 / 嵌入抛错 / 嵌入数与计划不一致 → 抛 `summary_image_incomplete`；修正 `PdfCapacityError` 硬编码覆盖 `detail.code` 的缺陷 |
| OpenAI 层 | `src/openai/compact.js` | `summarizeConversation` 保留 `images`、注入 `renderHistoryPdf`（`strictImages:true`，≤15 页）、支持 `coveredMessageCount` 累计；错误映射 502 `summary_image_incomplete` / 413 `summary_pdf_capacity_exceeded`；`normalizeSummary` 透传 `imageCount` / `chunks` / `contextPdf`（只存元数据） |
| 持久化 | `src/admin/sessions.js` | `normalizeSessionSummary` 透传 `imageCount` / `chunks` / `contextPdf`（**集成测试抓出的缺陷**：此前只加在 OpenAI 层，落库时被丢弃） |
| 管理路由 | `src/admin/routes/sessions.js` | 压缩切分改用 `src/openai/compact.js` 的共享 `planCompactionSplit`（区分 `history` / `recent` / `uncovered`，并携带消息 id）；已有可用摘要时发送 `摘要 + 全部 uncovered`，只有本轮新摘要成功后才发送 `recent`；`handleSessionSummary` 保留新元数据与 `contextPdf` |
| 审查补强 | `src/openai/compact.js` / `src/admin/sessions.js` / `src/openai/chat.js` | 覆盖边界失效（`covered > length`、锚点丢失、重试截断）时摘要标记不可用并从 0 重建；`prepareRetry` 同步清摘要；自动压缩与 `/v1` catch 通过 `assertCompactionFallbackAllowed` 重抛严格错误 |

契约与错误码详见 [COMPACT.md](COMPACT.md) §7。

### 2.70.3 实测结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 协议层摘要（含图 PDF、缺渲染器、渲染失败、分块不截断、真实预算、单条/既有摘要超预算 413） | `node --test --test-isolation=none tests/compact.test.js tests/compact-semantics.test.js` | **26 / 26 PASS** |
| 会话压缩（含图透传、累计覆盖、下一轮不重发旧前缀） | `node --test --test-isolation=none tests/compact-session.test.js` | **8 / 8 PASS** |
| 压缩边界（uncovered 不丢、retry 失效、covered>len、不重复摘要、自动严格图片错误、PATCH 保留 PDF） | `node --test --test-isolation=none tests/compact-bounds.test.js` | **8 / 8 PASS** |
| 管理后台 → 真实 `src/duck/compact.js` → 真实 PDF 集成链路 | `node --test --test-isolation=none tests/compact-images-http.test.js` | **2 / 2 PASS** |
| 真实上游脚本判定纯函数（离线，无网络） | `node --test --test-isolation=none tests/live-image-pdf-verdict.test.js` | **9 / 9 PASS** |
| 前端摘要卡位置与 session id 换行 | `node --test --test-isolation=none tests/web-compact.test.js tests/web-compact-v212.test.js` | **5 / 5 PASS** |
| 构建产物 | `npm run build:web` | 成功（`web/assets/index-D7a3aI_S.js`） |
| 构建契约 | `node scripts/build-check.mjs` | **16 passed, 0 failed** |
| 全量 | `npm test` | **647 / 647 PASS，fail 0**（duration 309.7 s） |

集成测试实际取到的证据（`tests/compact-images-http.test.js`）：

- `summary.coveredMessageCount === 8`（`keepRecentMessages: 2`，共 10 条）；
- `summary.imageCount === 1`、`summary.chunks === 1`；
- `summary.contextPdf = { filename: 'conversation-context.pdf', pages ≥ 1, bytes > 0, imageCount: 1 }`；
- 摘要 chat 请求的最后一个 message 带 `files[0]`，`mimeType === 'application/pdf'`、`filename === 'conversation-context.pdf'`，base64 解码后前 4 字节为 `%PDF`；
- 落库摘要的 JSON 中不含 PDF base64（`JVBERi` 前缀）；
- WebP 图片（存储层接受、pdf-lib 无法嵌入）→ HTTP **502 `summary_image_incomplete`**，且 `session.summary` 保持 `null`，证明失败不落库、不降级成无图摘要。

### 2.70.4 视觉验收（离线 mock 网关）

用 `tests/helpers/test-server.js` 的 `startTestServer`（真实 `src/http/server.js` + `MockDuckClient` + 临时 dataDir）启动本地网关，
用本机 Chrome（headless + CDP，`Page.captureScreenshot` + `Runtime.evaluate`）打开 `#/chat`，
会话含 10 条消息与 1 张图，已手动压缩（覆盖 8 条）。全程离线，未访问真实 `duck.ai`。

实测数值（1440×900 与 1024×900 两次结果一致）：

| 指标 | 实测值 |
| --- | --- |
| 侧栏宽度 `aside` | 240 px |
| 列表 Radix Viewport | 255 × 721.5 px |
| Content `display` / `min-width` | `block` / `100%`（覆盖生效） |
| Content `scrollWidth` / `clientWidth` | 255 / 255 → **无横向溢出** |
| 会话卡片 | `x 248, w 239, right 487` → 完全在容器内 |
| 元信息行 | `y 223.5 → bottom 238.5`，文本 `gpt-5.4-mini·10 条16 分钟前` |
| session id | `y 240.5`（低于元信息行 bottom 238.5，确认已换行），`w 217, right 476`（不越出卡片），`display: block`，文本完整 `sess_99bbbd5d14440a9839841e5f`（未截断） |
| 摘要卡前一个兄弟节点 | `DIV.group flex items-start gap-3.5 py-1`，文本含「你好，世界！」→ 摘要卡紧跟在最后一条历史消息之后 |
| 摘要卡展开后文本 | `上下文摘要 · 覆盖 8 条消息 / 节省 6 字符收起摘要- 摘要：…复制摘要编辑摘要清除压缩` |

| 检查项 | 结果 |
| --- | --- |
| 桌面视口（1440×900）：长 session id 独立成行、完整可读、列表无横向溢出 | **PASS** — `docs/screenshots/v271-sidebar-desktop.png` |
| 中宽视口（1024×900）：侧栏可见时同样无溢出 | **PASS** — `docs/screenshots/v271-sidebar-narrow.png` |
| 摘要卡位于最后一条历史消息之下、输入框之上；展开显示「覆盖 8 条消息」 | **PASS** — `docs/screenshots/v271-summary-card.png` |

> 窄于 `lg` 断点时侧栏是隐藏抽屉（`-translate-x-full`），不参与布局，因此未做 400px 视口断言；
> `docs/screenshots/v271-sidebar-narrow.png` 为 1024×900。（该目录已在 `.gitignore`，截图仅作本地证据。）

### 2.70.5 未覆盖与未验证

- **全量**：`npm test` → **647 / 647 PASS，fail 0**（duration 309.7 s；基线 626，本次新增 `tests/compact-bounds.test.js` 8 例、`tests/live-image-pdf-verdict.test.js` 9 例、`tests/compact.test.js` +2 例、`tests/web-compact-v212.test.js` +2 例）。
- **本轮修正的自身误判**：侧栏的首版修复（把 `[&>div]:!block` 写在 ScrollArea 根节点）实际未生效——Radix 的 `display:table` 在 Viewport 的子级 Content 上；仅靠 jsdom 的 `className` 断言无法发现。已改为 `viewportClassName` 精确下钻，并由真实 Chrome 几何量确认（见 §2.70.4）。
- **上游能否读懂 PDF 里的图片：已验证（2026-12-05，`gpt-6-luna`）。** 方法：用 `pngjs` 生成两张 128×128 纯色 PNG（红、蓝），
  历史文本中**不出现任何颜色词**，两张图只挂在 `messages[].images[]` 上，经 `createContextPdf({strictImages:true})`
  渲染成 3 页 PDF（`imageCount=2`）后作为 `files` 发送，要求模型按原顺序只报主色。
  - 正序（红→蓝）→ 模型回答 `1: red 2: blue`；
  - **反序对照（蓝→红）→ 模型回答 `1: blue 2: red`**。
  颜色随图片顺序变化而正确改变，且文本未给任何颜色线索，说明模型确实读取了 PDF 内嵌像素，排除了“套模板/编造”。
  脚本：`scripts/live-image-pdf-check.mjs`（`--order rb|br`、`--proxy`、`--out`）。
  证据：`data/tmp/live-image-pdf-check.json`、`data/tmp/live-image-pdf-check-br.json`。
  > 该脚本在本轮审查后改为**严格 JSON 判定**（`{"colors":[...]}`）+ 明确退出码（PASS=0 / FAIL或INCONCLUSIVE=1 / BLOCKED=2）；
  > 上面的两次真实调用发生在改版前，原始回答为 `1: red 2: blue` / `1: blue 2: red`，语义结论不变，但不再用旧正则重新判定。
  > 限制：仅验证了 `gpt-6-luna` + 纯色图 + 3 页 PDF 这一组合；不代表所有模型、复杂图像、超大 PDF 同样成立。
  > 直连被上游以 **HTTP 451** 拒绝（地区限制），经本地代理 `127.0.0.1:10808` 才成功；这是网络可达性问题，与图片通道无关。
- **真实部署 page-check 未跑**：工作区无 `data/config.json`（无 adminToken/apiKey）、无运行中的真实网关；
  本轮改用离线 mock 网关完成 HTTP 与视觉验收，未对真实部署执行 `scripts/page-check.mjs`。
- 含图摘要**不分块**：单次渲染 ≤15 页，超限返回 413 `summary_pdf_capacity_exceeded`，不做多 PDF 拼接。
- **摘要 PDF 只支持 PNG/JPEG 嵌入**：WebP 在普通聊天可用，但摘要路径显式 502 `summary_image_incomplete`；本轮未引入 WebP 解码依赖。
- **摘要是有损的**：`maxSummaryChars` 仍为硬上限；分块只保证输入不被截尾，不保证语义无损；未设置摘要调用总数/内存硬上限。
- **审查建议未全部采纳**：未重构通用 `ScrollArea` 为 `disableImplicitContentElement` + `Content` 显式 API（现有 `viewportClassName` 已通过真实几何验证）；
  未为 jsdom 套件新增 CDP/Playwright 浏览器测试（真实 Chrome 几何验收为本轮手工执行，不进 CI）；
  未将大图片内存峰值做成可配置硬限额。以上均为有意取舍，不是已修复项。
- 前端摘要卡 UI 只展示「覆盖 N 条消息」与「节省 X 字符」，未展示图片数（本轮未新增 UI）。

---

## 2.71 v2.72 动态模型目录：彻底去硬编码重构（2026-12-30）

### 2.71.1 变更摘要

- **零硬编码模型表**：彻底移除 `DUCK_MODELS`、`FREE_MODEL_IDS`、`PAID_MODEL_IDS`、`COMPACTION_MODELS`、`COMPACTION_INTERNAL_ONLY`、`COMPACTION_SUPPORTED_MODELS`、`MODEL_CONTEXT_TOKENS`、`getStaticCatalog()` 与内置 `gpt-6` 别名表；新增静态防回归单测守卫 `tests/dynamic-model-catalog.test.js`。
- **唯一目录来源 `GET /duckchat/v1/models`**：`DuckClient.fetchModels` 无需 VQD 挑战即可拉取上游 `models[]`、`attachmentLimits` 与 `newChatDefault`；`ModelCatalogStore`（`src/duck/models.js`）将快照持久化到 SQLite `meta`（`model_catalog.snapshot`）。
- **刷新与冷启动契约**：启动加载 SQLite 缓存并刷新上游；后台每 15 分钟（`config.models.catalog.refreshIntervalMs=900000`）带 `If-None-Match` 刷新（复用 `304`）；并发刷新单飞去重；空目录 15s 冷却后懒刷新；手动 `POST /admin/api/models/refresh` 强制刷新。冷启动无缓存且上游不可达时 `/v1/models` 返回空数组（`catalog_source: "empty"`），依赖模型的端点返回 HTTP 503 `model_catalog_unavailable`。
- **自学习压缩**：纯文本历史默认乐观尝试原生 `/summarize`；遇到 404 / `ERR_MODEL_UNAVAILABLE` 自动回退 chat 摘要并持久化到 SQLite `model_catalog.summarize_unsupported`（24h TTL；手动刷新清空重学）；动态更新 `compaction_supported` / `session_limit_behavior`。
- **动态能力生效**：免费/付费档位完全由上游 `accessTier` 推导；默认模型跟随 `newChatDefault.modelId` → 首个免费 → 首个；请求侧按路由身份 tier 按 `reasoningEffortAccess` 过滤/降级 `reasoning_effort`；PDF 页数上限由 `attachmentLimits[tier].files.maxPagesPerFile` 动态推导（`config.context.pdfSpill.maxPages` 显式覆盖优先）。
- **前端与脚本**：`webapp/` 模型配置页、连接测试、生图页与示例页移除硬编码模型 ID，新增动态目录状态徽章、`newChatDefault`、`attachmentLimits` 展示与手动刷新按钮；`scripts/page-check.mjs`、`scripts/limit-probe-gateway.mjs`、`scripts/limit-probe.mjs`、`scripts/smoke.js` 全部改为动态读取模型列表。

### 2.71.2 离线验证

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 前端构建 | `npm run build:web` | 成功（`web/assets/index-C65u6DRC.js`、`web/assets/index-fJ7cwoBQ.css`） |
| 构建契约 | `node scripts/build-check.mjs` | **16 passed, 0 failed** |
| 全量离线测试 | `npm test` | **700 / 700 PASS，fail 0**（duration 490.0 s；含 `dynamic-model-catalog.test.js` 8/8 及 jsdom 前端测试） |
| mock 冒烟 | `node scripts/smoke.js --mock --search` | **9 passed, 0 failed, 0 skipped** |

### 2.71.3 真实上游 Live 验收（隔离临时目录 + 本地代理 `127.0.0.1:10808`）

全程零对话额度消耗，不触碰用户 `data/` 配置与真实账号凭证：

| 检查项 | 实测结果 |
| --- | --- |
| `GET /v1/models`（首次实时拉取） | HTTP 200；`catalog_source: "upstream"`；`default_model: "gpt-6-luna"`；10 个 canonical 模型（`gpt-6.1-terra, gpt-6-luna, gpt-5.4-mini, gpt-6.2-sol, claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5, mistral-small-2603, tinfoil/gpt-oss-120b, tinfoil/gemma4-31b`；含 `duck-` 前缀共 20 项）；`attachment_limits`：`free=15 / plus=35 / pro=50` |
| `GET /admin/api/models` | HTTP 200；返回 10 个模型及 `catalog.source = "upstream"` |
| `GET /admin/api/models/config` | HTTP 200；`items = 10`；`catalog.source = "upstream"`；`catalog.newChatDefault.modelId = "gpt-6-luna"` |
| `POST /admin/api/models/refresh` | HTTP 200；`ok = true`；`catalogSource = "upstream"`；`modelCount = 10` |
| `node scripts/page-check.mjs`（不加 `--allow-upstream`） | **22 passed, 0 failed**（含 v2.11/v2.72 动态目录能力校验与手动 compact 校验；3 项依赖 Sync 恢复码的检查按预期 SKIP） |
| 断网重启（SQLite 缓存恢复） | 停止临时网关并将代理指向不可达 `127.0.0.1:1` 后重启：`GET /v1/models` 返回 HTTP 200，`catalog_source: "cache"`，10 个 canonical 模型完整可用，`default_model: "gpt-6-luna"` |

临时网关进程与临时数据目录已在验收结束后全部清理。

### 2.71.4 未覆盖项说明

- 本轮未消耗真实 duck.ai 对话额度进行人工浏览器点击验收；前端交互与渲染已通过 `build-check.mjs`（16/16）、`npm test` 中的全部 `web-*.test.js`（jsdom 挂载真实构建产物）以及 `page-check.mjs` 静态资源与 API 契约检查覆盖。
- 真实对话调用时不同模型对原生 `/summarize` 的实际 404 拉黑与后续自动回退行为，已通过 `tests/dynamic-model-catalog.test.js`（委托真实 `src/duck/compact.js#summarizeMessages`）离线验证。

---

## 2.72 v2.73 图片工坊：磁盘二进制存储、缩略图与按需加载重构（2027-01-02）

### 2.72.1 根因与重构方案

- **原问题**：`image_gallery` 表将完整图片以 base64 文本存在 SQLite `b64` 列，且 `GET /admin/api/images/gallery?limit=80` 一次性为全部 80 张图同时内嵌 `b64` 与 `dataUrl`（两份 base64），导致首屏响应达数百 MB、主线程解析卡顿、无法利用浏览器缓存与懒加载。
- **存储重构**（`src/db.js`、`src/admin/image-gallery.js`、`src/duck/image-convert.js`）：
  - SQLite `image_gallery` 仅保留轻量元数据及 `file_path`、`thumb_path`、`size_bytes`、`thumb_bytes`、`sha256`（新写入 `b64 = ''`）；
  - 原图二进制原子落盘到 `<dataDir>/images/orig/<id>.<ext>`，纯 JS 区域均值缩放生成 ≤480px JPEG 缩略图落盘到 `<dataDir>/images/thumb/<id>.jpg`（无原生依赖，兼容 Node 24 / Bun exe / Alpine Docker）；
  - 历史 `image_gallery.b64` 记录在启动后台分批（以及访问时按需）自动迁移落盘、清空 `b64` 并执行 `VACUUM` 回收库体积；缩略图按需懒生成并单飞去重；删除/批量删除同步清理磁盘原图与缩略图；访问原图或缩略图时若检测到磁盘原图 `ENOENT`，自动懒清理对应 SQLite 记录、残留缩略图与 `imageCache` 索引（仅缩略图缺失时自动重建；非 `ENOENT` I/O 错误不删库）。
- **读取与分发重构**（`src/app/routes/admin.js`、`src/admin/routes/images.js`、`src/openai/images-api.js`、`src/openai/image-cache.js`）：
  - `GET /admin/api/images/gallery`（默认 `limit=24`）、`GET /admin/api/images/gallery/:id`、`POST /admin/api/images/generate` 仅返回元数据与桶化 HMAC 签名 URL（`imageUrl`、`thumbUrl`、`downloadUrl`），严禁内嵌 `b64` / `dataUrl`；
  - 新增 `GET /admin/api/images/content/:id`（支持 `?sig=` 签名或管理鉴权、不记录 admin 访问日志、支持 `?variant=thumb|orig`、`?download=1`、强 `ETag` + `If-None-Match` 304、`Cache-Control: private, max-age=3600`）；
  - `/v1/images/content/:id?token=...` 同步改用 `gallery.readBinary()` 直接输出磁盘二进制与 `ETag`/304；`parentId` 微调与 `/v1/images/edits` 仍通过 `gallery.get(id, { includeB64: true })` 按需还原原图。
- **前端重构**（`webapp/src/app/pages/images.tsx`、`webapp/src/app/lib/types.ts`、`webapp/src/app/lib/format.ts`）：
  - 首屏改为 `limit=24&offset=0`，支持服务端防抖搜索、风格筛选与「加载更多」分页；
  - 网格卡片与微调参考预览加载 `thumbUrl`（`loading="lazy" decoding="async"`），Lightbox 弹窗按需加载原图 `imageUrl` 并显示文件大小，下载改走 `downloadUrl`。

### 2.72.2 实测验收结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 前端 TypeScript 检查 | `npm run typecheck` | **PASS（0 错误）** |
| 前端构建与契约 | `npm run build:web && node scripts/build-check.mjs` | **PASS（16 passed, 0 failed）** |
| 图片工坊专项测试 | `node --test --test-isolation=none tests/image-gallery.test.js` | **4 / 4 PASS**（含无 base64 断言、磁盘原图/缩略图、ETag 304、签名/Bearer 鉴权、`parentId` 回放、分页筛选、删除清理、旧版 `b64` 按需+批量迁移与 `VACUUM`） |
| 图片编辑与保活测试 | `tests/openai-images.test.js`、`tests/openai-image-edits-v270.test.js`、`tests/cdn-keepalive.test.js`、`tests/no-json-snapshots.test.js` | **37 / 37 PASS** |
| mock 冒烟 | `node scripts/smoke.js --mock --search` | **PASS（9 passed, 0 failed, 0 skipped）** |
| 全量离线测试 | `npm test` | **702 / 702 PASS，fail 0**（365.5 s） |

### 2.72.3 未覆盖项说明

- 本轮未在生产域名 `https://duckai.landmine.online` 或真实浏览器中对存量生产 `duckai.db` 执行实机点击验证；生产库升级后，旧版 `image_gallery.b64` 记录会在服务启动后台自动分批落盘并 `VACUUM`，首屏访问旧图时也可即时迁移并懒生成缩略图。
