/**
 * v2.11 real context compaction (duck.ai native summarize).
 *
 * Duck-protocol exposes `DuckClient.summarizeMessages()` (and will expose the
 * native `/duckchat/v1/summarize` variant); this module builds the split/summary
 * shape, calls the client through the identity queue and normalizes the result.
 * Failure must fall back to the existing trim guard in the caller.
 */

import { OpenAIError } from './errors.js';
import { formatToolCallsForHistory, formatToolResult } from './tool-protocol.js';
import { createContextPdf } from './context-pdf.js';
import { hashConversationPrefix, pdfScopeKey, stableAutoSessionKey } from './context-spill.js';
import { resolveEffectiveTier, resolvePdfMaxPages } from './models.js';
import {
  countPairs as duckCountPairs,
  getActivationTargetPairCount as duckGetActivationTargetPairCount,
  isCompactionSupported as duckIsCompactionSupported,
  parseCompactMarkers as duckParseCompactMarkers,
  shouldCompact as duckShouldCompact
} from '../duck/compact.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function contentChars(messages) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (sum, message) => sum + String(message?.content || '').length,
    0
  );
}

export function getCompactConfig(config) {
  const compact = config?.context?.compact;
  return {
    enabled: compact?.enabled !== false,
    // v2.12: chars are only a safety fallback; primary trigger is pair-based.
    triggerChars: Number.isFinite(compact?.triggerChars) ? compact.triggerChars : 200000,
    keepRecentMessages: Number.isFinite(compact?.keepRecentMessages) ? compact.keepRecentMessages : 6,
    maxSummaryChars: Number.isFinite(compact?.maxSummaryChars) ? compact.maxSummaryChars : 4000,
    model: typeof compact?.model === 'string' && compact.model.trim() ? compact.model.trim() : null
  };
}

/* ------------------------------------------------------------------ */
/* v2.72 dynamic duck.ai compaction semantics (self-learning + pair)   */
/* ------------------------------------------------------------------ */

export function isCompactionSupportedModel(model, options = {}) {
  const id = typeof model === 'string' ? model : model?.id || model?.model || '';
  const modelEntry = typeof model === 'object' && model ? model : options.modelEntry || null;
  const modelCatalog = options.modelCatalog || null;
  if (modelEntry && modelEntry.compactionSupported === false) return false;
  try {
    return (
      duckIsCompactionSupported(id, {
        modelEntry,
        modelCatalog,
        client: options.client || null,
        internalTier: options.internalTier === true
      }) === true
    );
  } catch {
    return true;
  }
}

export function getActivationTargetPairCount(model) {
  const raw = typeof model === 'object' && model ? model : {};
  const explicit = raw.activationTargetPairCount ?? raw.capabilities?.activationTargetPairCount;
  if (Number.isFinite(explicit) && explicit > 0) return Math.trunc(explicit);
  try {
    const value = duckGetActivationTargetPairCount(raw.capabilities || raw || {});
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  } catch {
    return 0;
  }
}

export function countPairs(messages) {
  try {
    const value = duckCountPairs(messages);
    if (Number.isFinite(value)) return value;
  } catch {
    // fall through
  }
  const list = Array.isArray(messages) ? messages : [];
  return Math.floor(list.length / 2);
}

/**
 * Decide whether a turn should auto-compact (delegates to duck compact.js).
 * Rules (v2.12): whitelist models only; activation target when provided;
 * otherwise 4 new pairs fallback; chars are a large safety fallback only.
 */
export function evaluateCompactionTrigger({ config, messages, summary = null, model = null, modelCatalog = null, client = null } = {}) {
  const cfg = getCompactConfig(config);
  const modelId = typeof model === 'string' ? model : model?.id || model?.model || null;
  const modelEntry = typeof model === 'object' && model ? model : null;
  const supported = isCompactionSupportedModel(modelId || model, { modelEntry, modelCatalog, client });
  // v2.71：调用方必须传“尚未被 summary 覆盖的热区”。这里不能再拿全历史减
  // coveredPairCount —— 覆盖单位是消息，合并/重试/失败消息都会让 pair 数失真，
  // 累计压缩后还可能每轮重复触发摘要。
  const activePairs = countPairs(messages);
  const activationTargetPairCount = getActivationTargetPairCount(model);
  const chars = contentChars(messages);
  const charFallback = cfg.triggerChars > 0 && chars > cfg.triggerChars;
  let pairTrigger = false;
  try {
    pairTrigger =
      duckShouldCompact({
        model: modelId || model,
        pairCount: activePairs,
        coveredPairCount: 0,
        activationTargetPairCount: activationTargetPairCount > 0 ? activationTargetPairCount : null,
        allowPairFallback: true,
        modelEntry,
        modelCatalog,
        client,
        messageCount: Array.isArray(messages) ? messages.length : 0
      }) === true;
  } catch {
    pairTrigger = activationTargetPairCount > 0 ? activePairs >= activationTargetPairCount : activePairs >= 4;
  }
  const should = cfg.enabled && supported && (pairTrigger || charFallback);
  return {
    should,
    supported,
    activePairs,
    coveredPairCount: 0,
    activationTargetPairCount,
    charFallback,
    pairTrigger,
    trigger: should ? (pairTrigger ? 'tokens' : 'chars') : null,
    chars,
    thresholdChars: cfg.triggerChars
  };
}

/** Decode up to 3 rounds of URL encoding and parse a hint JSON value. */
function parseHintJson(raw) {
  let candidate = typeof raw === 'string' ? raw.trim() : '';
  for (let attempt = 0; attempt < 4 && candidate; attempt += 1) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return null;
    } catch {
      try {
        candidate = decodeURIComponent(candidate);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeHint(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    baseCoveredPairCount: Number.isFinite(parsed.baseCoveredPairCount) ? parsed.baseCoveredPairCount : null,
    targetPairCount: Number.isFinite(parsed.targetPairCount) ? parsed.targetPairCount : null,
    thresholdTokens: Number.isFinite(parsed.thresholdTokens) ? parsed.thresholdTokens : null,
    trigger: typeof parsed.trigger === 'string' ? parsed.trigger : null
  };
}

/** Parse server DONE markers; returns cleaned text plus extracted state. */
export function parseCompactionMarkers(input) {
  let text = typeof input === 'string' ? input : '';
  let summaryRefreshHint = null;
  let summaryInvalid = false;
  let limitConversation = false;
  // Prefer duck's robust parser (single/double URL encoding, value-only, etc.).
  let duckMarkers = null;
  try {
    duckMarkers = typeof duckParseCompactMarkers === 'function' ? duckParseCompactMarkers(text) : null;
  } catch {
    duckMarkers = null;
  }
  if (duckMarkers?.summaryRefreshHint) {
    summaryRefreshHint = {
      baseCoveredPairCount: Number.isFinite(duckMarkers.summaryRefreshHint.baseCoveredPairCount)
        ? duckMarkers.summaryRefreshHint.baseCoveredPairCount
        : null,
      targetPairCount: Number.isFinite(duckMarkers.summaryRefreshHint.targetPairCount)
        ? duckMarkers.summaryRefreshHint.targetPairCount
        : null,
      thresholdTokens: Number.isFinite(duckMarkers.summaryRefreshHint.thresholdTokens)
        ? duckMarkers.summaryRefreshHint.thresholdTokens
        : null,
      trigger: typeof duckMarkers.summaryRefreshHint.trigger === 'string' ? duckMarkers.summaryRefreshHint.trigger : null
    };
  }
  if (duckMarkers?.summaryInvalid === true) summaryInvalid = true;
  if (duckMarkers?.limitConversation === true) limitConversation = true;
  const hintMatch = /\[SUMMARY_REFRESH_HINT:([^\]]+)\]/s.exec(text);
  if (hintMatch) {
    const raw = hintMatch[1];
    const parsed = parseHintJson(raw);
    if (!summaryRefreshHint) summaryRefreshHint = normalizeHint(parsed);
    text = text.replace(hintMatch[0], '');
  }
  if (!summaryRefreshHint) {
    // Tolerate `SUMMARY_REFRESH_HINT:<encoded JSON>` without brackets and
    // value-only hint lines (double URL encoding supported).
    const prefixed = /SUMMARY_REFRESH_HINT:(\{.*\}|%7B[^\s]*)/s.exec(text);
    if (prefixed) {
      summaryRefreshHint = normalizeHint(parseHintJson(prefixed[1]));
      text = text.replace(prefixed[0], '');
    } else {
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('%7B')) {
        const parsed = parseHintJson(trimmed);
        if (parsed && Number.isFinite(parsed.targetPairCount)) {
          summaryRefreshHint = normalizeHint(parsed);
          text = '';
        }
      }
    }
  }
  if (/\[SUMMARY_INVALID\]/.test(text)) {
    summaryInvalid = true;
    text = text.replace(/\[SUMMARY_INVALID\]/g, '');
  }
  if (/(\[LIMIT_CONVERSATION\]|ERR_CONVERSATION_LIMIT)/.test(text)) {
    limitConversation = true;
    text = text.replace(/\[LIMIT_CONVERSATION\]/g, '').replace(/ERR_CONVERSATION_LIMIT/g, '');
  }
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), summaryRefreshHint, summaryInvalid, limitConversation };
}


/**
 * Split history for compaction: everything except the most recent keepRecent
 * messages is summarized; the recent messages are sent verbatim.
 */
export function splitForCompact(conversation, keepRecentMessages) {
  const messages = Array.isArray(conversation) ? conversation : [];
  const keep = Math.max(2, Number.isFinite(keepRecentMessages) ? keepRecentMessages : 6);
  if (messages.length <= keep) return { history: [], recent: messages, compactable: false };
  return {
    history: messages.slice(0, messages.length - keep),
    recent: messages.slice(messages.length - keep),
    compactable: true
  };
}

/**
 * v2.71：把“本轮新摘要输入”与“本轮必须保留的未覆盖热区”分开。
 * - history：本轮要送去摘要的未覆盖前缀（不含已覆盖部分）；
 * - recent：生成本轮新摘要后保留的尾部；
 * - uncovered：此前摘要未覆盖的全部消息；未达新摘要阈值时必须整体发送，
 *   不能用 recent 代替，否则会丢掉未覆盖的中间消息。
 * 旧摘要的覆盖边界失效（重试截断、超出当前长度、锚点丢失）时视为不可用，
 * 从 0 全量重建，避免把现存消息误判成“已压缩”。
 * @param {Array<Record<string, any>>} conversation
 * @param {{ keepRecentMessages?: number, summary?: Record<string, any> | null }} options
 */
export function planCompactionSplit(conversation, { keepRecentMessages, summary = null } = {}) {
  const messages = Array.isArray(conversation) ? conversation : [];
  const text = summary && typeof summary.text === 'string' ? summary.text.trim() : '';
  const coveredCount = Number.isFinite(summary?.coveredMessageCount)
    ? Math.max(0, Math.trunc(summary.coveredMessageCount))
    : 0;
  const anchorId =
    typeof summary?.anchorMessageId === 'string' && summary.anchorMessageId
      ? summary.anchorMessageId
      : typeof summary?.anchorId === 'string' && summary.anchorId
        ? summary.anchorId
        : null;
  let coveredOffset = 0;
  let summaryUsable = Boolean(text);
  if (summaryUsable && coveredCount > messages.length) {
    // 截断/重试后旧边界已不可信：不得 clamp 后假装全部覆盖。
    summaryUsable = false;
  }
  if (summaryUsable) {
    const hasIds = messages.some((message) => message && (message.id || message.messageId));
    if (hasIds) {
      const index = anchorId
        ? messages.findIndex((message) => message?.id === anchorId || message?.messageId === anchorId)
        : -1;
      if (index >= 0) {
        coveredOffset = index + 1;
      } else {
        // 锚点丢失无法证明覆盖范围；安全兜底是从头重建而不是相信计数。
        summaryUsable = false;
      }
    } else if (coveredCount > 0) {
      // OpenAI 回放消息没有 id，只能使用计数边界（已确认不超过当前长度）。
      coveredOffset = coveredCount;
    }
  }
  const uncovered = messages.slice(coveredOffset);
  const split = splitForCompact(uncovered, keepRecentMessages);
  return {
    history: split.history,
    recent: split.recent,
    compactable: split.compactable,
    uncovered,
    coveredOffset,
    coveredMessageCount: coveredOffset + split.history.length,
    summaryUsable: summaryUsable && uncovered.length > 0
  };
}

/** 自动摘要可以回退普通上游失败，但不能吞掉内容完整性/容量错误。 */
export function assertCompactionFallbackAllowed(error) {
  const code = error?.code || error?.detail?.code || error?.errorDetail?.code || null;
  if (
    code === 'summary_image_incomplete' ||
    code === 'summary_image_renderer_unavailable' ||
    code === 'summary_pdf_capacity_exceeded' ||
    code === 'context_pdf_capacity_exceeded' ||
    code === 'summary_input_too_large' ||
    code === 'summary_pdf_render_failed' ||
    error?.detail?.reason === 'font_missing'
  ) {
    throw error;
  }
}

export function shouldCompactConversation(config, conversation, systemPrompt = '') {
  const cfg = getCompactConfig(config);
  if (!cfg.enabled) return false;
  const chars = contentChars(conversation) + String(systemPrompt || '').length;
  return chars > cfg.triggerChars;
}

/** Prefix the summary into the system prompt (initial context). */
export function buildCompactedSystemPrompt(systemPrompt, summary) {
  const base = typeof systemPrompt === 'string' ? systemPrompt : '';
  const text = summary && typeof summary.text === 'string' ? summary.text.trim() : '';
  if (!text) return base;
  return `${base ? `${base}\n\n` : ''}[对话摘要]\n${text}\n[/对话摘要]`;
}

export function normalizeSummary(raw, { model = null, coveredMessageCount = 0, previous = null } = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const text = typeof source.text === 'string' ? source.text : typeof raw === 'string' ? raw : '';
  // Duck native returns `summaryVersion`; chat fallback uses `version`.
  const versionSource = Number.isFinite(source.summaryVersion)
    ? source.summaryVersion
    : Number.isFinite(source.version)
      ? source.version
      : Number.isFinite(previous?.version)
        ? previous.version
        : 1;
  const coveredMessageCountValue = Number.isFinite(source.coveredMessageCount)
    ? source.coveredMessageCount
    : Number.isFinite(source.coveredPairCount)
      ? source.coveredPairCount * 2
      : coveredMessageCount;
  return {
    text: text.trim(),
    version: versionSource,
    coveredMessageCount: Math.max(0, Math.trunc(coveredMessageCountValue)),
    coveredPairCount: Number.isFinite(source.coveredPairCount)
      ? Math.max(0, Math.trunc(source.coveredPairCount))
      : Math.floor(Math.max(0, Math.trunc(coveredMessageCountValue)) / 2),
    anchorId: typeof source.anchorId === 'string' && source.anchorId ? source.anchorId : null,
    baseCompactionId:
      typeof source.baseCompactionId === 'string' && source.baseCompactionId ? source.baseCompactionId : null,
    trigger: ['tokens', 'manual', 'limit', 'chars'].includes(source.trigger) ? source.trigger : 'manual',
    // v2.19: anchor fields so the UI can render the summary fold at the position where compaction
    // actually happened (DSH-web style) instead of pinning it to the top of the conversation.
    anchorIndex: Math.max(0, Math.trunc(coveredMessageCountValue)),
    anchorMessageId:
      typeof source.anchorMessageId === 'string' && source.anchorMessageId
        ? source.anchorMessageId
        : typeof source.anchorId === 'string' && source.anchorId
          ? source.anchorId
          : null,
    createdAt: Number.isFinite(source.createdAt) ? source.createdAt : Date.now(),
    savedChars: Number.isFinite(source.savedChars) ? Math.max(0, Math.trunc(source.savedChars)) : 0,
    tokenThreshold: Number.isFinite(source.tokenThreshold) ? Math.max(0, Math.trunc(source.tokenThreshold)) : null,
    model: typeof source.model === 'string' && source.model ? source.model : model,
    updatedAt: Date.now(),
    // v2.71：图片/分块元数据（只存统计，不存 base64）。
    imageCount: Number.isFinite(source.imageCount) ? Math.max(0, Math.trunc(source.imageCount)) : 0,
    chunks: Number.isFinite(source.chunks) ? Math.max(1, Math.trunc(source.chunks)) : 1,
    contextPdf:
      source.contextPdf && typeof source.contextPdf === 'object'
        ? {
            filename: source.contextPdf.filename || 'conversation-context.pdf',
            pages: Number.isFinite(source.contextPdf.pages) ? source.contextPdf.pages : null,
            bytes: Number.isFinite(source.contextPdf.bytes) ? source.contextPdf.bytes : null,
            imageCount: Number.isFinite(source.contextPdf.imageCount) ? source.contextPdf.imageCount : null
          }
        : null
  };
}

/**
 * Call duck-protocol's summarizer through the routed identity queue.
 * @returns {Promise<{text:string,version:number,coveredMessageCount:number,coveredPairCount:number,model:string|null,usage:any}>}
 */
export async function summarizeConversation(ctx, params = {}) {
  const {
    history = [],
    model = null,
    maxSummaryChars = 4000,
    systemPrompt = '',
    previousSummary = null,
    trigger = 'manual',
    savedChars = 0,
    tokenThreshold = null,
    anchorId = null,
    baseCompactionId = null,
    // v2.71：累计覆盖数（含此前已压缩的消息），由调用方在重复压缩时提供。
    coveredMessageCount: coveredMessageCountOverride = null
  } = params;
  if (!Array.isArray(history) || history.length === 0) {
    throw new OpenAIError('nothing to summarize', {
      status: 400,
      type: 'invalid_request_error',
      code: 'nothing_to_compact'
    });
  }
  const maxPdfPages = resolvePdfMaxPages(ctx?.config, ctx, resolveEffectiveTier(ctx));
  const request = {
    // v2.71：保留图片，含图历史不能降级成纯文本摘要（原生 /summarize 看不到图片）。
    messages: history.map((message) => ({
      role: message.role,
      content: message.content,
      ...(Array.isArray(message.images) && message.images.length ? { images: message.images } : {})
    })),
    model: model || undefined,
    modelCatalog: ctx?.modelCatalog || ctx?.duck?.modelCatalog || null,
    maxSummaryChars,
    systemPrompt: systemPrompt || undefined,
    previousSummary: previousSummary || undefined,
    // v2.71：含图时由 duck 层回调渲染完整历史 PDF（含真实图片），再作为 file part 发送。
    renderHistoryPdf: async ({ messages: pdfMessages, imageCount }) => {
      const pdf = await createContextPdf({
        messages: pdfMessages,
        maxPages: maxPdfPages,
        title: 'DuckAI compaction summary',
        strictImages: true
      });
      return {
        files: [
          {
            b64: pdf.buffer.toString('base64'),
            mimeType: 'application/pdf',
            filename: 'conversation-context.pdf'
          }
        ],
        contextPdf: {
          filename: 'conversation-context.pdf',
          pages: pdf.pages,
          bytes: pdf.buffer.length,
          textChars: pdf.textChars,
          imageCount: pdf.imageCount,
          requestedImages: imageCount
        }
      };
    }
  };
  const run = async (runtime) => {
    const client = runtime?.client || ctx.duck;
    if (client && typeof client.summarizeConversation === 'function') {
      return client.summarizeConversation(request);
    }
    if (client && typeof client.summarizeMessages === 'function') {
      return client.summarizeMessages(request);
    }
    throw new OpenAIError('duck-protocol summarize API is not available', {
      status: 503,
      type: 'upstream_error',
      code: 'compact_unavailable',
      hint: 'duck-protocol summarizeMessages 未就绪；已回退为裁剪'
    });
  };
  let raw;
  try {
    raw = await ctx.callUpstream(run, { model: model || undefined });
  } catch (error) {
    // v2.71：含图摘要的 PDF 失败必须显式上报，绝不静默降级成无图摘要。
    if (error?.code === 'summary_image_incomplete') {
      throw new OpenAIError(error.message || 'image summary incomplete', {
        status: 502,
        type: 'upstream_error',
        code: 'summary_image_incomplete',
        detail: error.detail || null
      });
    }
    if (error?.detail?.reason === 'font_missing') {
      throw new OpenAIError(error.message || 'context PDF rendering failed', {
        status: 502,
        type: 'upstream_error',
        code: 'summary_pdf_render_failed',
        detail: error.detail || null
      });
    }
    if (error?.code === 'summary_input_too_large') {
      throw new OpenAIError(error.message || 'summary input too large', {
        status: 413,
        type: 'invalid_request_error',
        code: 'summary_input_too_large',
        detail: error.detail || null
      });
    }
    if (error?.code === 'summary_pdf_capacity_exceeded') {
      throw new OpenAIError(error.message || 'summary PDF exceeds page limit', {
        status: 413,
        type: 'invalid_request_error',
        code: 'summary_pdf_capacity_exceeded',
        detail: error.detail || null
      });
    }
    if (error?.code === 'context_pdf_capacity_exceeded') {
      throw new OpenAIError(`图片摘要需要把完整历史与图片放进一个 PDF，但超过 ${maxPdfPages} 页上限`, {
        status: 413,
        type: 'invalid_request_error',
        code: 'summary_pdf_capacity_exceeded',
        detail: error.detail || null
      });
    }
    throw error;
  }
  const source = isPlainObject(raw) ? raw : {};
  const text =
    typeof source.text === 'string'
      ? source.text
      : typeof source.summary === 'string'
        ? source.summary
        : '';
  if (!text.trim()) {
    throw new OpenAIError('summarizer returned an empty summary', {
      status: 502,
      type: 'upstream_error',
      code: 'empty_summary'
    });
  }
  const coveredMessageCount = Number.isFinite(coveredMessageCountOverride)
    ? Math.max(0, Math.trunc(coveredMessageCountOverride))
    : Number.isFinite(source.coveredMessageCount)
      ? source.coveredMessageCount
      : history.length;
  // v2.71：chat 回退没有权威 pair 数时必须按实际覆盖消息计算，不能让 null 落成 0，
  // 否则下一次触发会误以为什么都没压缩。native 返回的 pair 数仍然是权威值。
  const chatCoveredPairCount = (() => {
    const counted = Array.isArray(history) ? history.reduce((total, message) => {
      const status = message?.meta?.status ?? message?.status;
      return total + (message?.role === 'assistant' && (status === undefined ? 'active' : status) === 'active' ? 1 : 0);
    }, 0) : 0;
    return counted;
  })();
  return normalizeSummary(
    {
      ...source,
      text,
      coveredMessageCount,
      coveredPairCount: Number.isFinite(source.coveredPairCount) ? source.coveredPairCount : chatCoveredPairCount,
      trigger,
      savedChars,
      tokenThreshold,
      anchorId,
      baseCompactionId,
      imageCount: Number.isFinite(source.imageCount) ? source.imageCount : 0,
      chunks: Number.isFinite(source.chunks) ? source.chunks : 1,
      contextPdf: source.contextPdf ?? null,
      model: source.model || model
    },
    { model, coveredMessageCount, previous: previousSummary }
  );
}

/** Parse an upstream `[SUMMARY_REFRESH_HINT:{...}]` marker if present. */
export function parseSummaryRefreshHint(text) {
  if (typeof text !== 'string') return null;
  const match = /\[SUMMARY_REFRESH_HINT:(\{.*?\})\]/s.exec(text);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return {
      baseCoveredPairCount: Number.isFinite(parsed.baseCoveredPairCount) ? parsed.baseCoveredPairCount : null,
      targetPairCount: Number.isFinite(parsed.targetPairCount) ? parsed.targetPairCount : null,
      thresholdTokens: Number.isFinite(parsed.thresholdTokens) ? parsed.thresholdTokens : null,
      trigger: typeof parsed.trigger === 'string' ? parsed.trigger : null
    };
  } catch {
    return null;
  }
}

/**
 * v2.21：把 OpenAI messages 规范化为摘要输入。
 * - content 为字符串或 [{type:'text',text}] 数组
 * - 只保留 user/assistant；system/developer 拼成系统提示
 */
export function normalizeCompactMessages(rawMessages) {
  const messages = [];
  const systemParts = [];
  for (const message of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '').toLowerCase();
    let text = '';
    let imageCount = 0;
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
          text += String(part.text || '');
        } else if (part.type === 'image_url' || part.type === 'input_image') {
          imageCount += 1;
        }
      }
    }
    if (Array.isArray(message.images)) imageCount += message.images.length;

    // v2.48：手动压缩不再丢弃工具轨迹（assistant.tool_calls / role:"tool"）
    if (role === 'tool' || role === 'function') {
      const formatted = formatToolResult({ name: message.name, result: message.content });
      if (formatted.trim()) messages.push({ role: 'user', content: formatted });
      continue;
    }
    if (role === 'assistant') {
      const toolText = formatToolCallsForHistory(message.tool_calls);
      const combined = [text, toolText].filter((part) => part && String(part).trim()).join('\n');
      if (!combined.trim() && !imageCount) continue;
      messages.push({
        role: 'assistant',
        content: [combined, imageCount ? `[图片 x${imageCount}]` : ''].filter(Boolean).join('\n')
      });
      continue;
    }
    if (!text.trim() && !imageCount) continue;
    if (role === 'system' || role === 'developer') {
      systemParts.push(text.trim());
      continue;
    }
    if (role !== 'user') continue;
    messages.push({
      role: 'user',
      content: [text, imageCount ? `[图片 x${imageCount}]` : ''].filter(Boolean).join('\n')
    });
  }
  return { messages, systemPrompt: systemParts.join('\n\n') };
}

/**
 * POST /v1/compact —— 由客户端显式请求上下文压缩。
 * 网关不再在 409 会话上限时自动压缩；客户端先调用本接口拿摘要，再用摘要作为
 * system prompt 并只携带最近消息重新发起 /v1/chat/completions。
 */
export async function handleCompact(req, res, ctx) {
  ctx.log.endpoint = 'POST /v1/compact';
  const body = ctx.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new OpenAIError('请求体必须是 JSON 对象', {
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request'
    });
  }
  const normalized = normalizeCompactMessages(body.messages);
  const compactConfig = getCompactConfig(ctx.config);
  const history = normalized.messages.slice(0, Math.max(0, normalized.messages.length - (Number(body.keep_recent_messages ?? compactConfig.keepRecentMessages) || 0)));
  if (!history.length) {
    throw new OpenAIError('没有可压缩的历史消息（至少需要超过 keep_recent_messages 的 user/assistant 消息）', {
      status: 400,
      type: 'invalid_request_error',
      code: 'nothing_to_compact',
      param: 'messages'
    });
  }
  if (typeof ctx.selectIdentity === 'function') {
    // 压缩走匿名可用的模型；付费模型不做跨档位调度，由上游返回错误。
    await ctx.selectIdentity({ paidModel: false });
  }
  const requestedModel =
    typeof body.model === 'string' && body.model.trim()
      ? body.model.trim().replace(/^duck-/, '')
      : compactConfig.model || null;
  const previous = body.previous_summary;
  const previousSummary =
    typeof previous === 'string'
      ? { text: previous, version: 1, coveredMessageCount: 0 }
      : previous && typeof previous === 'object' && typeof previous.text === 'string'
        ? previous
        : null;
  const historyChars = history.reduce((sum, message) => sum + message.content.length, 0);
  // v2.66：summarize 是慢同步上游调用；在真实调用前启动非流式 JSON 保活，
  // 快速校验错误仍保留精确状态码。完成/出错由 ctx.json / sendError 停止。
  ctx.beginJsonKeepalive?.();
  const summary = await summarizeConversation(ctx, {
    history,
    model: requestedModel,
    maxSummaryChars: Number.isFinite(Number(body.max_summary_chars))
      ? Number(body.max_summary_chars)
      : compactConfig.maxSummaryChars,
    systemPrompt: typeof body.system_prompt === 'string' ? body.system_prompt : normalized.systemPrompt,
    previousSummary,
    trigger: 'client',
    savedChars: historyChars
  });
  let contextPdf = null;
  let contextPdfScope = null;
  const sessionKey =
    ctx.sessionKey ||
    ctx.conversationKey ||
    stableAutoSessionKey(summary.model || requestedModel || '', normalized.messages);
  if (summary.text && ctx.responsesStore?.enabled) {
    try {
      // v2.57：真正压缩只把摘要写入 PDF；同 session scope 覆盖旧完整上下文 PDF。
      contextPdfScope = pdfScopeKey({ kind: 'chat', sessionKey });
      const summaryMessage = { role: 'assistant', content: `[CONVERSATION SUMMARY]\n${summary.text}` };
      const pdf = await createContextPdf({
        messages: [summaryMessage],
        maxPages: 15,
        title: 'DuckAI compaction summary'
      });
      const summaryHash = hashConversationPrefix([summaryMessage]);
      await ctx.responsesStore.saveContextPdf({
        scopeKey: contextPdfScope,
        filename: 'conversation-context.pdf',
        pages: pdf.pages,
        bytes: pdf.buffer.length,
        textChars: pdf.textChars,
        textContent: summary.text,
        coveredCount: 1,
        coveredHash: summaryHash,
        pdfB64: pdf.buffer.toString('base64')
      });
      contextPdf = { filename: 'conversation-context.pdf', pages: pdf.pages, bytes: pdf.buffer.length };
      // 同 session canonical/compression 持久化，后续请求可复用摘要 PDF。
      if (sessionKey) {
        try {
          const keptMessages = normalized.messages.slice(history.length);
          // v2.66：压缩不是“显式清空工具集”。既有 toolsHash 必须保留，否则下一轮
          // 省略 tools 时会静默退化成无工具；对应定义已由首轮装配写入 toolsets 表。
          const existingState = await ctx.responsesStore
            .getConversation(sessionKey)
            .catch(() => null);
          const preservedToolsHash = existingState?.toolsHash || null;
          const preservedSystemPrompt = normalized.systemPrompt || existingState?.systemPrompt || null;
          await ctx.responsesStore.saveConversation({
            sessionKey,
            model: summary.model || requestedModel || null,
            mode: 'compact',
            systemPrompt: preservedSystemPrompt,
            canonical: keptMessages,
            upstream: [],
            toolsHash: preservedToolsHash,
            compression: {
              trigger: 'compact',
              summaryHash,
              summaryChars: summary.text.length,
              summaryText: summary.text.slice(0, 4000),
              coveredMessageCount: history.length,
              hotMessageCount: keptMessages.length,
              contextPdf: contextPdf,
              contextPdfScope,
              reused: false,
              createdAt: Date.now()
            },
            contextPdfScope,
            compactedAt: Date.now()
          });
        } catch (error) {
          ctx.log?.warn?.('manual compact conversation state save failed', { error: error.message });
        }
      }
    } catch (error) {
      ctx.log?.warn?.('manual compact PDF generation failed', { error: error.message });
    }
  }
  ctx.json(200, {
    object: 'compaction',
    context_pdf: contextPdf,
    model: summary.model || body.model || null,
    summary: {
      text: summary.text,
      version: summary.version,
      covered_message_count: summary.coveredMessageCount,
      covered_pair_count: summary.coveredPairCount,
      trigger: 'client',
      saved_chars: summary.savedChars,
      model: summary.model,
      anchor_id: summary.anchorId
    },
    kept_messages: normalized.messages.slice(history.length),
    usage: {
      input_chars: historyChars,
      summary_chars: summary.text.length
    }
  });
}

export default {
  getCompactConfig,
  splitForCompact,
  planCompactionSplit,
  assertCompactionFallbackAllowed,
  shouldCompactConversation,
  buildCompactedSystemPrompt,
  normalizeSummary,
  summarizeConversation,
  parseSummaryRefreshHint,
  normalizeCompactMessages,
  handleCompact
};
