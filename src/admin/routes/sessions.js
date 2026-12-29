import { generateId } from '../sessions.js';
import { guardConversation } from '../../openai/context-guard.js';
import {
  buildDuckMessages,
  cleanCitationText,
  composeSystemPrompt,
  createCitationFilter,
  createFirstEventGate,
  mergeImages,
  mergeSources,
  normalizeImage,
  normalizeToolCalls
} from '../../openai/chat.js';
import {
  assertCompactionFallbackAllowed,
  buildCompactedSystemPrompt,
  evaluateCompactionTrigger,
  getCompactConfig,
  parseCompactionMarkers,
  planCompactionSplit,
  summarizeConversation
} from '../../openai/compact.js';
import {
  ensureCatalogLoaded,
  resolveEffectiveTier,
  resolveModel,
  resolveReasoningEffort
} from '../../openai/models.js';
import { normalizeMessageImages } from '../../openai/image-context.js';
import { badRequest, conflict, normalizeFinishReason, notFound, toOpenAIError } from '../../openai/errors.js';
import { methodNotAllowed, requireMethod } from './helpers.js';
function sessionBusyError(sessionId) {
  const error = conflict(`Session "${sessionId}" is already streaming a response`, 'session_busy');
  error.headers = { ...(error.headers || {}), 'Retry-After': '1', 'X-Duckai-Retriable': 'true' };
  error.retriable = true;
  return error;
}

/* ------------------------------------------------------------------ */
/* Overview / health / models                                          */
/* ------------------------------------------------------------------ */




/**
 * v2.22 危险操作：把模型配置**全部**重置为默认值（覆盖参数 + 工具开关 + 严格模式）。
 * 前端「模型配置 → 危险操作」卡片使用，需要二次确认后调用。
 */

/**
 * v2.22 刷新模型目录/上游能力：
 * - 模型元数据是**内置静态表**（src/duck/models.js，随版本发布），无法从上游拉取；
 * - 本端点会重新读取上游 `/duckchat/v1/capabilities`（flags/实验）并返回快照，便于确认
 *   上游是否有新的实验/开关；同时返回当前模型数量与目录来源，避免误以为能"刷新模型列表"。
 */

/**
 * v2.21 模型配置页：每个模型的上下文/输出上限覆盖（默认 duck.ai 实测值）。
 *   GET  /admin/api/models/config  → { items:[{id,defaults,override,effective}], limits, defaults }
 *   PUT  /admin/api/models/config  ← { overrides: { modelId: { ... } | null } }（整体替换）
 */

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */




/* ------------------------------------------------------------------ */
/* Logs                                                                */
/* ------------------------------------------------------------------ */


/**
 * v2.24：日志下载。`GET /admin/api/logs/download?kind=upstream|admin&format=json|jsonl|csv`
 * 附件下载，包含当前缓冲区内的全部日志（受保留策略约束）。
 */

/**
 * v2.24：日志保留策略。
 *   GET  /admin/api/logs/retention → { maxEntries, maxAgeDays, upstreamCount, adminCount }
 *   PUT  /admin/api/logs/retention ← { maxEntries, maxAgeDays }（立即裁剪并持久化）
 */

/** v2.24：token 消耗总览（分模型 / 分身份×模型）。 */


/* ------------------------------------------------------------------ */
/* API keys                                                            */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/* Connection-test sessions                                            */
/* ------------------------------------------------------------------ */

/**
 * Validate per-turn overrides (model / reasoningEffort / webSearch / imageGeneration)
 * shared by session creation, messages and retry.
 * @returns {Record<string, any>} normalized override patch
 */
function validateTurnOverrides(ctx, body, { tier = null } = {}) {
  const patch = {};
  let resolvedModel = null;
  if (body.model !== undefined) {
    if (typeof body.model !== 'string' || !body.model.trim()) {
      throw badRequest('"model" must be a non-empty string', 'model');
    }
    resolvedModel = resolveModel(ctx.config, body.model, { ctx });
    patch.model = resolvedModel.id;
  }
  if (body.reasoningEffort !== undefined) {
    if (typeof body.reasoningEffort !== 'string') {
      throw badRequest('"reasoningEffort" must be a string', 'reasoningEffort');
    }
    const modelForEffort = resolvedModel || resolveModel(ctx.config, body.model !== undefined ? body.model : undefined, { ctx });
    const reasoning = resolveReasoningEffort(modelForEffort.model, body.reasoningEffort, {
      param: 'reasoningEffort',
      tier
    });
    patch.reasoningEffort = reasoning.effort;
  }
  for (const field of ['webSearch', 'imageGeneration']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'boolean') throw badRequest(`"${field}" must be a boolean`, field);
    patch[field] = body[field];
  }
  return patch;
}

/**
 * Validate session settings fields from a create/patch body.
 * @returns {Record<string, any>} patch with normalized values
 */
function validateSessionSettings(ctx, body, { isCreate = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }
  const patch = validateTurnOverrides(ctx, body);
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') throw badRequest('"title" must be a string', 'title');
    patch.title = body.title;
  }
  if (isCreate) {
    if (!patch.model) patch.model = resolveModel(ctx.config, undefined, { ctx }).id;
    if (!patch.reasoningEffort) patch.reasoningEffort = 'none';
    if (patch.webSearch === undefined) patch.webSearch = false;
    if (patch.imageGeneration === undefined) patch.imageGeneration = false;
  }
  return patch;
}

/**
 * Build a legal, alternating user/assistant history for DuckClient.
 * - filters non user/assistant roles
 * - drops failed assistant messages (error set) to avoid replaying them
 * - merges consecutive same-role messages so the upstream always sees alternation
 * @param {Array<Record<string, any>>} historyMessages
 * @param {{ appendUserContent?: string }} [options]
 * @returns {Array<{role: 'user'|'assistant', content: string}>}
 */
function buildConversation(historyMessages, { appendUserContent, appendUserImages = [] } = {}) {
  /** @type {Array<{id?: string, role: 'user'|'assistant', content: string, images?: Array<any>}>} */
  const conversation = [];
  const push = (role, text, images = [], id = undefined) => {
    const cleanImages = Array.isArray(images) ? images.filter(Boolean) : [];
    if ((!text || !text.trim()) && !cleanImages.length) return;
    if (conversation.length > 0 && conversation[conversation.length - 1].role === role) {
      const last = conversation[conversation.length - 1];
      last.content = [last.content, text].filter((part) => part && part.trim()).join('\n\n');
      if (cleanImages.length) last.images = [...(last.images || []), ...cleanImages];
      return;
    }
    conversation.push({
      ...(id ? { id } : {}),
      role,
      content: text || '',
      ...(cleanImages.length ? { images: cleanImages } : {})
    });
  };
  for (const message of Array.isArray(historyMessages) ? historyMessages : []) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    if (message.role === 'assistant' && message.error) continue; // never replay failed turns
    push(message.role, typeof message.content === 'string' ? message.content : '', message.images, message.id);
  }
  while (conversation.length > 0 && conversation[0].role === 'assistant') conversation.shift();
  if (appendUserContent !== undefined || appendUserImages.length > 0) {
    push('user', appendUserContent || '', appendUserImages);
  }
  return conversation;
}



async function handleSessions(ctx, parts) {
  await ensureCatalogLoaded(ctx);
  if (parts.length === 0) {
    if (ctx.method === 'GET' || ctx.method === 'HEAD') {
      ctx.json(200, { items: await ctx.sessions.listSessions() });
      return;
    }
    if (ctx.method === 'POST') {
      const patch = validateSessionSettings(ctx, ctx.body, { isCreate: true });
      // v2.29：创建时不预绑定身份。身份在**首次请求**按模型要求路由后再回填，
      // 避免「先绑到 free 身份 → 付费模型 403」。
      const session = await ctx.sessions.createSession(patch);
      ctx.json(201, { session });
      return;
    }
    throw methodNotAllowed(ctx, 'GET, POST');
  }

  // v2.31：批量删除连接测试会话
  if (parts.length === 1 && parts[0] === 'bulk-delete') {
    requireMethod(ctx, ['POST']);
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) throw badRequest('"ids" is required and must be a non-empty array', 'ids', 'ids_required');
    const deleted = [];
    const missing = [];
    for (const id of ids) {
      const ok = await ctx.sessions.deleteSession(id);
      if (ok) deleted.push(id);
      else missing.push(id);
    }
    ctx.json(200, { ok: true, deleted, missing, deletedCount: deleted.length });
    return;
  }

  const sessionId = decodeURIComponent(parts[0]);
  if (parts.length === 1) {
    if (ctx.method === 'GET' || ctx.method === 'HEAD') {
      const session = await ctx.sessions.getSession(sessionId);
      if (!session) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
      const compactConfig = getCompactConfig(ctx.config);
      const compactSplit = planCompactionSplit(buildConversation(session.messages), {
        keepRecentMessages: compactConfig.keepRecentMessages,
        summary: session.summary ?? null
      });
      ctx.json(200, {
        session,
        messages: session.messages,
        summary: session.summary ?? null,
        compactable: compactSplit.compactable
      });
      return;
    }
    if (ctx.method === 'PATCH') {
      const patch = validateSessionSettings(ctx, ctx.body);
      const session = await ctx.sessions.updateSession(sessionId, patch);
      if (!session) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
      ctx.json(200, { session });
      return;
    }
    if (ctx.method === 'DELETE') {
      const deleted = await ctx.sessions.deleteSession(sessionId);
      if (!deleted) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
      ctx.json(200, { ok: true });
      return;
    }
    throw methodNotAllowed(ctx, 'GET, PATCH, DELETE');
  }

  if (parts.length === 2 && parts[1] === 'compact') {
    requireMethod(ctx, ['POST']);
    await handleSessionCompact(ctx, sessionId);
    return;
  }

  if (parts.length === 2 && parts[1] === 'summary') {
    requireMethod(ctx, ['PATCH', 'POST', 'DELETE']);
    await handleSessionSummary(ctx, sessionId);
    return;
  }

  if (parts.length === 2 && parts[1] === 'messages') {
    requireMethod(ctx, ['POST']);
    await handleSessionMessage(ctx, sessionId);
    return;
  }

  if (parts.length === 4 && parts[1] === 'messages' && parts[3] === 'retry') {
    requireMethod(ctx, ['POST']);
    await handleSessionRetry(ctx, sessionId, decodeURIComponent(parts[2]));
    return;
  }

  throw notFound(`Unknown admin endpoint: ${ctx.method} ${ctx.pathname}`);
}

/**
 * POST /admin/api/test/sessions/:id/compact — force real summarization of the
 * older part of the conversation (v2.11). Returns the persisted summary.
 */
async function handleSessionCompact(ctx, sessionId) {
  const session = await ctx.sessions.getSession(sessionId);
  if (!session) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
  const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
  const compactConfig = getCompactConfig(ctx.config);
  const conversation = buildConversation(session.messages);
  const split = planCompactionSplit(conversation, {
    keepRecentMessages: compactConfig.keepRecentMessages,
    summary: session.summary ?? null
  });
  if (!split.history.length) {
    // 短会话没有可压缩历史：按 no-op 返回，前端显示“无需压缩”，不要把按钮点击变成错误。
    ctx.json(200, {
      ok: true,
      skipped: true,
      reason: 'nothing_to_compact',
      messageCount: session.messages.length,
      summary: session.summary ?? null,
      summaryChars: session.summary?.text?.length || 0,
      coveredMessageCount: split.coveredOffset,
      coveredPairCount: session.summary?.coveredPairCount || 0,
      trigger: 'manual',
      session
    });
    return;
  }
  const resolved = resolveModel(ctx.config, body.model !== undefined ? body.model : session.model || undefined, { ctx });
  if (typeof ctx.selectIdentity === 'function') {
    await ctx.selectIdentity({
      sessionKey: sessionId,
      paidModel: resolved.paid === true || resolved.model?.paid === true,
      rebindPaid: true
    });
  }
  const systemPrompt = composeSystemPrompt(ctx.config, resolved, []);
  let summary;
  try {
    const historyChars = split.history.reduce((sum, message) => sum + String(message.content || '').length, 0);
    // v2.66：仅真实 summarize 的慢分支需要 JSON 保活；短会话 no-op 保持快速返回。
    ctx.beginJsonKeepalive?.();
    summary = await summarizeConversation(ctx, {
      history: split.history,
      model: compactConfig.model || resolved.id,
      maxSummaryChars: compactConfig.maxSummaryChars,
      systemPrompt,
      previousSummary: session.summary || null,
      trigger: 'manual',
      savedChars: historyChars,
      tokenThreshold: session.pendingCompaction?.thresholdTokens ?? null,
      anchorId: split.history[split.history.length - 1]?.id || null,
      coveredMessageCount: split.coveredMessageCount
    });
  } catch (error) {
    ctx.logger?.warn?.('manual compact failed', { error: error.message, code: error.code || null });
    throw error;
  }
  const updated = await ctx.sessions.updateSession(sessionId, {
    summary,
    contextTrimmed: true,
    pendingCompaction: null,
    summaryInvalid: false
  });
  ctx.json(200, {
    ok: true,
    summary,
    summaryChars: summary.text.length,
    coveredMessageCount: summary.coveredMessageCount,
    coveredPairCount: summary.coveredPairCount,
    trigger: 'manual',
    session: updated
  });
}

/**
 * PATCH/DELETE /admin/api/test/sessions/:id/summary — edit or clear the
 * persisted compaction summary from the UI folding block (v2.12).
 */
async function handleSessionSummary(ctx, sessionId) {
  const session = await ctx.sessions.getSession(sessionId);
  if (!session) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
  if (ctx.method === 'DELETE') {
    const updated = await ctx.sessions.updateSession(sessionId, {
      summary: null,
      pendingCompaction: null,
      summaryInvalid: false
    });
    ctx.json(200, { ok: true, cleared: true, summary: null, session: updated });
    return;
  }
  const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
  const text = typeof body.text === 'string' ? body.text : typeof body.summary?.text === 'string' ? body.summary.text : '';
  if (!text.trim()) throw badRequest('"text" is required', 'text', 'invalid_summary');
  if (text.length > 20000) throw badRequest('"text" is too long (max 20000 chars)', 'text', 'invalid_summary');
  const previous = session.summary || {};
  const summary = {
    text: text.trim(),
    version: Number.isFinite(body.version) ? body.version : previous.version || 1,
    coveredMessageCount: Number.isFinite(body.coveredMessageCount)
      ? body.coveredMessageCount
      : previous.coveredMessageCount || 0,
    coveredPairCount: Number.isFinite(body.coveredPairCount) ? body.coveredPairCount : previous.coveredPairCount || 0,
    anchorId: body.anchorId ?? previous.anchorId ?? null,
    // v2.71：编辑摘要文本时保留覆盖边界，否则 UI 会丢失“已覆盖多少条”的语义。
    anchorIndex: Number.isFinite(body.anchorIndex)
      ? Math.max(0, Math.trunc(body.anchorIndex))
      : previous.anchorIndex ?? null,
    anchorMessageId: body.anchorMessageId ?? previous.anchorMessageId ?? null,
    imageCount: Number.isFinite(body.imageCount) ? body.imageCount : previous.imageCount ?? 0,
    chunks: Number.isFinite(body.chunks) ? body.chunks : previous.chunks ?? 1,
    baseCompactionId: body.baseCompactionId ?? previous.baseCompactionId ?? null,
    contextPdf:
      body.contextPdf && typeof body.contextPdf === 'object'
        ? body.contextPdf
        : previous.contextPdf ?? null,
    trigger: 'manual',
    savedChars: Number.isFinite(body.savedChars) ? body.savedChars : previous.savedChars || 0,
    tokenThreshold: Number.isFinite(body.tokenThreshold) ? body.tokenThreshold : previous.tokenThreshold ?? null,
    model: body.model ?? previous.model ?? null
  };
  const updated = await ctx.sessions.updateSession(sessionId, {
    summary,
    pendingCompaction: null,
    summaryInvalid: false
  });
  ctx.json(200, { ok: true, summary: updated?.summary ?? summary, session: updated });
}

/**
 * Shared SSE generation for one assistant turn (used by messages + retry).
 * Caller must hold the session stream lock and pass conversation ending with the
 * user prompt to answer.
 *
 * SSE: session → delta / reasoning / search / image → done | error
 * Pre-first-event failures append an error assistant message, record upstream
 * stats and re-throw (server turns it into an HTTP JSON error).
 */
async function generateAssistantReply(ctx, params) {
  const {
    sessionId,
    userMessage,
    conversation,
    resolved,
    reasoning: initialReasoning,
    webSearch,
    imageGeneration,
    retryOf = null
  } = params;
  ctx.log.model = resolved.id;
  // v2.33：连接测试的日志 sessionKey 用会话 id，便于与「会话历史/身份」对照
  if (ctx.log) ctx.log.sessionKey = sessionId;
  if (ctx) ctx.sessionKey = ctx.sessionKey || sessionId;
  let systemPrompt = composeSystemPrompt(ctx.config, resolved, []);
  if (ctx) ctx.systemPromptSnapshot = systemPrompt;
  // v2.11: compaction needs the routed identity (upstream summarize call).
  // v2.29：按模型是否需要订阅来路由；连接测试允许把已绑定的 free 身份改绑到订阅身份。
  const paidModel = resolved.paid === true || resolved.model?.paid === true;
  let identityRoute = null;
  if (typeof ctx.selectIdentity === 'function') {
    identityRoute = await ctx.selectIdentity({ sessionKey: sessionId, paidModel, rebindPaid: true });
    if (identityRoute?.identityId) {
      try {
        await ctx.sessions.updateSession(sessionId, {
          identityId: identityRoute.identityId,
          identityLabel: identityRoute.label ?? null
        });
      } catch (error) {
        ctx.logger?.warn?.('failed to persist session identity after routing', { error: error.message });
      }
    }
  }
  const reasoning = resolveReasoningEffort(
    resolved.model,
    initialReasoning?.requested ?? initialReasoning?.effort ?? 'none',
    {
      param: 'reasoningEffort',
      tier: resolveEffectiveTier(ctx)
    }
  );
  resolved.reasoning = reasoning;
  let activeConversation = conversation;
  let compactedInfo = null;
  let previousSummary = null;
  let sessionState = null;
  try {
    sessionState = await ctx.sessions.getSession(sessionId);
    previousSummary = sessionState?.summary ?? null;
  } catch {
    previousSummary = null;
  }
  const compactConfig = getCompactConfig(ctx.config);
  // v2.71：已有摘要时只对未被覆盖的历史做切分，避免重复摘要与重复发送旧前缀。
  // 旧摘要的覆盖边界失效（重试截断/covered 超出当前长度/锚点丢失）时 plan 会标记
  // summaryUsable=false，此时不得再注入旧摘要。
  const compactSplit = planCompactionSplit(conversation, {
    keepRecentMessages: compactConfig.keepRecentMessages,
    summary: previousSummary
  });
  const usableSummary = compactSplit.summaryUsable ? previousSummary : null;
  // 已有可用摘要：本轮热区是**全部未覆盖消息**，不是 split.recent。
  // 只发 recent 会丢掉“上次摘要之后、最近 N 条之前”的未覆盖历史。
  if (usableSummary) {
    systemPrompt = buildCompactedSystemPrompt(systemPrompt, usableSummary);
    activeConversation = compactSplit.uncovered.length ? compactSplit.uncovered : compactSplit.recent;
    compactedInfo = {
      compacted: true,
      summary: usableSummary,
      summaryChars: usableSummary.text.length,
      coveredMessageCount: usableSummary.coveredMessageCount,
      coveredPairCount: usableSummary.coveredPairCount,
      trigger: usableSummary.trigger
    };
    ctx.log.compacted = true;
    ctx.log.summaryChars = usableSummary.text.length;
    ctx.log.coveredMessageCount = usableSummary.coveredMessageCount;
  }
  if (compactConfig.enabled && compactSplit.compactable) {
    // 触发只看未覆盖热区：不能再拿全历史减 coveredPairCount，否则累计压缩后会每轮重复摘要。
    const triggerEval = evaluateCompactionTrigger({
      config: ctx.config,
      messages: compactSplit.uncovered,
      model: resolved,
      modelCatalog: ctx.modelCatalog || ctx.duck?.modelCatalog || null,
      client: ctx.duck || null
    });
    const shouldSummarize = params.forceCompact === true || triggerEval.should;
    if (shouldSummarize) {
      try {
        const historyChars = compactSplit.history.reduce((sum, message) => sum + String(message.content || '').length, 0);
        const summary = await summarizeConversation(ctx, {
          history: compactSplit.history,
          model: compactConfig.model || resolved.id,
          maxSummaryChars: compactConfig.maxSummaryChars,
          systemPrompt,
          previousSummary: usableSummary,
          trigger: params.forceCompact === true ? 'manual' : triggerEval.trigger || 'tokens',
          savedChars: historyChars,
          tokenThreshold: sessionState?.pendingCompaction?.thresholdTokens ?? null,
          anchorId: compactSplit.history[compactSplit.history.length - 1]?.id || null,
          coveredMessageCount: compactSplit.coveredMessageCount
        });
        await ctx.sessions.updateSession(sessionId, {
          summary,
          contextTrimmed: true,
          pendingCompaction: null,
          summaryInvalid: false
        });
        systemPrompt = buildCompactedSystemPrompt(systemPrompt, summary);
        activeConversation = compactSplit.recent;
        compactedInfo = {
          compacted: true,
          summary,
          summaryChars: summary.text.length,
          coveredMessageCount: summary.coveredMessageCount,
          coveredPairCount: summary.coveredPairCount,
          trigger: summary.trigger
        };
        ctx.log.compacted = true;
        ctx.log.summaryChars = summary.text.length;
        ctx.log.coveredMessageCount = summary.coveredMessageCount;
      } catch (error) {
        // 图片/PDF/输入预算等完整性错误必须显式上报，不能被“回退裁剪”吞掉。
        assertCompactionFallbackAllowed(error);
        ctx.logger?.warn?.('context compaction failed; falling back to trim', {
          error: error.message,
          code: error.code || null
        });
        ctx.log.compactError = error.message;
      }
    }
  }
  const guarded = guardConversation(activeConversation, systemPrompt, ctx.config?.context || {});
  if (guarded.trimmed) {
    ctx.log.contextTrimmed = true;
    void ctx.sessions.updateSession(sessionId, { contextTrimmed: true }).catch?.(() => {});
  }
  const duckMessages = buildDuckMessages({
    systemPrompt,
    conversation: guarded.messages,
    promptMode: ctx.config?.prompts?.mode
  });
  ctx.log.promptChars =
    systemPrompt.length + activeConversation.reduce((sum, message) => sum + message.content.length, 0);

  const assistantMessageId = generateId('msg_');
  const startedAt = Date.now();
  const textFilter = createCitationFilter();
  const reasoningFilter = createCitationFilter();
  const collected = { content: '', reasoning: '', sources: [], images: [], usage: null };
  let sourcesSent = 0;
  let imagesSent = 0;
  let writer = null;
  const pendingEvents = [];
  const gate = createFirstEventGate();

  const dispatch = (event) => {
    if (writer) {
      if (!writer.closed) writer.data(event);
    } else {
      pendingEvents.push(event);
    }
  };
  const dispatchFreshSources = () => {
    if (collected.sources.length <= sourcesSent) return;
    const fresh = collected.sources.slice(sourcesSent);
    sourcesSent = collected.sources.length;
    dispatch({ type: 'search', results: fresh });
  };
  const dispatchFreshImages = () => {
    if (collected.images.length <= imagesSent) return;
    const fresh = collected.images.slice(imagesSent);
    imagesSent = collected.images.length;
    for (const image of fresh) {
      dispatch({
        type: 'image',
        b64: image.b64,
        format: image.format,
        ...(Number.isFinite(image.width) ? { width: image.width } : {}),
        ...(Number.isFinite(image.height) ? { height: image.height } : {})
      });
    }
  };

  const handlers = {
    onTextDelta(text) {
      const cleaned = textFilter.process(text);
      if (!cleaned) return;
      collected.content += cleaned;
      dispatch({ type: 'delta', text: cleaned });
    },
    onReasoningDelta(text) {
      const cleaned = reasoningFilter.process(text);
      if (!cleaned) return;
      collected.reasoning += cleaned;
      dispatch({ type: 'reasoning', text: cleaned });
    },
    onSearchResults(results) {
      collected.sources = mergeSources(collected.sources, results);
      dispatchFreshSources();
    },
    onImage(image) {
      const normalized = normalizeImage(image);
      if (!normalized) return;
      collected.images.push(normalized);
      dispatchFreshImages();
    },
    onUsage(usage) {
      collected.usage = usage;
    },
    onToolCall() {},
    onToolResult() {},
    onError() {}
  };

  const wrappedHandlers = {
    onUpstreamAccepted() {
      gate.notify();
    }
  };
  for (const [key, handler] of Object.entries(handlers)) {
    wrappedHandlers[key] = (...args) => {
      if (key !== 'onError' && key !== 'onToolCall' && key !== 'onToolResult') gate.notify();
      handler(...args);
    };
  }

  const preKA = ctx.beginPreHeaderSSEKeepalive?.({}, { streamMode: 'admin-session' });
  let chatPromise;
  try {
    const taskFor = (messagesForCall) => (runtime) =>
      (runtime?.client || ctx.duck).chat(
        {
          model: resolved.id,
          messages: messagesForCall,
          reasoningEffort: reasoning.effort,
          webSearch,
          imageGeneration,
          signal: ctx.signal
        },
        wrappedHandlers
      );
    chatPromise = Promise.resolve(
      ctx.callUpstream(taskFor(duckMessages), {
        model: resolved.id,
        source: 'admin-test',
        onContextLimitRetry: async () => {
          // v2.11: upstream conversation-limit → try real compaction first; only
          // fall back to aggressive trim if summarization fails.
          const compactConfig2 = getCompactConfig(ctx.config);
          const previousSession2 = await ctx.sessions.getSession(sessionId).catch(() => null);
          const split2 = planCompactionSplit(conversation, {
            keepRecentMessages: compactConfig2.keepRecentMessages,
            summary: previousSession2?.summary ?? null
          });
          if (compactConfig2.enabled && split2.compactable) {
            try {
              const summary = await summarizeConversation(ctx, {
                history: split2.history,
                model: compactConfig2.model || resolved.id,
                maxSummaryChars: compactConfig2.maxSummaryChars,
                systemPrompt,
                previousSummary: split2.summaryUsable ? previousSession2?.summary ?? null : null,
                anchorId: split2.history[split2.history.length - 1]?.id || null,
                coveredMessageCount: split2.coveredMessageCount
              });
              await ctx.sessions.updateSession(sessionId, { summary, contextTrimmed: true });
              const retrySystemPrompt = buildCompactedSystemPrompt(systemPrompt, summary);
              compactedInfo = {
                compacted: true,
                summary,
                summaryChars: summary.text.length,
                coveredMessageCount: summary.coveredMessageCount
              };
              ctx.log.compacted = true;
              ctx.log.summaryChars = summary.text.length;
              ctx.log.coveredMessageCount = summary.coveredMessageCount;
              return taskFor(
                buildDuckMessages({
                  systemPrompt: retrySystemPrompt,
                  conversation: split2.recent,
                  promptMode: ctx.config?.prompts?.mode
                })
              );
            } catch (compactError) {
              assertCompactionFallbackAllowed(compactError);
              ctx.logger?.warn?.('compact-on-limit failed; falling back to trim', {
                error: compactError.message,
                code: compactError.code || null
              });
            }
          }
          const retryGuarded = guardConversation(conversation, systemPrompt, {
            ...(ctx.config?.context || {}),
            aggressive: true
          });
          ctx.log.contextTrimmed = true;
          const retryMessages = buildDuckMessages({
            systemPrompt,
            conversation: retryGuarded.messages,
            promptMode: ctx.config?.prompts?.mode
          });
          return taskFor(retryMessages);
        }
      })
    );
  } catch (error) {
    preKA?.stop?.();
    throw error;
  }

  const appendErrorAssistant = async (partial = {}) => {
    try {
      await ctx.sessions.appendMessage(sessionId, {
        id: assistantMessageId,
        role: 'assistant',
        content: partial.content || '',
        reasoning: partial.reasoning || '',
        reasoningEncrypted: partial.reasoningEncrypted === true,
        sources: partial.sources || [],
        images: partial.images || [],
        model: resolved.id,
        ts: Date.now(),
        latencyMs: Math.max(0, Date.now() - startedAt),
        queueWaitMs: ctx.log.queueWaitMs,
        finishReason: 'error',
        error: partial.error || 'upstream error',
        ...(retryOf ? { retriedFrom: retryOf } : {})
      });
    } catch (appendError) {
      ctx.logger?.warn?.('failed to append session error assistant message', { error: appendError.message });
    }
  };

  let outcome;
  try {
    outcome = await Promise.race([
      chatPromise.then((value) => ({ kind: 'done', value })),
      gate.promise.then(() => ({ kind: 'event' }))
    ]);
  } catch (error) {
    const preCommitted = preKA?.stop?.();
    // Failure before any upstream event: persist an error turn; if pre-header SSE was already
    // committed, send an SSE error frame + end instead of throwing for HTTP JSON status.
    const normalized = toOpenAIError(error);
    ctx.log.error = normalized.message;
    ctx.log.status = normalized.status;
    if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
    await appendErrorAssistant({ error: normalized.message });
    ctx.recordUpstream({
      status: normalized.status,
      error: normalized.message,
      errorDetail: normalized.errorDetail,
      model: resolved.id,
      latencyMs: Date.now() - startedAt,
      stream: true
    });
    if (!gate.fired && !preCommitted) throw error;
    writer = ctx.openSSE({}, { streamMode: 'admin-session' });
    ctx.log.stream = true;
    dispatch({ type: 'error', message: normalized.message, code: normalized.code ?? null, status: normalized.status });
    writer.end();
    return;
  }

  preKA?.stop?.();
  writer = ctx.openSSE({}, { streamMode: 'admin-session' });
  ctx.log.stream = true;
  dispatch({
    type: 'session',
    sessionId,
    userMessageId: userMessage.id,
    assistantMessageId,
    ...(retryOf ? { retryOf } : {})
  });
  for (const event of pendingEvents.splice(0)) writer.data(event);

  let result;
  if (outcome.kind === 'event') {
    try {
      result = await chatPromise;
    } catch (error) {
      const normalized = toOpenAIError(error);
      ctx.log.error = normalized.message;
      if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
      const latencyMs = Date.now() - startedAt;
      await appendErrorAssistant({
        content: collected.content,
        reasoning: collected.reasoning,
        sources: collected.sources,
        images: collected.images,
        error: normalized.message
      });
      dispatch({ type: 'error', message: normalized.message, code: normalized.code ?? null, status: normalized.status });
      writer.end();
      ctx.recordUpstream({
        status: normalized.status,
        error: normalized.message,
        errorDetail: normalized.errorDetail,
        model: resolved.id,
        latencyMs,
        stream: true
      });
      return;
    }
  } else {
    result = outcome.value;
  }

  const textTail = textFilter.process('', { flush: true });
  if (textTail) {
    collected.content += textTail;
    dispatch({ type: 'delta', text: textTail });
  }
  const reasoningTail = reasoningFilter.process('', { flush: true });
  if (reasoningTail) {
    collected.reasoning += reasoningTail;
    dispatch({ type: 'reasoning', text: reasoningTail });
  }
  if (!collected.content && typeof result?.content === 'string' && result.content) {
    const cleaned = cleanCitationText(result.content);
    if (cleaned) {
      collected.content = cleaned;
      dispatch({ type: 'delta', text: cleaned });
    }
  }
  if (!collected.reasoning && typeof result?.reasoning === 'string' && result.reasoning) {
    const cleaned = cleanCitationText(result.reasoning);
    if (cleaned) {
      collected.reasoning = cleaned;
      dispatch({ type: 'reasoning', text: cleaned });
    }
  }

  collected.sources = mergeSources(collected.sources, result?.sources);
  dispatchFreshSources();
  collected.images = mergeImages(collected.images, result?.images);
  dispatchFreshImages();

  // v2.12: parse server DONE markers (refresh hint / invalid / limit) and persist.
  const markerInfo = parseCompactionMarkers(collected.content || '');
  collected.content = markerInfo.text;
  let pendingCompaction = null;
  let summaryInvalid = false;
  if (markerInfo.summaryRefreshHint) {
    pendingCompaction = { ...markerInfo.summaryRefreshHint, updatedAt: Date.now() };
    ctx.log.pendingCompaction = pendingCompaction;
    void ctx.sessions
      .updateSession(sessionId, { pendingCompaction })
      .catch?.(() => {});
  }
  if (markerInfo.summaryInvalid) {
    summaryInvalid = true;
    ctx.log.summaryInvalid = true;
    void ctx.sessions.updateSession(sessionId, { summaryInvalid: true }).catch?.(() => {});
  }
  if (markerInfo.limitConversation) {
    ctx.log.limitConversation = true;
  }

  const latencyMs = Date.now() - startedAt;
  const assistantMessage = {
    id: assistantMessageId,
    role: 'assistant',
    content: collected.content,
    reasoning: collected.reasoning,
    reasoningEncrypted: result?.reasoningEncrypted === true,
    sources: collected.sources,
    images: collected.images,
    // v2.37：连接测试与「会话历史」共用同一套工具调用展示（位置/生图/联网）
    toolCalls: normalizeToolCalls({
      toolCalls: [...(collected.toolCalls || []), ...((result && result.toolCalls) || [])],
      approvals: (result && result.approvals) || [],
      images: collected.images
    }),
    model: resolved.id,
    ts: Date.now(),
    latencyMs,
    queueWaitMs: ctx.log.queueWaitMs,
    finishReason: normalizeFinishReason(result?.finishReason),
    identityId: ctx.log.identityId ?? null,
    identityLabel: ctx.log.identityLabel ?? null,
    ...(ctx.log.contextTrimmed ? { contextTrimmed: true } : {}),
    ...(compactedInfo
      ? {
          compacted: true,
          summaryChars: compactedInfo.summaryChars,
          coveredMessageCount: compactedInfo.coveredMessageCount,
          coveredPairCount: compactedInfo.coveredPairCount,
          compactTrigger: compactedInfo.trigger
        }
      : {}),
    ...(pendingCompaction ? { pendingCompaction } : {}),
    ...(summaryInvalid ? { summaryInvalid: true } : {}),
    ...(retryOf ? { retriedFrom: retryOf } : {})
  };

  // v2.31：写入会话历史（只读页面按身份分组展示）
  try {
    if (ctx.history?.record) {
      const transcript = [
        ...(Array.isArray(conversation) ? conversation : []).map((message) => ({
          role: message.role,
          content: message.content,
          ...(Array.isArray(message.images) && message.images.length ? { images: message.images } : {})
        })),
        {
          role: 'assistant',
          content: assistantMessage.content || '',
          reasoning: assistantMessage.reasoning || '',
          images: assistantMessage.images || [],
          sources: assistantMessage.sources || [],
          toolCalls: assistantMessage.toolCalls || []
        }
      ].filter((message) => message.role && (message.content === '' || message.content || (message.images && message.images.length)));
      ctx.history.record({
        identityId: ctx.log?.identityId || null,
        identityLabel: ctx.log?.identityLabel || null,
        sessionKey: sessionId,
        model: ctx.log?.model || resolved.id,
        systemPrompt,
        messages: transcript,
        ts: Date.now()
      });
    }
  } catch (error) {
    ctx.logger?.warn?.('failed to record conversation history', { error: error.message });
  }

  try {
    await ctx.sessions.appendMessage(sessionId, assistantMessage);
  } catch (error) {
    ctx.log.error = error.message;
    dispatch({ type: 'error', message: error.message, code: error.code || null, status: error.status || 400 });
    writer.end();
    return;
  }

  dispatch({
    type: 'done',
    message: assistantMessage,
    latencyMs,
    queueWaitMs: ctx.log.queueWaitMs,
    identityId: ctx.log.identityId ?? null,
    identityLabel: ctx.log.identityLabel ?? null,
    ...(compactedInfo
      ? {
          compacted: true,
          summaryChars: compactedInfo.summaryChars,
          coveredMessageCount: compactedInfo.coveredMessageCount,
          coveredPairCount: compactedInfo.coveredPairCount,
          compactTrigger: compactedInfo.trigger,
          summary: compactedInfo.summary
        }
      : {}),
    ...(pendingCompaction ? { pendingCompaction } : {}),
    ...(summaryInvalid ? { summaryInvalid: true } : {})
  });
  writer.end();
  ctx.recordUpstream({
    status: 200,
    model: resolved.id,
    latencyMs,
    stream: true,
    identityId: ctx.log.identityId ?? null,
    identityLabel: ctx.log.identityLabel ?? null
  });
}

/**
 * POST /admin/api/test/sessions/:id/messages — add one user turn and stream the
 * assistant answer (SSE: session → delta/reasoning/search/image → done|error).
 */
async function handleSessionMessage(ctx, sessionId) {
  ctx.log.endpoint = `POST /admin/api/test/sessions/${sessionId}/messages`;
  const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const userImages = normalizeMessageImages(body.images);
  if (!content && !userImages.length) {
    throw badRequest('"content" is required and must be a non-empty string', 'content', 'content_required');
  }

  const existing = await ctx.sessions.getSession(sessionId);
  if (!existing) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
  if (!ctx.sessions.beginStream(sessionId)) {
    throw sessionBusyError(sessionId);
  }
  try {
    const resolved = resolveModel(ctx.config, body.model !== undefined ? body.model : existing.model || undefined, { ctx });
    const reasoning = resolveReasoningEffort(
      resolved.model,
      body.reasoningEffort !== undefined ? body.reasoningEffort : existing.reasoningEffort || 'none',
      { param: 'reasoningEffort' }
    );
    const webSearch = body.webSearch !== undefined ? body.webSearch === true : existing.webSearch === true;
    const imageGeneration =
      body.imageGeneration !== undefined ? body.imageGeneration === true : existing.imageGeneration === true;

    const effectiveContent = content || '请查看我发送的图片。';
    const conversation = buildConversation(existing.messages, {
      appendUserContent: effectiveContent,
      appendUserImages: userImages
    });
    // Persist the user turn first (auto-title happens on the first user message).
    const userMessage = await ctx.sessions.appendMessage(sessionId, {
      role: 'user',
      content: effectiveContent,
      ...(userImages.length ? { images: userImages } : {}),
      model: resolved.id,
      ts: Date.now()
    });
    await generateAssistantReply(ctx, {
      sessionId,
      userMessage,
      conversation,
      resolved,
      reasoning,
      webSearch,
      imageGeneration
    });
  } finally {
    ctx.sessions.endStream(sessionId);
  }
}

/**
 * POST /admin/api/test/sessions/:id/messages/:messageId/retry — regenerate an
 * assistant turn (SSE, same events as messages; `session.retryOf` is set).
 *
 * Validation: session 404 / message 404 / non-assistant 409 / no preceding user
 * 400 / concurrent stream in the same session 409 `session_busy`.
 * The session is truncated to the target's user prompt (target + everything after
 * is removed), optional body overrides are persisted, then the upstream is called
 * again through the shared RPS queue.
 */
async function handleSessionRetry(ctx, sessionId, messageId) {
  ctx.log.endpoint = `POST /admin/api/test/sessions/${sessionId}/messages/${messageId}/retry`;

  const existing = await ctx.sessions.getSession(sessionId);
  if (!existing) throw notFound(`Session "${sessionId}" not found`, 'session_not_found');
  const targetIndex = existing.messages.findIndex((message) => message.id === messageId);
  if (targetIndex === -1) {
    throw notFound(`Message "${messageId}" not found in session "${sessionId}"`, 'message_not_found');
  }
  if (existing.messages[targetIndex].role !== 'assistant') {
    throw conflict('Only assistant messages can be retried', 'message_not_assistant');
  }
  let userIndex = -1;
  for (let index = targetIndex - 1; index >= 0; index -= 1) {
    if (existing.messages[index].role === 'user') {
      userIndex = index;
      break;
    }
  }
  if (userIndex === -1) {
    throw badRequest('No preceding user message found for this assistant message', 'messageId', 'invalid_history');
  }

  if (!ctx.sessions.beginStream(sessionId)) {
    throw sessionBusyError(sessionId);
  }
  try {
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const overrides = validateTurnOverrides(ctx, body);
    if (Object.keys(overrides).length > 0) {
      await ctx.sessions.updateSession(sessionId, overrides);
    }

    const prepared = await ctx.sessions.prepareRetry(sessionId, messageId);
    if (!prepared.ok) {
      if (prepared.reason === 'message_not_found') {
        throw notFound(`Message "${messageId}" not found in session "${sessionId}"`, 'message_not_found');
      }
      throw badRequest('Unable to prepare retry for this message', 'messageId', 'invalid_history');
    }

    const updated = prepared.session;
    const resolved = resolveModel(ctx.config, updated.model || undefined, { ctx });
    const reasoning = resolveReasoningEffort(resolved.model, updated.reasoningEffort || 'none', {
      param: 'reasoningEffort'
    });
    const webSearch = updated.webSearch === true;
    const imageGeneration = updated.imageGeneration === true;
    // After truncation the history ends with the target turn's user prompt.
    const conversation = buildConversation(updated.messages);
    await generateAssistantReply(ctx, {
      sessionId,
      userMessage: prepared.userMessage,
      conversation,
      resolved,
      reasoning,
      webSearch,
      imageGeneration,
      retryOf: messageId
    });
  } finally {
    ctx.sessions.endStream(sessionId);
  }
}

export { handleSessions };
export default { handleSessions };
