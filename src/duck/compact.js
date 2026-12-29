/**
 * Context compaction helpers (v2.11): build a summary prompt, serialize a conversation and ask a
 * Duck client to summarize it for session-level context compression.
 *
 * Design notes / differences from duck.ai's native summarizer: docs/COMPACT.md.
 */
import { DuckError } from './index.js';

export const DEFAULT_MAX_SUMMARY_CHARS = 4000;
export const MIN_SUMMARY_CHARS = 200;
export const MAX_SUMMARY_PROMPT_CHARS = 20000;
export const SUMMARY_PROMPT_VERSION = 1;

/** Fallback pair-count rule when no activation target is supplied (bundle fallback rule). */
export const FALLBACK_MIN_NEW_PAIRS = 4;

/**
 * Dynamic compaction eligibility (v2.72): no hardcoded model allow-list.
 * Native `/summarize` is optimistically attempted for any model unless:
 *  - the model entry explicitly declares `compactionSupported === false`, or
 *  - runtime self-learning recorded that native `/summarize` returned 404 / ERR_MODEL_UNAVAILABLE.
 * @param {string} model
 * @param {{ internalTier?: boolean, modelEntry?: any, modelCatalog?: any, client?: any } | boolean} [options]
 * @returns {boolean}
 */
export function isCompactionSupported(model, options = {}) {
  const opts = typeof options === 'boolean' ? { internalTier: options } : options || {};
  const id = String(model || '');
  if (!id) return false;
  const catalog = opts.modelCatalog || opts.client?.modelCatalog || null;
  const entry = opts.modelEntry || (catalog && typeof catalog.findModel === 'function' ? catalog.findModel(id) : null);
  if (entry && entry.compactionSupported === false) return false;
  if (entry && entry.capabilities && entry.capabilities.compactionSupported === false) return false;
  if (catalog && typeof catalog.isNativeSummarizeUnsupported === 'function' && catalog.isNativeSummarizeUnsupported(id)) {
    return false;
  }
  return true;
}

/**
 * Read `activationTargetPairCount` from a capabilities/modelConfig object (or a raw number).
 * duck.ai supplies it via modelConfig/capabilities at runtime; static catalog models usually omit it.
 * `0` is treated as "not configured" (returns null → pair fallback); only positive integers activate.
 * @param {number | Record<string, any> | null | undefined} modelCapabilities
 * @returns {number | null} positive integer, or null when absent/zero/invalid
 */
export function getActivationTargetPairCount(modelCapabilities) {
  if (Number.isInteger(modelCapabilities) && modelCapabilities > 0) return modelCapabilities;
  if (!modelCapabilities || typeof modelCapabilities !== 'object') return null;
  const candidates = [
    modelCapabilities.activationTargetPairCount,
    modelCapabilities.capabilities && modelCapabilities.capabilities.activationTargetPairCount,
    modelCapabilities.modelConfig && modelCapabilities.modelConfig.activationTargetPairCount,
    modelCapabilities.capabilities && modelCapabilities.capabilities.compaction && modelCapabilities.capabilities.compaction.activationTargetPairCount
  ];
  for (const candidate of candidates) {
    if (Number.isInteger(candidate) && candidate > 0) return candidate;
  }
  return null;
}

function decodeJsonMarker(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let current = value.trim();
  const candidates = [current];
  // Tolerate single or double URL-encoding (SSE layers occasionally re-encode).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      candidates.push(decoded);
      current = decoded;
    } catch {
      break;
    }
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

/** Locate a SUMMARY_REFRESH_HINT payload in a DONE line / marker list. */
function extractRefreshHintValue(text) {
  const bracketed = text.match(/\[SUMMARY_REFRESH_HINT:([^\]]+)\]/);
  if (bracketed) return bracketed[1];
  const encoded = text.match(/SUMMARY_REFRESH_HINT:(%7B[\s\S]*?%7D)/i);
  if (encoded) return encoded[1];
  const rawJson = text.match(/SUMMARY_REFRESH_HINT:(\{[\s\S]*?\})(?:\]|$)/);
  if (rawJson) return rawJson[1];
  const trimmed = text.trim();
  if (/^(?:%7B|\{)/i.test(trimmed) && /(?:%7D|\})\s*$/i.test(trimmed)) return trimmed;
  return null;
}

/**
 * Count pairs the way duck.ai does (`LZ` predicate: active assistant messages).
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
export function countPairs(messages) {
  if (!Array.isArray(messages)) return 0;
  let pairs = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role !== 'assistant') continue;
    const status = message.meta && message.meta.status !== undefined ? message.meta.status : message.status;
    if ((status === undefined ? 'active' : status) !== 'active') continue;
    pairs += 1;
  }
  return pairs;
}

/**
 * Parse duck.ai DONE-line compact markers.
 * Supports: `[SUMMARY_REFRESH_HINT:<urlencoded JSON>]`, `[SUMMARY_INVALID]`,
 * `[LIMIT_CONVERSATION]`, `[LIMIT_ACCOUNT]`, `[LIMIT_ENTITY]`, `[LIMIT_IMAGE_GENERATIONS]`,
 * `[FIXED_COST_WINDOW_USAGE:<urlencoded JSON>]`, `[ADS:<JSON>]`,
 * `[WARN_CONVERSATION_LIMIT:<n>]`, `[STOP_REASON:<word>]`.
 * Malformed JSON values are ignored (limit flags are still reported).
 * @param {string | string[] | null | undefined} input
 * @returns {{
 *   summaryRefreshHint: { baseCoveredPairCount?: number, targetPairCount: number, trigger: 'tokens', thresholdTokens?: number } | null,
 *   summaryInvalid: boolean,
 *   limitConversation: boolean, limitAccount: boolean, limitEntity: boolean, limitImageGenerations: boolean,
 *   fixedCostWindowUsage: any | null,
 *   ads: any | null,
 *   warnConversationLimit: number | null,
 *   stopReason: string | null,
 *   markers: string[]
 * }}
 */
export function parseCompactMarkers(input) {
  const text = Array.isArray(input) ? input.filter((item) => typeof item === 'string').join('\n') : typeof input === 'string' ? input : '';
  const markers = [];
  let summaryRefreshHint = null;
  let summaryInvalid = false;
  let limitConversation = false;
  let limitAccount = false;
  let limitEntity = false;
  let limitImageGenerations = false;
  let fixedCostWindowUsage = null;
  let ads = null;
  let warnConversationLimit = null;
  let stopReason = null;

  const refreshValue = extractRefreshHintValue(text);
  if (refreshValue) {
    markers.push('SUMMARY_REFRESH_HINT');
    const payload = decodeJsonMarker(refreshValue);
    if (payload && payload.trigger === 'tokens' && Number.isInteger(payload.targetPairCount) && payload.targetPairCount > 0) {
      const base = payload.baseCoveredPairCount;
      if (base === undefined || (Number.isInteger(base) && base >= 0)) {
        summaryRefreshHint = {
          ...(base !== undefined ? { baseCoveredPairCount: base } : {}),
          targetPairCount: payload.targetPairCount,
          trigger: 'tokens',
          ...(typeof payload.thresholdTokens === 'number' ? { thresholdTokens: payload.thresholdTokens } : {})
        };
      }
    }
  }
  if (text.includes('[SUMMARY_INVALID]')) {
    summaryInvalid = true;
    markers.push('SUMMARY_INVALID');
  }
  const limitMarkers = [
    ['LIMIT_CONVERSATION', () => (limitConversation = true)],
    ['LIMIT_ACCOUNT', () => (limitAccount = true)],
    ['LIMIT_ENTITY', () => (limitEntity = true)],
    ['LIMIT_IMAGE_GENERATIONS', () => (limitImageGenerations = true)]
  ];
  for (const [marker, apply] of limitMarkers) {
    if (text.includes(`[${marker}]`)) {
      markers.push(marker);
      apply();
    }
  }
  const fixed = text.match(/\[FIXED_COST_WINDOW_USAGE:([^\]]+)\]/);
  if (fixed) {
    markers.push('FIXED_COST_WINDOW_USAGE');
    fixedCostWindowUsage = decodeJsonMarker(fixed[1]);
  }
  const adsMatch = text.match(/\[ADS:([^\]]+)\]/);
  if (adsMatch) {
    markers.push('ADS');
    const parsed = decodeJsonMarker(adsMatch[1]);
    if (parsed && typeof parsed === 'object') ads = parsed;
  }
  const warn = text.match(/\[WARN_CONVERSATION_LIMIT:(\d+)\]/);
  if (warn) {
    markers.push('WARN_CONVERSATION_LIMIT');
    const value = parseInt(warn[1], 10);
    if (Number.isInteger(value)) warnConversationLimit = value;
  }
  const stop = text.match(/\[STOP_REASON:(\w+)\]/);
  if (stop) {
    markers.push('STOP_REASON');
    stopReason = stop[1];
  }
  return {
    summaryRefreshHint,
    summaryInvalid,
    limitConversation,
    limitAccount,
    limitEntity,
    limitImageGenerations,
    fixedCostWindowUsage,
    ads,
    warnConversationLimit,
    stopReason,
    markers
  };
}

/**
 * duck.ai compaction trigger (`buildBindingIfActivated`, bundle ~1715000):
 * - model must be in the compaction allow-list (`Ce`);
 * - explicit `activationTargetPairCount` → trigger iff `target > covered && target <= activePairs`;
 * - otherwise fallback (when allowed, `Og`): `activePairs - covered >= 4 && activePairs >= 4`;
 * - `triggerChars` is only kept as a legacy gateway heuristic (not duck.ai semantics).
 *
 * Supported call shapes:
 *   shouldCompact({ model, pairCount, coveredPairCount, activationTargetPairCount, allowPairFallback?, internalTier? })
 *   shouldCompact(messages, { model?, coveredPairCount?, activationTargetPairCount?, triggerChars? })
 * @param {Array<Record<string, any>> | Record<string, any>} input
 * @param {Record<string, any>} [options]
 * @returns {boolean}
 */
export function shouldCompact(input, options = {}) {
  const objectForm = !Array.isArray(input);
  const config = objectForm ? input || {} : options || {};
  const messages = objectForm ? null : input;
  const model = config.model !== undefined ? String(config.model) : null;
  if (model !== null && !isCompactionSupported(model, { internalTier: config.internalTier === true, modelEntry: config.modelEntry, modelCatalog: config.modelCatalog, client: config.client })) return false;

  const pairCount = Number.isInteger(config.pairCount) ? Math.max(0, config.pairCount) : messages ? countPairs(messages) : 0;
  const coveredPairCount = Number.isInteger(config.coveredPairCount) && config.coveredPairCount >= 0 ? config.coveredPairCount : 0;
  // `0` / null / undefined mean "no activation target configured" → fall back to the pair rule
  // (duck.ai only passes a positive target; 0 must not silently disable compaction).
  let activationTargetPairCount = config.activationTargetPairCount;
  if (activationTargetPairCount === 0 || activationTargetPairCount === null || activationTargetPairCount === undefined) {
    activationTargetPairCount = null;
  }
  if (activationTargetPairCount !== null) {
    if (!Number.isInteger(activationTargetPairCount) || activationTargetPairCount <= 0) return false;
    return activationTargetPairCount > coveredPairCount && activationTargetPairCount <= pairCount;
  }
  // Legacy char heuristic (gateway-only; duck.ai never uses chars).
  if (Number.isFinite(Number(config.triggerChars)) && Number(config.triggerChars) > 0) {
    return estimateChars(messages || []) >= Number(config.triggerChars);
  }
  const allowPairFallback = config.allowPairFallback !== false;
  if (!allowPairFallback) return false;
  return pairCount - coveredPairCount >= FALLBACK_MIN_NEW_PAIRS && pairCount >= FALLBACK_MIN_NEW_PAIRS;
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Extract plain text from OpenAI-style content (string or content-parts array). */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        if (typeof part.text === 'string') return part.text;
        if (part.type === 'text' && typeof part.content === 'string') return part.content;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

/** Messages that participate in a summary (skip reasoning-only messages; keep image-only ones). */
function summarizableMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const result = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : '';
    if (role === 'reasoning') continue;
    const text = messageText(message.content).trim();
    const images = Array.isArray(message.images) ? message.images.filter(Boolean) : [];
    if (!text && !images.length) continue;
    result.push({ role: role || 'user', content: text, ...(images.length ? { images } : {}) });
  }
  return result;
}

/** Count images across messages (summary metadata / PDF completeness). */
export function countMessageImages(messages) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (total, message) => total + (Array.isArray(message?.images) ? message.images.length : 0),
    0
  );
}

/**
 * Serialize messages as a plain-text transcript (`[user] ...`, `[assistant] ...`).
 * Skips reasoning-only and empty messages.
 * @param {Array<Record<string, any>>} messages
 * @returns {string}
 */
export function serializeMessages(messages) {
  return summarizableMessages(messages)
    .map((message) => {
      const imageNote = Array.isArray(message.images) && message.images.length ? `\n[图片 x${message.images.length}]` : '';
      return `[${message.role}] ${message.content}${imageNote}`;
    })
    .join('\n\n');
}

/**
 * Character count of the messages that would be summarized (content only, no role prefixes).
 * @param {Array<Record<string, any>>} messages
 * @returns {number}
 */
export function estimateChars(messages) {
  return summarizableMessages(messages).reduce((total, message) => total + message.content.length, 0);
}

/**
 * Rough token estimate for prompts/character counts (conservative, language-agnostic).
 * @param {number | string} input
 * @returns {number}
 */
export function estimateTokens(input) {
  const chars = typeof input === 'number' ? input : String(input ?? '').length;
  return Math.ceil(chars / 3);
}

/**
 * Build the summarization instruction prompt.
 * @param {{ maxSummaryChars?: number, previousSummary?: string }} [options]
 * @returns {string}
 */
export function buildSummaryPrompt(options = {}) {
  const maxSummaryChars = clamp(Math.floor(Number(options.maxSummaryChars) || DEFAULT_MAX_SUMMARY_CHARS), MIN_SUMMARY_CHARS, MAX_SUMMARY_PROMPT_CHARS);
  const hasPrevious = typeof options.previousSummary === 'string' && options.previousSummary.trim().length > 0;
  const lines = [
    'You are producing a compact conversation summary for context compression.',
    'Preserve, when present: the user goals, confirmed facts, decisions made, pending work/open questions, and key numbers, identifiers, constraints, code or commands.',
    'Do not invent or guess; if something is unknown, write "unknown". Do not add greetings, opinions, or meta-commentary.',
    'Return plain text only (no markdown headings, no code fences unless quoting code). Keep it under ' + maxSummaryChars + ' characters.',
    'Prefer terse bullet lines starting with "- ". Write in the dominant language of the conversation.'
  ];
  if (hasPrevious) {
    lines.push('An existing summary is provided; merge new information into it and do not repeat unchanged details.');
  }
  return lines.join('\n');
}

/**
 * Split messages into contiguous chunks that each fit the text budget.
 * Never splits a message: a single message larger than the budget raises a structured error
 * instead of being silently cut, so no summarized content is lost.
 * The budget is measured on the **actual serialized transcript** (`[role] ...` prefixes and
 * `\n\n` separators included), not on `content.length` alone.
 * @param {Array<Record<string, any>>} messages
 * @param {number} budget chars available for the serialized transcript of one chunk
 * @returns {Array<Array<Record<string, any>>>}
 */
function chunkMessages(messages, budget) {
  const chunks = [];
  let current = [];
  let currentChars = 0;
  const tooLarge = (size) =>
    new DuckError('a single message exceeds the summarizer input budget', {
      status: 413,
      type: 'summary_input_too_large',
      code: 'summary_input_too_large',
      retriable: false,
      detail: { messageChars: size, budget }
    });
  for (const message of messages) {
    const size = serializeMessages([message]).length;
    if (size > budget) throw tooLarge(size);
    // Separator between two serialized messages is `\n\n` (2 chars).
    const added = current.length ? size + 2 : size;
    if (current.length && currentChars + added > budget) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(message);
    currentChars += current.length > 1 ? added : size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function toDuckError(error, fallbackType = 'summary_failed') {
  if (error instanceof DuckError) {
    if (typeof error.retriable !== 'boolean') {
      error.retriable = error.status === 429 || error.status >= 500 || error.type === 'network';
    }
    return error;
  }
  const status = Number(error && error.status) || 502;
  const duckError = new DuckError(String((error && error.message) || error), {
    status,
    type: fallbackType,
    retriable: status === 429 || status >= 500,
    detail: error && error.detail,
    cause: error
  });
  return duckError;
}

/**
 * Summarize a conversation with a Duck client (non-streaming; the client aggregates SSE).
 *
 * @param {{ chat: Function, defaultModel?: string }} client DuckClient (or compatible mock)
 * @param {Array<Record<string, any>>} messages history to summarize (excluding the messages kept verbatim)
 * @param {{
 *   model?: string,
 *   maxSummaryChars?: number,
 *   previousSummary?: string,
 *   systemPrompt?: string,
 *   signal?: AbortSignal,
 *   inputCharsLimit?: number
 * }} [options]
 * @returns {Promise<{
 *   ok: true, text: string, summary: string, model: string,
 *   inputChars: number, outputChars: number, coveredMessageCount: number,
 *   previousSummaryUsed: boolean,
 *   usage: { inputChars: number, outputChars: number, estimatedInputTokens: number, estimatedOutputTokens: number },
 *   finishReason: string | null
 * }>}
 */
export async function summarizeMessages(client, messages, options = {}) {
  if (!client || typeof client.chat !== 'function') {
    throw new DuckError('summarizeMessages requires a DuckClient-like object with chat()', {
      status: 400,
      type: 'invalid_request',
      retriable: false
    });
  }
  const included = summarizableMessages(messages);
  if (!included.length) {
    throw new DuckError('messages is required and must contain at least one non-empty message', {
      status: 400,
      type: 'invalid_request',
      retriable: false
    });
  }
  const model = String(options.model || (typeof client.getDefaultModel === 'function' ? client.getDefaultModel() : null) || client.defaultModel || '');
  if (!model) {
    throw new DuckError('summarizeMessages requires a model id', { status: 400, type: 'invalid_request', retriable: false });
  }
  const catalog = options.modelCatalog || client.modelCatalog || null;
  const entry = catalog && typeof catalog.findModel === 'function' ? catalog.findModel(model) : null;
  const capabilities =
    entry?.capabilities ||
    options.modelCapabilities ||
    null;
  const maxSummaryChars = clamp(
    Math.floor(Number(options.maxSummaryChars) || DEFAULT_MAX_SUMMARY_CHARS),
    MIN_SUMMARY_CHARS,
    MAX_SUMMARY_PROMPT_CHARS
  );
  const rawPrevious = options.previousSummary;
  const previousSummary = typeof rawPrevious === 'string'
    ? rawPrevious.trim()
    : rawPrevious && typeof rawPrevious.text === 'string'
      ? rawPrevious.text.trim()
      : '';
  const previousVersion = Number.isFinite(Number(options.previousSummaryVersion))
    ? Number(options.previousSummaryVersion)
    : rawPrevious && Number.isFinite(Number(rawPrevious.version))
      ? Number(rawPrevious.version)
      : 0;

  // Preferred path: Duck.ai native summarizer (POST /duckchat/v1/summarize), but only for models
  // in duck.ai's compaction allow-list (`Ce`); e.g. gpt-6-luna upstream returns
  // ERR_MODEL_UNAVAILABLE (404) because it never auto-compacts.
  // v2.71：原生端点只接受 {role,text}，无法理解图片；含图历史必须走带图片的聊天摘要，
  // 不得把图片降级成 "[图片 x1]" 占位后声称已摘要。
  const imageCount = countMessageImages(included);
  const nativeSupported =
    imageCount === 0 &&
    isCompactionSupported(model, {
      internalTier: options.internalTier === true,
      modelEntry: entry,
      modelCatalog: catalog,
      client
    });
  if (nativeSupported && typeof client.summarizeNative === 'function') {
    try {
      const native = await client.summarizeNative({
        model,
        messages,
        newMessages: options.newMessages,
        previousSummary: previousSummary ? { text: previousSummary, version: previousVersion } : null,
        targetPairCount: options.targetPairCount,
        coveredPairCount: options.coveredPairCount,
        systemPromptMode: options.systemPromptMode,
        systemPrompt: options.systemPrompt,
        extraHeaders: options.extraHeaders,
        signal: options.signal
      });
      const nativeText = String((native && native.text) || '').trim();
      if (!nativeText) {
        throw new DuckError('native summarizer returned an empty summary', { status: 502, type: 'empty_summary', retriable: true });
      }
      if (catalog && typeof catalog.markNativeSummarizeSupported === 'function') {
        catalog.markNativeSummarizeSupported(model);
      }
      const text = nativeText.slice(0, maxSummaryChars);
      const outputChars = text.length;
      const inputChars = estimateChars(included) + previousSummary.length;
      return {
        ok: true,
        text,
        summary: text,
        model,
        inputChars,
        outputChars,
        coveredMessageCount: included.length,
        coveredPairCount: native.coveredPairCount ?? null,
        previousSummaryUsed: Boolean(previousSummary),
        previousSummaryVersion: previousVersion || null,
        summaryVersion: native.version ?? null,
        fixedCostWindowUsage: native.fixedCostWindowUsage ?? null,
        native: true,
        fallbackReason: null,
        imageCount: 0,
        chunks: 1,
        usage: {
          inputChars,
          outputChars,
          estimatedInputTokens: estimateTokens(inputChars),
          estimatedOutputTokens: estimateTokens(outputChars)
        },
        finishReason: 'stop'
      };
    } catch (nativeError) {
      // Rate-limit / challenge failures would also hit the chat fallback: surface them directly
      // instead of burning another upstream request (caller handles Retry-After).
      const nativeStatus = Number(nativeError && (nativeError.transportStatus ?? nativeError.httpStatus ?? nativeError.status));
      if (nativeStatus === 418 || nativeStatus === 429) {
        throw nativeError;
      }
      // Runtime self-learning: HTTP 404 or ERR_MODEL_UNAVAILABLE means this model has no native
      // summarize support; remember it so subsequent calls skip /summarize and go straight to chat.
      const nativeCode = String(nativeError?.code || nativeError?.type || nativeError?.upstreamType || '');
      if (nativeStatus === 404 || /ERR_MODEL_UNAVAILABLE/i.test(nativeCode)) {
        if (catalog && typeof catalog.markNativeSummarizeUnsupported === 'function') {
          catalog.markNativeSummarizeUnsupported(model, 'ERR_MODEL_UNAVAILABLE');
        }
      }
      // Fall back to a normal chat summary (e.g. endpoint missing on an older upstream / 4xx).
      const fallbackReason = (nativeError && (nativeError.code || nativeError.type || nativeError.message)) || 'native_unavailable';
      try {
        return await summarizeWithChat(client, included, {
          model,
          maxSummaryChars,
          previousSummary,
          previousVersion,
          capabilities,
          options,
          fallbackReason
        });
      } catch (chatError) {
        if (chatError instanceof DuckError) {
          chatError.nativeError = {
            code: nativeError && nativeError.code,
            type: nativeError && nativeError.type,
            status: nativeError && nativeError.status,
            message: String((nativeError && nativeError.message) || nativeError)
          };
        }
        throw chatError;
      }
    }
  }

  return summarizeWithChat(client, included, {
    model,
    maxSummaryChars,
    previousSummary,
    previousVersion,
    capabilities,
    options,
    fallbackReason:
      imageCount > 0 ? 'multimodal_history' : nativeSupported ? 'native_unavailable_or_absent' : 'compaction_unsupported_model'
  });
}

/** Chat-completion fallback summarizer (chunked for text, PDF for image-bearing history). */
async function summarizeWithChat(client, included, context) {
  const { model, maxSummaryChars, previousSummary, previousVersion, capabilities, options, fallbackReason } = context;
  const prompt = options.systemPrompt && String(options.systemPrompt).trim()
    ? String(options.systemPrompt).trim()
    : buildSummaryPrompt({ maxSummaryChars, previousSummary });
  const inputLimit = Number.isFinite(Number(options.inputCharsLimit))
    ? Math.max(1000, Math.floor(Number(options.inputCharsLimit)))
    : Math.max(1000, Number(capabilities?.maxInputChars) || 16000);
  const imageCount = countMessageImages(included);

  const runChat = async (messages) => {
    try {
      return await client.chat(
        { model, messages, reasoningEffort: 'none', signal: options.signal },
        {}
      );
    } catch (error) {
      throw toDuckError(error);
    }
  };
  const textOf = (result) =>
    String(
      typeof result === 'string'
        ? result
        : (result && (result.cleanContent ?? result.content ?? result.markdown ?? '')) || ''
    ).trim();

  // Image-bearing history: the native endpoint cannot see images, so send the complete history
  // (text + real images) as a context PDF. The renderer is injected by the OpenAI layer to keep
  // the protocol layer free of PDF dependencies.
  if (imageCount > 0) {
    if (typeof options.renderHistoryPdf !== 'function') {
      throw new DuckError('image-bearing summary requires a PDF renderer', {
        status: 503,
        type: 'summary_image_renderer_unavailable',
        code: 'summary_image_renderer_unavailable',
        retriable: false,
        detail: { imageCount }
      });
    }
    const rendered = await options.renderHistoryPdf({ messages: included, imageCount });
    const files = Array.isArray(rendered?.files) ? rendered.files.filter(Boolean) : [];
    if (!files.length) {
      throw new DuckError('failed to render history PDF for image summary', {
        status: 502,
        type: 'summary_image_incomplete',
        code: 'summary_image_incomplete',
        retriable: false,
        detail: { imageCount }
      });
    }
    const previousBlockForImages = previousSummary
      ? `Existing summary (merge new information; do not repeat unchanged details):\n${previousSummary}\n\n`
      : '';
    const instruction = [
      prompt,
      previousBlockForImages.trimEnd(),
      'The conversation is provided as an attached PDF that contains the full history and the original images.',
      'Summarize what each image actually shows, plus the user intent and how the image relates to the discussion.',
      'Do not claim to have seen an image whose content is not visible in the attachment; do not invent image details.'
    ]
      .filter(Boolean)
      .join('\n\n');
    const result = await runChat([{ role: 'user', content: instruction, files }]);
    const text = textOf(result).slice(0, maxSummaryChars);
    if (!text) {
      throw new DuckError('summarizer returned an empty summary', { status: 502, type: 'empty_summary', retriable: true });
    }
    const inputChars = instruction.length + estimateChars(included);
    return {
      ok: true,
      text,
      summary: text,
      model: (result && result.model) || model,
      inputChars,
      outputChars: text.length,
      coveredMessageCount: included.length,
      coveredPairCount: null,
      previousSummaryUsed: Boolean(previousSummary),
      previousSummaryVersion: previousVersion || null,
      summaryVersion: null,
      fixedCostWindowUsage: null,
      native: false,
      fallbackReason,
      imageCount,
      chunks: 1,
      contextPdf: rendered?.contextPdf ?? null,
      usage: {
        inputChars,
        outputChars: text.length,
        estimatedInputTokens: estimateTokens(inputChars),
        estimatedOutputTokens: estimateTokens(text.length)
      },
      finishReason: (result && result.finishReason) || null
    };
  }

  const previousBlock = previousSummary
    ? `Existing summary (merge new information; do not repeat unchanged details):\n${previousSummary}\n\n`
    : '';
  // v2.71：预算必须按最终 userContent 的真实长度计算。
  // 单块场景不需要为滚动摘要预留空间（否则小 inputCharsLimit + 大 maxSummaryChars 会误判超限）；
  // 只有确实需要多块时，才把每块滚动摘要限制在剩余预算内。
  const blockFor = (summary) =>
    summary ? `Existing summary (merge new information; do not repeat unchanged details):\n${summary}\n\n` : '';
  const fixedPrefix = `${prompt}\n\n`;
  const transcriptLabel = 'Conversation to summarize:\n';
  const baseOverhead = fixedPrefix.length + previousBlock.length + transcriptLabel.length;
  const wholeTranscriptChars = serializeMessages(included).length;
  if (baseOverhead + wholeTranscriptChars <= inputLimit) {
    const userContent = `${fixedPrefix}${previousBlock}${transcriptLabel}${serializeMessages(included)}`;
    const result = await runChat([{ role: 'user', content: userContent }]);
    const text = textOf(result).slice(0, maxSummaryChars);
    if (!text) {
      throw new DuckError('summarizer returned an empty summary', { status: 502, type: 'empty_summary', retriable: true });
    }
    return {
      ok: true,
      text,
      summary: text,
      model: (result && result.model) || model,
      inputChars: userContent.length,
      outputChars: text.length,
      coveredMessageCount: included.length,
      coveredPairCount: countPairs(included),
      previousSummaryUsed: Boolean(previousSummary),
      previousSummaryVersion: previousVersion || null,
      summaryVersion: null,
      fixedCostWindowUsage: null,
      native: false,
      fallbackReason,
      imageCount: 0,
      chunks: 1,
      usage: {
        inputChars: userContent.length,
        outputChars: text.length,
        estimatedInputTokens: estimateTokens(userContent.length),
        estimatedOutputTokens: estimateTokens(text.length)
      },
      finishReason: (result && result.finishReason) || null
    };
  }
  // 多块：固定开销之外的空间在“滚动摘要”和“本块正文”之间分配。
  // 全部给摘要把正文挤成 1 字符，全部给正文则下一块装不下摘要；取可用空间的 40% 给摘要。
  const emptyBlockOverhead = baseOverhead + blockFor('').length;
  const available = inputLimit - emptyBlockOverhead;
  if (available < 200) {
    throw new DuckError('the summarizer input budget is exhausted by the prompt', {
      status: 413,
      type: 'summary_input_too_large',
      code: 'summary_input_too_large',
      retriable: false,
      detail: { inputCharsLimit: inputLimit, promptChars: prompt.length, previousSummaryChars: previousSummary.length }
    });
  }
  const rollingBudget = Math.max(0, Math.min(maxSummaryChars, Math.floor(available * 0.4)));
  const transcriptBudget = available - rollingBudget;
  if (previousSummary.length > rollingBudget) {
    // 不静默截短既有摘要：无法同时装下既有摘要与正文时显式失败。
    throw new DuckError('the existing summary does not fit the chunked summarizer budget', {
      status: 413,
      type: 'summary_input_too_large',
      code: 'summary_input_too_large',
      retriable: false,
      detail: {
        inputCharsLimit: inputLimit,
        previousSummaryChars: previousSummary.length,
        rollingBudget,
        transcriptBudget
      }
    });
  }
  const chunks = chunkMessages(included, transcriptBudget);
  let rollingSummary = previousSummary;
  let rollingVersion = previousVersion;
  let inputChars = 0;
  let lastResult = null;
  for (const chunk of chunks) {
    const transcript = serializeMessages(chunk);
    const block = blockFor(rollingSummary);
    const userContent = `${fixedPrefix}${block}${transcriptLabel}${transcript}`;
    if (userContent.length > inputLimit) {
      // 不变量：预算计算与真实序列化必须一致；不一致时宁可显式失败也不发超限请求。
      throw new DuckError('summarizer input exceeds the configured limit', {
        status: 413,
        type: 'summary_input_too_large',
        code: 'summary_input_too_large',
        retriable: false,
        detail: { inputCharsLimit: inputLimit, actualChars: userContent.length, chunkChars: transcript.length }
      });
    }
    const result = await runChat([{ role: 'user', content: userContent }]);
    const text = textOf(result).slice(0, maxSummaryChars);
    if (!text) {
      throw new DuckError('summarizer returned an empty summary', { status: 502, type: 'empty_summary', retriable: true });
    }
    inputChars += userContent.length;
    // 滚动摘要必须限制在后续块的预留预算内，否则下一块会超限。
    rollingSummary = text.slice(0, Math.max(0, rollingBudget));
    rollingVersion = null;
    lastResult = result;
  }
  const text = String(rollingSummary || '').slice(0, maxSummaryChars);
  return {
    ok: true,
    text,
    summary: text,
    model: (lastResult && lastResult.model) || model,
    inputChars,
    outputChars: text.length,
    coveredMessageCount: included.length,
    coveredPairCount: null,
    previousSummaryUsed: Boolean(previousSummary),
    previousSummaryVersion: previousVersion || null,
    summaryVersion: rollingVersion || null,
    fixedCostWindowUsage: null,
    native: false,
    fallbackReason,
    imageCount: 0,
    chunks: chunks.length,
    usage: {
      inputChars,
      outputChars: text.length,
      estimatedInputTokens: estimateTokens(inputChars),
      estimatedOutputTokens: estimateTokens(text.length)
    },
    finishReason: (lastResult && lastResult.finishReason) || null
  };
}

export default {
  buildSummaryPrompt,
  serializeMessages,
  countMessageImages,
  estimateChars,
  estimateTokens,
  shouldCompact,
  summarizeMessages,
  FALLBACK_MIN_NEW_PAIRS,
  isCompactionSupported,
  getActivationTargetPairCount,
  parseCompactMarkers,
  countPairs,
  DEFAULT_MAX_SUMMARY_CHARS,
  MIN_SUMMARY_CHARS,
  MAX_SUMMARY_PROMPT_CHARS,
  SUMMARY_PROMPT_VERSION
};
