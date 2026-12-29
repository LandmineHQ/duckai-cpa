/**
 * POST /v1/chat/completions — OpenAI Chat Completions compatible handler.
 *
 * Responsibilities:
 *   - message normalization (string / typed parts, system+developer merging)
 *   - model + reasoning_effort resolution against the duck.ai catalog
 *   - tools mapping: web_search → webSearch, image_generation → imageGeneration
 *   - streaming (OpenAI chunk format, reasoning_content deltas) and non-streaming
 *   - citation marker cleanup + url_citation annotations / sources extension
 *   - estimated usage (4 chars ≈ 1 token)
 */

import crypto from 'node:crypto';
import { resolveConfiguredPrompt } from '../duck/prompt.js';
import {
  resolveModel,
  resolveReasoningEffort,
  parseTools,
  modelSupportsTool,
  getModelToolPolicy,
  ensureCatalogLoaded,
  resolveEffectiveTier,
  resolvePdfMaxPages
} from './models.js';
import {
  badRequest,
  conflict,
  OpenAIError,
  buildEstimatedUsage,
  genId,
  normalizeFinishReason,
  nowSec,
  toOpenAIError,
  errorPayload
} from './errors.js';

import { guardConversation } from './context-guard.js';
import { executeUpstreamChatTurn } from './gateway.js';
import { detectImageFormat, normalizeFormat, imageDataUri, imageMimeType } from '../duck/image-format.js';
import {
  buildToolProtocol,
  formatToolCallsForHistory,
  formatToolResult,
  normalizeToolDefinitions,
  parseToolCalls,
  stripToolCallText
} from './tool-protocol.js';
import { countMessagesTokens, countTextTokens } from './tokens.js';
import {
  spillMessagesToPdf,
  messageTextChars,
  pdfScopeKey,
  pdfFileFromState,
  attachPdfFile,
  hashConversationPrefix,
  stableAutoSessionKey,
  PDF_PURPOSE_TEXT,
  createToolsPdf,
  stripSpillInstruction,
  sanitizeFileMetadata
} from './context-spill.js';
import { assembleContextMessages, createContextRetryBuilder } from '../app/session/context-assembly.js';
import { planContextMemory, canReuseUpstreamPrefix } from '../app/session/context-planning.js';
import { resolveEffectiveToolset } from './tool-registry.js';
import {
  applySessionLogFields,
  loadAuthoritativeState,
  prepareAuthoritativeSessionDiff,
  replaySessionImagesFromState
} from '../app/session/authoritative-state.js';import {
  buildConversationStateWrite,
  nextEpoch,
  saveConversationState
} from '../app/session/conversation-save.js';
import {
  prepareManualCompaction,
  resolveManualCompactionEpoch
} from '../app/session/manual-compaction.js';
import {
  assertCompactionFallbackAllowed,
  buildCompactedSystemPrompt,
  evaluateCompactionTrigger,
  getCompactConfig,
  planCompactionSplit,
  splitForCompact,
  summarizeConversation
} from './compact.js';
import {
  buildCompressionRecord,
  buildManualCompactionPdf,
  findCompactionMarker,
  loadReusableCompactionPdf,
  resolveConversationSessionKey,
  COMPACTION_MARKER
} from './conversation-compact.js';
import { isImagePlaceholderText, mergeStoredImages, normalizeMessageImages, replaySessionImages } from './image-context.js';
import {
  clientViewOf,
  diffSession,
  firstUserHash,
  normalizeClientMessages,
  resolveEpochFlags,
  isEphemeralTitleRequest
} from './authoritative-session.js';

const MAX_SOURCES = 50;

/* ------------------------------------------------------------------ */
/* Citation handling                                                   */
/* ------------------------------------------------------------------ */

const COMPLETE_CITATION_RE = /<citation\b[^>]*?src\s*=\s*["']?([^"'\s>]+)["']?[^>]*>\s*<\/citation>/gi;
const EMPTY_CITATION_RE = /<citation\b[^>]*>\s*<\/citation>/gi;
const LOOSE_CITATION_TAG_RE = /<\/?citation\b[^>]*>/gi;

/** Replace `<citation src="N"></citation>` markers in a complete text. */
export function cleanCitationText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(COMPLETE_CITATION_RE, (_match, src) => (src ? `[${src}]` : ''))
    .replace(EMPTY_CITATION_RE, '')
    .replace(LOOSE_CITATION_TAG_RE, '');
}

const CITATION_PREFIX = '<citation';

/**
 * Streaming-safe citation filter. Text deltas may split the marker anywhere, so
 * a trailing fragment that could be the beginning of a marker is held back until
 * the next delta (or flushed at end of stream).
 */
export function createCitationFilter() {
  let pending = '';

  function findHold(text) {
    let searchFrom = 0;
    for (;;) {
      const openIndex = text.indexOf(CITATION_PREFIX, searchFrom);
      if (openIndex === -1) break;
      const closeIndex = text.indexOf('</citation>', openIndex);
      if (closeIndex === -1) return text.length - openIndex;
      searchFrom = closeIndex + '</citation>'.length;
    }
    for (let len = CITATION_PREFIX.length - 1; len > 0; len -= 1) {
      if (text.endsWith(CITATION_PREFIX.slice(0, len))) return len;
    }
    return 0;
  }

  return {
    process(delta, { flush = false } = {}) {
      if (typeof delta === 'string' && delta) pending += delta;
      if (!pending) return '';
      if (flush) {
        const flushed = cleanCitationText(pending);
        pending = '';
        return flushed;
      }
      let cleaned = pending.replace(COMPLETE_CITATION_RE, (_match, src) => (src ? `[${src}]` : ''));
      cleaned = cleaned.replace(EMPTY_CITATION_RE, '');
      const hold = findHold(cleaned);
      if (hold > 0) {
        const out = cleaned.slice(0, cleaned.length - hold);
        pending = cleaned.slice(cleaned.length - hold);
        return out;
      }
      pending = '';
      return cleaned;
    }
  };
}

/* ------------------------------------------------------------------ */
/* Content / message normalization                                     */
/* ------------------------------------------------------------------ */

const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text']);
/** v2.65：会走图片归一化的 part 类型（input_file 只有 image/* 才生效）。 */
const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image', 'input_file']);

/** MIME 别名字段：Anthropic(media_type) / OpenAI(mime_type) / LiteLLM(format) 都见过。 */
const IMAGE_MIME_KEYS = [
  'mime_type',
  'mimeType',
  'media_type',
  'mediaType',
  'content_type',
  'contentType',
  'mime',
  'format',
  'image_format',
  'imageFormat'
];
const IMAGE_FILENAME_KEYS = ['filename', 'file_name', 'fileName', 'name'];
/** 内联 base64 字段别名。 */
const IMAGE_B64_KEYS = ['data', 'b64', 'base64', 'image_base64', 'base64_data', 'file_data'];
/** data URL / 图片地址字段别名。 */
const IMAGE_URL_KEYS = ['url', 'dataUrl', 'data_url', 'image_url', 'imageUrl'];

/** 远程 URL 一律不下载（SSRF 策略），命中即显式 400，不静默丢图。 */
const REMOTE_IMAGE_URL_RE = /^(?:https?|ftp|file|blob|s3|gs|gcs|azure):|^\/\//i;

const MIME_BY_IMAGE_EXTENSION = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif'
};

/**
 * Normalize message content to plain text.
 * Accepts a string or an array of parts; image parts are ignored here (see
 * `normalizeContentParts`), because this helper only needs the text.
 */
export function normalizeContent(content) {
  return normalizeContentParts(content).text;
}

/**
 * v2.44 / v2.65：文本 + 图片 part 一起归一化（图片用于上游多模态输入 / 生图回放）。
 * 支持 OpenAI（image_url/input_image）、Anthropic/LiteLLM（image+source.base64）、
 * 平铺 base64（image+data/b64 + mime_type/media_type/format）以及 input_file（image/*）。
 * 仅接受 data URL / 内联 base64；远程 URL 不在这里下载（避免 SSRF/额外网络），
 * 命中远程 http(s) URL 时抛 400 `image_url_remote_unsupported`（不再静默丢图）。
 * @returns {{ text: string, images: Array<{mimeType:string,dataUrl:string}> }}
 */
export function normalizeContentParts(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (content == null) return { text: '', images: [] };
  if (typeof content === 'number' || typeof content === 'boolean') return { text: String(content), images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const parts = [];
  const images = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
    if (TEXT_PART_TYPES.has(type)) {
      const text = typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : '';
      if (text) parts.push(text);
      continue;
    }
    if (IMAGE_PART_TYPES.has(type)) {
      const image = normalizeImagePart(part);
      if (image) images.push(image);
    }
  }
  return { text: parts.join('\n'), images };
}

function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** 按别名列表从对象上读取第一个非空字符串。 */
function readStringField(source, keys) {
  if (!source || typeof source !== 'object') return '';
  for (const key of keys) {
    const value = asNonEmptyString(source[key]);
    if (value) return value;
  }
  return '';
}

/** MIME 值（`image/png` / `png` / `jpg`）→ 规范化 `image/*`；非图片返回 ''。 */
function normalizeImageMimeValue(value) {
  const raw = asNonEmptyString(value).toLowerCase();
  if (!raw) return '';
  const mime = raw.includes('/') ? raw : `image/${raw}`;
  if (!mime.startsWith('image/')) return '';
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/svg') return 'image/svg+xml';
  return mime;
}

/** 从 part/source 的 MIME 别名里取 image/*（裸格式串也认）。 */
function readImageMimeHint(source) {
  if (!source || typeof source !== 'object') return '';
  for (const key of IMAGE_MIME_KEYS) {
    const mime = normalizeImageMimeValue(source[key]);
    if (mime) return mime;
  }
  return '';
}

function imageMimeFromFilename(filename) {
  const name = asNonEmptyString(filename);
  if (!name) return '';
  const match = /\.([a-z0-9]+)$/i.exec(name);
  if (!match) return '';
  return MIME_BY_IMAGE_EXTENSION[match[1].toLowerCase()] || '';
}

/**
 * `data:image/png;base64,<b64>` → `{mimeType,dataUrl}`。
 * base64 去掉空白后重新拼 data URL，保证「上游收到的」与「历史保存的」完全一致。
 */
function imagePartFromDataUrl(value) {
  const raw = asNonEmptyString(value);
  if (!raw || !/^data:/i.test(raw)) return null;
  const comma = raw.indexOf(',');
  if (comma <= 5) return null;
  const header = raw.slice(5, comma);
  const match = /^(image\/[a-zA-Z0-9.+-]+)((?:;[^,]*)?)$/i.exec(header);
  if (!match) return null;
  if (!/;base64(?:;|$)/i.test(match[2] || '')) return null;
  const b64 = raw.slice(comma + 1).replace(/\s+/g, '');
  if (!b64) return null;
  const mime = normalizeImageMimeValue(match[1]);
  if (!mime) return null;
  return { mimeType: mime, dataUrl: `data:${mime};base64,${b64}` };
}

/**
 * 内联 base64 → data URL。MIME 依次取：显式别名 → base64 魔数探测。
 * 既没有 MIME 提示、魔数也认不出时不当作图片（避免把普通文本当 base64 图片）。
 */
function imagePartFromBase64(value, mimeHint) {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  // source.type 标错（把 data URL 放在 base64 字段）时也能救回来
  const asDataUrl = imagePartFromDataUrl(raw);
  if (asDataUrl) return asDataUrl;
  const b64 = raw.replace(/\s+/g, '');
  if (!b64) return null;
  const hint = normalizeImageMimeValue(mimeHint);
  const detected = detectImageFormat(b64, 'unknown');
  if (!hint && detected === 'unknown') return null;
  const mime = hint || imageMimeType(detected);
  return { mimeType: mime, dataUrl: `data:${mime};base64,${b64}` };
}

/**
 * v2.65：图片 part → `{ mimeType, dataUrl }`；不认识的 part 返回 null。
 * 兼容形状：
 *   - OpenAI：`{type:'image_url'|'input_image', image_url:'data:...' | {url:'data:...'}}`
 *   - Anthropic / LiteLLM：`{type:'image', source:{type:'base64', media_type, data}}`
 *   - 平铺 base64：`{type:'image', data|b64|base64, mime_type|media_type|format}`
 *   - 文件：`{type:'input_file', file_data|file_url, mime_type|mimeType|filename}`
 * SSRF 策略不变：只接受 data URL / 内联 base64，不下载远程 URL；
 * 远程 http(s) URL 抛 400 `image_url_remote_unsupported`，避免再次「静默丢图」。
 * @returns {{mimeType:string,dataUrl:string}|null}
 */
export function normalizeImagePart(part) {
  if (!part || typeof part !== 'object') return null;
  const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
  const source = part.source && typeof part.source === 'object' && !Array.isArray(part.source) ? part.source : null;

  // input_file：只有 MIME（或扩展名）判定为 image/* 才按图片处理，其余附件走文件流程
  let fileMime = '';
  if (type === 'input_file') {
    fileMime = readImageMimeHint(part) || imageMimeFromFilename(readStringField(part, IMAGE_FILENAME_KEYS));
    if (!fileMime) return null;
  }

  // 1) data URL（字符串字段或 {url:'data:...'} 对象）
  const candidates = [];
  if (typeof part.image_url === 'string') candidates.push(part.image_url);
  else if (part.image_url && typeof part.image_url === 'object') candidates.push(readStringField(part.image_url, IMAGE_URL_KEYS));
  if (typeof part.image === 'string') candidates.push(part.image);
  else if (part.image && typeof part.image === 'object') candidates.push(readStringField(part.image, IMAGE_URL_KEYS));
  candidates.push(readStringField(part, [...IMAGE_URL_KEYS, 'file_url', 'file_data']));
  if (source) candidates.push(readStringField(source, IMAGE_URL_KEYS));
  for (const candidate of candidates) {
    const image = imagePartFromDataUrl(candidate);
    if (image) return image;
  }

  // 2) 内联 base64（Anthropic source.data / 平铺 data・b64 / input_file.file_data）
  const inlineB64 = readStringField(part, IMAGE_B64_KEYS) || (source ? readStringField(source, IMAGE_B64_KEYS) : '');
  if (inlineB64) {
    const mimeHint = fileMime || readImageMimeHint(part) || (source ? readImageMimeHint(source) : '');
    const image = imagePartFromBase64(inlineB64, mimeHint);
    if (image) return image;
  }

  // 3) 远程 URL：不下载（SSRF 策略）也不静默丢弃 → 明确 400
  const remote = candidates.find((candidate) => REMOTE_IMAGE_URL_RE.test(asNonEmptyString(candidate)));
  if (remote) {
    throw badRequest(
      '不支持远程图片 URL：网关只接受 data URL（data:image/...;base64,...）或内联 base64 图片，' +
        '不会代为下载 http(s) 图片。请由客户端下载后以内联 base64 重新发送。',
      'image_url',
      'image_url_remote_unsupported'
    );
  }
  return null;
}

/**
 * Normalize OpenAI chat `messages` into system parts + a user/assistant history.
 * @returns {{systemParts: string[], conversation: Array<{role:string,content:string}>, promptChars: number}}
 */
export function normalizeChatMessages(rawMessages, { allowEmptyUser = false } = {}) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw badRequest('"messages" must be a non-empty array', 'messages', 'messages_required');
  }

  const systemParts = [];
  const conversation = [];
  let userMessages = 0;

  rawMessages.forEach((message, index) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw badRequest(`messages[${index}] must be an object`, 'messages');
    }
    const role = typeof message.role === 'string' ? message.role.trim().toLowerCase() : '';
    const normalized = normalizeContentParts(message.content);
    const content = normalized.text;
    const images = normalizeMessageImages([
      ...normalized.images,
      ...(Array.isArray(message.images) ? message.images : [])
    ]);
    if (role === 'system' || role === 'developer') {
      if (content.trim()) systemParts.push(content);
      return;
    }
    if (role === 'user') {
      userMessages += 1;
      conversation.push({ role: 'user', content, ...(images.length ? { images } : {}) });
      return;
    }
    if (role === 'assistant') {
      // v2.44：客户端回放 tool_calls 时编码成文本（duck.ai 没有 tool role）
      const toolText = formatToolCallsForHistory(message.tool_calls);
      const merged = [content, toolText].filter(Boolean).join('\n');
      conversation.push({ role: 'assistant', content: merged, ...(images.length ? { images } : {}) });
      return;
    }
    if (role === 'tool' || role === 'function') {
      // v2.44：客户端执行完工具后回传 role:"tool" → 编码为上游可读 user 文本
      const name = typeof message.name === 'string' ? message.name : '';
      conversation.push({
        role: 'user',
        content: formatToolResult({ name, result: message.content })
      });
      return;
    }
    throw badRequest(`messages[${index}].role "${role || '(missing)'}" is not supported`, 'messages');
  });

  const hasUserText = conversation.some((message) => message.role === 'user' && message.content.trim());
  if (!allowEmptyUser && (userMessages === 0 || !hasUserText)) {
    throw badRequest('messages must contain at least one non-empty user message', 'messages');
  }

  const promptChars =
    systemParts.reduce((sum, part) => sum + part.length, 0) +
    conversation.reduce((sum, message) => sum + message.content.length, 0);

  return { systemParts, conversation, promptChars };
}

/** Combine configured prompt (duck.ai generator / custom / none) + per-model prompt + request system parts. */
export function composeSystemPrompt(config, resolvedModel, parts = []) {
  const collected = [];
  const defaults = config?.prompts?.defaults;
  const gatewayPrompt = resolveConfiguredPrompt(config);
  if (typeof gatewayPrompt === 'string' && gatewayPrompt.trim()) collected.push(gatewayPrompt.trim());
  if (defaults && typeof defaults === 'object') {
    const perModel = defaults[resolvedModel.id] ?? defaults[resolvedModel.requested];
    if (typeof perModel === 'string' && perModel.trim()) collected.push(perModel.trim());
  }
  for (const part of parts) {
    if (typeof part === 'string' && part.trim()) collected.push(part.trim());
  }
  return collected.join('\n\n');
}

/**
 * Build the DuckClient message list. `prompts.mode === 'inline'` is the fallback
 * for upstream deployments that reject the `system` role: instructions are
 * prepended to the first user message instead.
 */
export function buildDuckMessages({ systemPrompt = '', conversation = [], promptMode = 'system' } = {}) {
  const messages = [];
  const history = conversation.map((message) => ({
    role: message.role,
    content: message.content,
    ...(Array.isArray(message.images) && message.images.length ? { images: message.images } : {}),
    ...(Array.isArray(message.files) && message.files.length ? { files: message.files } : {})
  }));
  if (systemPrompt && systemPrompt.trim()) {
    if (promptMode === 'inline') {
      const firstUser = history.findIndex((message) => message.role === 'user');
      if (firstUser === -1) {
        history.unshift({ role: 'user', content: `[系统指令] ${systemPrompt}` });
      } else {
        history[firstUser] = {
          ...history[firstUser],
          role: 'user',
          content: `[系统指令] ${systemPrompt}\n\n[用户] ${history[firstUser].content}`
        };
      }
    } else {
      messages.push({ role: 'system', content: systemPrompt });
    }
  }
  messages.push(...history);
  return messages;
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

/**
 * v2.45：把客户端工具协议附加到“第一条 user 消息”（稳定前缀）。
 *
 * 为什么不是最后一条：协议若只加在当轮最后一条 user 上，下一轮该消息变成历史时协议会消失，
 * 上游看到的历史文本发生变化 → 前缀缓存（duck.ai 的 prompt cache）失效。
 * 固定在第一条 user 上，只要工具列表不变，每次请求的历史前缀逐字节一致。
 * @param {Array<{role:string, content:string}>} messages
 * @param {string} protocol
 */
export function injectProtocolIntoFirstUser(messages, protocol) {
  if (!Array.isArray(messages) || !protocol) return messages;
  const firstUserIndex = messages.findIndex((message) => message && message.role === 'user');
  if (firstUserIndex < 0) return messages;
  return messages.map((message, index) =>
    index === firstUserIndex
      ? { ...message, content: `${message.content}\n\n${protocol}` }
      : message
  );
}

/**
 * Resolve capability flags from the request (`tools` array + `web_search` /
 * `image_generation` shortcuts) and validate them against config + model.
 */
export function resolveToolFlags(config, model, body = {}, gatewayToolPolicy = null) {
  const policy = gatewayToolPolicy || getModelToolPolicy(config);
  // v2.23：dropUnsupported 默认 true（静默清理）；false 时才报错
  const strict = policy.dropUnsupported === false;
  const parsed = parseTools(config, body.tools);
  const requestedWebSearch = parsed.webSearch || body.web_search === true || body.webSearch === true;
  const requestedImage = parsed.imageGeneration || body.image_generation === true || body.imageGeneration === true;

  // v2.22：每模型工具开关（只能关闭上游支持的 tool）
  const perModel = policy.perModel?.[model?.id] && typeof policy.perModel[model.id] === 'object' ? policy.perModel[model.id] : {};
  const dropped = [];
  const decide = (tool, requested) => {
    if (!requested) return false;
    if (!modelSupportsTool(model, tool)) {
      dropped.push({ tool, reason: 'model_not_supported' });
      return false;
    }
    if (perModel[tool] === false) {
      dropped.push({ tool, reason: 'admin_disabled' });
      return false;
    }
    if (config?.tools?.[tool === 'web_search' ? 'webSearch' : 'imageGeneration'] === false) {
      dropped.push({ tool, reason: 'server_disabled' });
      return false;
    }
    return true;
  };
  const webSearch = decide('web_search', requestedWebSearch);
  const imageGeneration = decide('image_generation', requestedImage);
  for (const type of parsed.unsupported) {
    dropped.push({ tool: type, reason: 'unsupported_type' });
  }

  if (strict && dropped.length) {
    const first = dropped[0];
    const messages = {
      unsupported_type: `Unsupported tool type(s): ${dropped
        .filter((item) => item.reason === 'unsupported_type')
        .map((item) => item.tool)
        .join(', ')}. Only "web_search" and "image_generation" are supported.`,
      model_not_supported: `Model "${model?.id}" does not support ${first.tool}`,
      admin_disabled: `${first.tool} is disabled for model "${model?.id}" in model configuration`,
      server_disabled: `${first.tool} is disabled in server configuration`
    };
    const codes = {
      unsupported_type: 'unsupported_tool',
      model_not_supported: 'tool_not_supported',
      admin_disabled: 'tool_not_supported',
      server_disabled: 'tool_disabled'
    };
    throw badRequest(messages[first.reason], 'tools', codes[first.reason]);
  }
  // v2.39：function tools 由网关处理，不受上游 modelSupportsTool 限制
  return { webSearch, imageGeneration, dropped };
}

/* ------------------------------------------------------------------ */
/* Usage tracking (v2.24)                                              */
/* ------------------------------------------------------------------ */

/** 把本次请求的 token 用量挂到 ctx.log，供 store 在写日志时累计。 */
export function recordUsageOnLog(ctx, usage) {
  if (!ctx || !usage || typeof usage !== 'object') return;
  const prompt = Math.max(0, Math.trunc(Number(usage.prompt_tokens) || 0));
  const completion = Math.max(0, Math.trunc(Number(usage.completion_tokens) || 0));
  const total = Math.max(0, Math.trunc(Number(usage.total_tokens) || prompt + completion));
  if (!total) return;
  ctx.log.tokens = { prompt, completion, total, estimated: usage.estimated !== false };
}

/**
 * v2.31：把本次对话写入「会话历史」（SQLite，只读）。
 * 记录：身份 + sessionKey + 模型 + system 提示词 + 本轮消息（用户 + 助手）。
 */
export function recordHistoryOnLog(
  ctx,
  { messages = [], assistantText = '', model = null, images = [], toolCalls = [], reasoning = '', sources = [] } = {}
) {
  try {
    const record = ctx?.history?.record;
    if (typeof record !== 'function') return;
    const normalized = [];
    for (const message of Array.isArray(messages) ? messages : []) {
      if (!message || !message.role) continue;
      if (message.role === 'system' || message.role === 'developer') continue;
      let content = '';
      if (typeof message.content === 'string') content = message.content;
      else if (Array.isArray(message.content)) {
        content = message.content
          .map((part) => (typeof part === 'string' ? part : part && (part.text || part.content) ? part.text || part.content : ''))
          .filter(Boolean)
          .join('\n');
      }
      const files = Array.isArray(message.files)
        ? message.files
            .filter((file) => file && (file.filename || file.mimeType))
            .slice(0, 4)
            .map((file) => ({
              filename: String(file.filename || 'attachment'),
              mimeType: String(file.mimeType || 'application/octet-stream'),
              ...(Number.isFinite(Number(file.pages)) ? { pages: Number(file.pages) } : {}),
              ...(Number.isFinite(Number(file.bytes)) ? { bytes: Number(file.bytes) } : {}),
              ...(typeof file.text === 'string' && file.text ? { text: file.text.slice(0, 200000) } : {})
            }))
        : [];
      const messageImages = (Array.isArray(message.images) ? message.images : [])
        .map((image) => {
          if (!image || typeof image !== 'object') return null;
          let b64 = typeof image.b64 === 'string' ? image.b64 : '';
          let format = typeof image.format === 'string' ? image.format.toLowerCase().replace(/^image\//, '') : '';
          if (!b64 && typeof image.dataUrl === 'string') {
            const match = image.dataUrl.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/);
            if (match) {
              format = match[1].toLowerCase();
              b64 = match[2];
            }
          }
          if (!b64) return null;
          return {
            b64,
            format: format || 'png',
            ...(typeof image.model === 'string' && image.model ? { model: image.model } : {})
          };
        })
        .filter(Boolean)
        .slice(0, 4);
      if (!content && !files.length && !messageImages.length) continue;
      normalized.push({
        role: String(message.role),
        content,
        ...(messageImages.length ? { images: messageImages } : {}),
        ...(files.length ? { files } : {})
      });
    }
    // v2.36：助手消息附带工具调用（位置/生图/联网）、生成图片与思考过程，供「会话历史」只读展示。
    if (assistantText || images.length || toolCalls.length) {
      // v2.58：只有图片时不要把占位文本当普通回复写入历史；历史用 images 渲染。
      const rawAssistantText = String(assistantText || '');
      const historyText =
        Array.isArray(images) && images.length && isImagePlaceholderText(rawAssistantText) ? '' : rawAssistantText;
      const assistant = { role: 'assistant', content: historyText };
      if (reasoning) assistant.reasoning = String(reasoning);
      if (Array.isArray(images) && images.length) {
        assistant.images = images
          .filter((image) => image && typeof image.b64 === 'string' && image.b64)
          .slice(0, 4)
          .map((image) => ({
            b64: image.b64,
            format: image.format || 'png',
            model: image.model || null,
            // v2.65：生成图回放元数据（duck.ai generated-image part 需要 id/moderationToken/宽高）
            ...(image.kind ? { kind: image.kind } : {}),
            ...(image.id ? { id: image.id } : {}),
            ...(image.moderationToken ? { moderationToken: image.moderationToken } : {}),
            ...(Number.isFinite(image.width) ? { width: image.width } : {}),
            ...(Number.isFinite(image.height) ? { height: image.height } : {})
          }));
      }
      if (Array.isArray(toolCalls) && toolCalls.length) {
        assistant.toolCalls = toolCalls.slice(0, 20).map((call) => ({
          name: call && call.name ? String(call.name) : 'tool',
          callId: call && call.callId ? String(call.callId) : null,
          ...(call && call.args !== undefined ? { args: call.args } : {}),
          ...(call && call.result !== undefined ? { result: call.result } : {})
        }));
      }
      if (Array.isArray(sources) && sources.length) {
        assistant.sources = sources.slice(0, 20).map((source) => ({
          url: String(source.url || ''),
          title: source.title ? String(source.title) : null
        }));
      }
      normalized.push(assistant);
    }
    if (!normalized.length) return;
    record({
      identityId: ctx.log?.identityId || ctx.identityRoute?.identityId || null,
      identityLabel: ctx.log?.identityLabel || null,
      sessionKey: ctx.historySessionKey || ctx.sessionKey || null,
      model: model || ctx.log?.model || null,
      systemPrompt: typeof ctx.systemPromptSnapshot === 'string' ? ctx.systemPromptSnapshot : null,
      messages: normalized,
      injection: ctx.historyInjection || null,
      ts: Date.now()
    });
  } catch {
    // 历史记录失败不影响主流程
  }
}

/* ------------------------------------------------------------------ */
/* Sources / images                                                    */
/* ------------------------------------------------------------------ */

function asResultArray(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.results)) return value.results;
  if (value && Array.isArray(value.citations)) return value.citations;
  return [];
}

/** Normalize one citation/search result into `{url,title,...}`. */
export function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url =
    typeof raw.url === 'string' && raw.url
      ? raw.url
      : typeof raw.href === 'string' && raw.href
        ? raw.href
        : typeof raw.link === 'string' && raw.link
          ? raw.link
          : '';
  if (!url) return null;
  const source = { url };
  const title =
    typeof raw.title === 'string' && raw.title
      ? raw.title
      : typeof raw.site === 'string' && raw.site
        ? raw.site
        : url;
  source.title = title;
  for (const field of ['snippet', 'domain', 'root_domain', 'site_name', 'published', 'id']) {
    if (raw[field] !== undefined && raw[field] !== null) source[field] = raw[field];
  }
  return source;
}

/** Merge one or more source lists, dedupe by URL, cap at MAX_SOURCES. */
export function mergeSources(...lists) {
  const byUrl = new Map();
  for (const list of lists) {
    for (const raw of asResultArray(list)) {
      const source = normalizeSource(raw);
      if (source && !byUrl.has(source.url)) byUrl.set(source.url, source);
    }
  }
  return [...byUrl.values()].slice(0, MAX_SOURCES);
}

/** OpenAI `url_citation` annotations from normalized sources. */
export function buildAnnotations(sources) {
  return sources
    .filter((source) => source && source.url)
    .map((source) => ({
      type: 'url_citation',
      url_citation: {
        url: source.url,
        title: source.title || source.url
      }
    }));
}

/**
 * v2.35：OpenAI Chat Completions 没有官方的「assistant 返回图片」字段，主流 OpenAI 兼容网关
 * （OpenRouter / LobeChat / OpenWebUI 等）使用 `message.images`：
 *   { type: "image_url", image_url: { url: "data:<mime>;base64,<b64>" } }
 * 这里同时保留 b64_json/format（旧客户端与调试用），并修正真实 MIME（duck.ai 实际返回 JPEG）。
 */
export function toChatImage(image) {
  const format = detectImageFormat(image.b64, normalizeFormat(image.format) || 'png');
  return {
    type: 'image_url',
    image_url: { url: imageDataUri(image.b64, format) },
    b64_json: image.b64,
    format,
    mime_type: imageMimeType(format),
    ...(Number.isFinite(image.width) ? { width: image.width } : {}),
    ...(Number.isFinite(image.height) ? { height: image.height } : {}),
    ...(image.model ? { model: image.model } : {})
  };
}

/**
 * v2.37：把「工具调用 + 审批决策 + 生成图片」归一化成统一的 toolCalls 列表。
 * 会话历史与连接测试共用（前端 ChatMessageBubble 展示）。
 * @param {{ toolCalls?: any[], approvals?: any[], images?: any[] }} [source]
 * @returns {Array<{name: string, callId?: string, args?: string, result?: string}>}
 */
export function normalizeToolCalls({ toolCalls = [], approvals = [], images = [] } = {}) {
  const list = [];
  const toText = (value) => {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!call || typeof call !== 'object') continue;
    const item = { name: String(call.name || 'tool') };
    if (call.callId) item.callId = String(call.callId);
    if (call.args !== undefined) item.args = toText(call.args);
    if (call.result !== undefined) item.result = toText(call.result);
    list.push(item);
  }
  for (const approval of Array.isArray(approvals) ? approvals : []) {
    if (!approval || approval.approved === null || approval.approved === undefined) continue;
    list.push({
      name: String(approval.toolName || approval.purpose || 'approval'),
      result: approval.approved ? '已批准' : '已拒绝'
    });
  }
  if (Array.isArray(images) && images.length && !list.some((item) => /generate|image/i.test(item.name))) {
    list.unshift({ name: 'GenerateImage', result: `已生成 ${images.length} 张图片` });
  }
  return list;
}

/** Normalize images emitted by DuckClient (`{b64, format, ...}`). */
export function normalizeImage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const b64 =
    typeof raw.b64 === 'string'
      ? raw.b64
      : typeof raw.b64Image === 'string'
        ? raw.b64Image
        : typeof raw.b64_json === 'string'
          ? raw.b64_json
          : typeof raw.result === 'string'
            ? raw.result
            : '';
  if (!b64) return null;
  const format =
    typeof raw.format === 'string' && raw.format
      ? raw.format.toLowerCase().replace(/^image\//, '')
      : 'png';
  return {
    b64,
    format,
    // v2.65：保留生成图回放需要的元数据（duck.ai 用 generated-image part + moderationToken 原样回放）。
    ...(raw.kind === 'generated' || raw.generated === true ? { kind: 'generated' } : {}),
    ...(typeof raw.id === 'string' || typeof raw.id === 'number' ? { id: String(raw.id) } : {}),
    ...(typeof raw.moderationToken === 'string' && raw.moderationToken
      ? { moderationToken: raw.moderationToken }
      : {}),
    ...(Number.isFinite(raw.width) ? { width: raw.width } : {}),
    ...(Number.isFinite(raw.height) ? { height: raw.height } : {}),
    ...(typeof raw.modelDisplayName === 'string' && raw.modelDisplayName
      ? { model: raw.modelDisplayName }
      : typeof raw.model === 'string' && raw.model
        ? { model: raw.model }
        : {})
  };
}

export function mergeImages(...lists) {
  const seen = new Set();
  const result = [];
  for (const list of lists) {
    for (const raw of Array.isArray(list) ? list : []) {
      const image = normalizeImage(raw);
      if (!image || seen.has(image.b64)) continue;
      seen.add(image.b64);
      result.push(image);
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Headers / payload helpers                                           */
/* ------------------------------------------------------------------ */

function setResolutionHeaders(ctx, resolved, reasoning) {
  try {
    ctx.res.setHeader('X-Duckai-Model', resolved.id);
    ctx.res.setHeader('X-Duckai-Reasoning-Effort', reasoning.effort);
    if (reasoning.adjusted) {
      ctx.res.setHeader('X-Duckai-Reasoning-Adjusted', 'true');
      if (reasoning.note) ctx.res.setHeader('X-Duckai-Reasoning-Note', encodeURIComponent(reasoning.note));
    }
  } catch {
    // Headers may already be sent if a handler failed late; ignore.
  }
}

export function buildChatCompletion({
  id,
  created,
  model,
  content,
  reasoning,
  sources,
  images,
  finishReason,
  usage,
  toolCalls
}) {
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
  const message = {
    role: 'assistant',
    content: hasToolCalls && !content ? null : content || '',
    refusal: null
  };
  if (hasToolCalls) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning_content = reasoning;
  if (sources && sources.length) {
    message.annotations = buildAnnotations(sources);
    message.sources = sources;
  }
  if (images && images.length) message.images = images.map(toChatImage);
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: hasToolCalls ? 'tool_calls' : normalizeFinishReason(finishReason)
      }
    ],
    usage,
    system_fingerprint: null
  };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx request context built by src/http/server.js
 */
export async function handleChatCompletions(req, res, ctx) {
  ctx.log.endpoint = 'POST /v1/chat/completions';
  const body = ctx.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }

  await ensureCatalogLoaded(ctx);
  const resolved = resolveModel(ctx.config, body.model, { ctx });
  ctx.log.model = resolved.id;
  const ephemeralRequest = isEphemeralTitleRequest(body);
  if (ephemeralRequest) ctx.log.ephemeralRequest = true;

  const messages = normalizeChatMessages(body.messages);
  ctx.log.promptChars = messages.promptChars;
  // v2.51：Codex 手动压缩 marker → marker 之前旧对话 + 摘要进 context PDF，之后为 hot text。
  const rawRequestMessages = Array.isArray(body.messages) ? body.messages : [];
  const manualMarker = findCompactionMarker(rawRequestMessages);
  const responseStore = ctx.responsesStore || null;
  const conversationSessionKey = resolveConversationSessionKey({
    ctx,
    body,
    model: resolved.id,
    conversation: messages.conversation,
    marker: manualMarker
  });
  ctx.chatConversationKey = conversationSessionKey;
  ctx.historySessionKey = ctx.sessionKey || ctx.conversationKey || conversationSessionKey;
  let sessionStateRepaired = false;
  let manualCompaction = null;
  const conversationState = await loadAuthoritativeState({ responseStore, conversationSessionKey });
  // v2.58：客户端只回放占位文本时，从 session 状态恢复真实图片。
  messages.conversation = replaySessionImagesFromState(messages.conversation, conversationState);
  if (manualMarker) {
    const prepared = await prepareManualCompaction({
      kind: 'chat',
      conversationSessionKey,
      conversationState,
      marker: manualMarker,
      responseStore
    });
    manualCompaction = prepared.manualCompaction;
    // 真正压缩：摘要只进 PDF；hot = marker 之后的消息（含当前 user），旧历史/摘要不进入文本。
    const hot = normalizeChatMessages(manualMarker.hot, { allowEmptyUser: true });
    messages.conversation = hot.conversation;
    messages.systemParts = [...messages.systemParts, ...hot.systemParts];
    messages.promptChars = manualMarker.hot.reduce(
      (sum, message) => sum + String(message && message.content ? message.content : '').length,
      0
    );
    Object.assign(ctx.log, prepared.logPatch);
  }
  // v2.59：authoritative session —— 客户端旧历史只用于 diff，canonical 由网关维护。
  let authoritativeDiff = null;
  {
    const replayedIncoming = replaySessionImagesFromState(rawRequestMessages, conversationState);
    const clientIncoming = replayedIncoming.filter(
      (message) => message && !['system', 'developer'].includes(String(message.role || '').toLowerCase())
    );
    const preparedDiff = prepareAuthoritativeSessionDiff({
      ctx,
      body,
      state: conversationState,
      incoming: clientIncoming,
      kind: 'chat',
      manualCompaction,
      ephemeralRequest
    });
    if (preparedDiff) {
      authoritativeDiff = preparedDiff.diff;
      const fullCanonical = normalizeChatMessages(authoritativeDiff.canonical, { allowEmptyUser: true });
      const rawCanonical = authoritativeDiff.canonical;
      messages.conversation = fullCanonical.conversation.map((message, index) => {
        const source = rawCanonical[index];
        return {
          ...message,
          ...(source && Array.isArray(source.images) && source.images.length ? { images: source.images } : {})
        };
      });
      messages.promptChars = fullCanonical.promptChars;
      sessionStateRepaired = applySessionLogFields(ctx.log, authoritativeDiff);
    } else if (manualCompaction) {
      const { sessionEpoch, sessionMode } = resolveManualCompactionEpoch({ conversationState, manualCompaction });
      ctx.log.sessionEpoch = sessionEpoch;
      ctx.log.sessionMode = sessionMode;
    }
  }
  const rawReasoningRequested = body.reasoning_effort ?? body.reasoning?.effort;
  // 先做语法与范围校验（非法枚举直接 400），选中身份后再按身份 tier 过滤/降级。
  resolveReasoningEffort(resolved.model, rawReasoningRequested);
  const flags = resolveToolFlags(ctx.config, resolved.model, body);
  if (flags.dropped && flags.dropped.length) ctx.log.droppedTools = flags.dropped;
  // v2.66：客户端工具集在拿到 storedConversation 之后统一解析（见下）。
  // 这里只保留内置工具 flags，避免把 `tools: undefined` 当成空集。
  let systemPrompt = composeSystemPrompt(ctx.config, resolved, messages.systemParts);
  // v2.59：authoritative session 的 system prompt 属于会话前缀；压缩摘要保存在 state.systemPrompt，
  // 普通轮次必须复用同一前缀（system/tools 变化视为压缩/新 epoch）。
  if (authoritativeDiff && conversationState?.systemPrompt) {
    systemPrompt = conversationState.systemPrompt;
  }
  // v2.11: routed identity is needed before compaction (summary is an upstream call).
  if (typeof ctx.selectIdentity === 'function') {
    const paidModel =
      ctx.config?.duck?.allowPaidModels === true && (resolved.paid === true || resolved.model?.paid === true);
    await ctx.selectIdentity({ paidModel });
  }
  const effectiveTier = resolveEffectiveTier(ctx);
  const reasoning = resolveReasoningEffort(resolved.model, rawReasoningRequested, { tier: effectiveTier });
  // v2.47：服务端会话模式。默认 stateless；需要显式开启（config conversations.mode=server，
  // 或请求头 X-Conversation-Mode: server / X-Conversation-Delta: true）。
  const headerMode = String(ctx.req?.headers?.['x-conversation-mode'] || '').toLowerCase();
  const deltaRequested = String(ctx.req?.headers?.['x-conversation-delta'] || body.conversation_delta || '') === 'true';
  const configuredMode = ctx.config?.conversations?.mode || 'stateless';
  const conversationMode = deltaRequested
    ? 'server'
    : headerMode === 'server'
      ? 'server'
      : headerMode === 'stateless'
        ? 'stateless'
        : configuredMode === 'server'
          ? 'server'
          : 'stateless';
  if (conversationMode === 'server' && !ctx.sessionKey) {
    throw badRequest(
      'conversation mode "server" requires an X-Session-Id header (or session_id in body)',
      'X-Session-Id',
      'session_required'
    );
  }
  let storedConversation = null;
  if (!manualCompaction && authoritativeDiff && conversationState && !sessionStateRepaired && authoritativeDiff.mode !== 'fork') {
    storedConversation = {
      canonical: conversationState.canonical || [],
      upstream: conversationState.upstream || [],
      toolsHash: conversationState.toolsHash || null,
      systemPrompt: conversationState.systemPrompt || null
    };
  } else if (!manualCompaction && conversationMode === 'server' && responseStore?.enabled && ctx.sessionKey) {
    storedConversation = await responseStore.getConversation(ctx.sessionKey);
  }
  // v2.66：统一工具集解析。
  //   - `tools` 显式提供 → 替换定义（空数组表示清空）；
  //   - `tools` 省略 → 继承上一轮工具集（重启后从 toolsets 表恢复）；
  //   - 旧工具集定义不可恢复 → 409，不静默降级为“无工具”。
  const previousToolsHash = conversationState?.toolsHash || storedConversation?.toolsHash || null;
  const toolset = await resolveEffectiveToolset({
    rawTools: body.tools,
    toolsProvided: body.tools !== undefined,
    enabled: ctx.config?.tools?.clientFunctionCalling?.enabled !== false,
    previousToolsHash,
    lookupToolset: responseStore?.enabled
      ? (hash) => responseStore.getToolset(hash)
      : null,
    param: 'tools'
  });
  const clientTools = toolset.tools;
  const toolsHash = toolset.toolsHash;
  if (clientTools.length) ctx.log.clientTools = clientTools.map((tool) => tool.name);
  ctx.log.toolsetSource = toolset.source;
  const useClientToolsPdf = clientTools.length > 0 && ctx.config?.context?.pdfSpill?.enabled !== false;
  if (ctx.sessionKey) {
    try {
      ctx.res.setHeader('X-Session-Id', ctx.sessionKey);
    } catch {
      // headers may already be sent
    }
  } else if (conversationSessionKey) {
    try {
      ctx.res.setHeader('X-Session-Id', conversationSessionKey);
    } catch {
      // headers may already be sent
    }
  }
  if (ctx.log.sessionEpoch != null) {
    try {
      ctx.res.setHeader('X-Session-Epoch', String(ctx.log.sessionEpoch));
    } catch {
      // headers may already be sent
    }
  } else if (conversationSessionKey) {
    try {
      ctx.res.setHeader('X-Session-Epoch', '0');
    } catch {
      // headers may already be sent
    }
  }

  let requestConversation = messages.conversation;
  let compactedInfo = null;
  if (authoritativeDiff && conversationState?.systemPrompt?.includes('[对话摘要]')) {
    const match = conversationState.systemPrompt.match(/\[对话摘要\]\n([\s\S]*?)\n\[\/对话摘要\]/);
    compactedInfo = {
      text: match ? match[1] : '',
      version: 1,
      coveredMessageCount: 0,
      compacted: true
    };
    ctx.log.compacted = true;
  }
  const resolvedPdfMaxPages = resolvePdfMaxPages(ctx.config, ctx, effectiveTier);
  const pdfSpillConfig = { ...(ctx.config?.context?.pdfSpill || {}), maxPages: resolvedPdfMaxPages };
  const pdfInputLimit = Number(pdfSpillConfig.inputCharLimit) || 20000;
  const pdfScope = pdfScopeKey({
    kind: 'chat',
    sessionKey: conversationSessionKey || ctx.sessionKey || ctx.conversationKey || null,
    model: resolved.id,
    conversation: messages.conversation
  });
  let compressionPdf = null;
  // 压缩摘要 PDF 属于 conversation_state 的既成事实：即使本轮存在 storedConversation
  // （压缩后 canonical 已被缩短），也必须读回并在后续普通轮次复用，否则摘要 PDF 丢失。
  if (
    !manualCompaction?.contextPdfState &&
    conversationState?.compression &&
    conversationState.contextPdfScope &&
    responseStore?.enabled
  ) {
    compressionPdf = await responseStore.getContextPdf(conversationState.contextPdfScope);
  }
  let scopedPdf = null;
  if (!storedConversation && pdfSpillConfig.enabled !== false && responseStore?.enabled) {
    scopedPdf = await responseStore.getContextPdf(pdfScope);
  }
  const memoryPlan = planContextMemory({
    conversation: messages.conversation,
    systemPrompt,
    promptChars: messages.promptChars,
    pdfSpillConfig,
    storedPdf: scopedPdf,
    compressionPdf,
    manualCompaction,
    allowPrefixReuse: false,
    kind: 'chat'
  });
  const pdfState = memoryPlan.storedPdf;
  const pdfReuse = memoryPlan.pdfReuse;
  const pdfHot = memoryPlan.pdfHot;
  const pdfSpillPlanned = memoryPlan.pdfSpillPlanned;
  if (memoryPlan.reason) ctx.log.memoryPlan = memoryPlan.reason;
  if (!storedConversation && !pdfSpillPlanned && ctx.sessionKey && ctx.chatSummaries) {
    const compactConfig = getCompactConfig(ctx.config);
    let previousSummary = null;
    try {
      previousSummary = await ctx.chatSummaries.get(ctx.sessionKey);
    } catch {
      previousSummary = null;
    }
    // v2.71：覆盖边界失效（conversation 被截断/缩短）时不再注入旧摘要，从头规划。
    const split = planCompactionSplit(messages.conversation, {
      keepRecentMessages: compactConfig.keepRecentMessages,
      summary: previousSummary
    });
    const usableSummary = split.summaryUsable ? previousSummary : null;
    if (usableSummary) {
      // 热区必须是全部未覆盖消息；只发 recent 会丢掉未覆盖的中间历史。
      systemPrompt = buildCompactedSystemPrompt(systemPrompt, usableSummary);
      requestConversation = split.uncovered;
      compactedInfo = usableSummary;
      ctx.log.compacted = true;
      ctx.log.summaryChars = usableSummary.text.length;
      ctx.log.coveredMessageCount = usableSummary.coveredMessageCount;
    }
    if (compactConfig.enabled && split.compactable) {
      // 触发只看未覆盖热区（按消息计），不再用全历史减 coveredPairCount。
      const triggerEval = evaluateCompactionTrigger({
        config: ctx.config,
        messages: split.uncovered,
        model: resolved,
        modelCatalog: ctx.modelCatalog || ctx.duck?.modelCatalog || null,
        client: ctx.duck || null
      });
      if (triggerEval.should) {
        try {
          const historyChars = split.history.reduce((sum, message) => sum + String(message.content || '').length, 0);
          const summary = await summarizeConversation(ctx, {
            history: split.history,
            model: compactConfig.model || resolved.id,
            maxSummaryChars: compactConfig.maxSummaryChars,
            systemPrompt,
            previousSummary: usableSummary,
            trigger: triggerEval.trigger || 'tokens',
            savedChars: historyChars,
            anchorId: split.history[split.history.length - 1]?.id || null,
            coveredMessageCount: split.coveredMessageCount
          });
          await ctx.chatSummaries.set(ctx.sessionKey, summary);
          systemPrompt = buildCompactedSystemPrompt(systemPrompt, summary);
          requestConversation = split.recent;
          compactedInfo = summary;
          ctx.log.compacted = true;
          ctx.log.summaryChars = summary.text.length;
          ctx.log.coveredMessageCount = summary.coveredMessageCount;
        } catch (error) {
          // 图片/PDF/输入预算等完整性错误必须显式上报，不能被回退裁剪吞掉。
          assertCompactionFallbackAllowed(error);
          ctx.logger?.warn?.('session compaction failed; falling back to trim', {
            error: error.message,
            code: error.code || null
          });
          ctx.log.compactError = error.message;
        }
      }
    }
  }
  const rawMessages = manualCompaction
    ? manualMarker.hot
    : authoritativeDiff
      ? authoritativeDiff.canonical
      : Array.isArray(body.messages)
        ? body.messages
        : [];
  let canonicalBefore = rawMessages;
  let tailRaw = rawMessages;
  let canonicalForSave = rawMessages;
  let duckMessages;
  let historyMessages;
  let retryConversation = messages.conversation;
  let prefixReused = false;

  if (storedConversation) {
    const storedCanonical = Array.isArray(storedConversation.canonical) ? storedConversation.canonical : [];
    let prefixMatch = false;
    if (storedCanonical.length > 0 && rawMessages.length >= storedCanonical.length) {
      try {
        prefixMatch =
          JSON.stringify(rawMessages.slice(0, storedCanonical.length)) === JSON.stringify(storedCanonical);
      } catch {
        prefixMatch = false;
      }
    }
    if (prefixMatch) {
      tailRaw = rawMessages.slice(storedCanonical.length);
      canonicalBefore = rawMessages;
    } else if (String(ctx.req?.headers?.['x-conversation-delta'] || body.conversation_delta || '') === 'true') {
      tailRaw = rawMessages;
      canonicalBefore = [...storedCanonical, ...rawMessages];
    } else {
      throw conflict(
        'conversation session conflict: request history does not match the stored session; start a new session, or send only the delta with X-Conversation-Delta: true',
        'conversation_session_conflict'
      );
    }
    if (!tailRaw.length) {
      throw badRequest('no new messages for this session', 'messages', 'no_new_messages');
    }
    const prefixCheck = canReuseUpstreamPrefix({
      previousRecord: {
        upstream: storedConversation.upstream,
        toolsHash: storedConversation.toolsHash || null,
        systemPrompt: storedConversation.systemPrompt || ''
      },
      toolsHash,
      systemPrompt,
      manualCompaction: null,
      stateRepaired: false,
      clientTools
    });
    const reusablePrefix = prefixCheck.reuse;
    if (!reusablePrefix) ctx.log.prefixReuseReason = prefixCheck.reason;
    if (reusablePrefix) {
      const tail = normalizeChatMessages(tailRaw, { allowEmptyUser: true });
      // v2.58/v2.59：prefix-reuse 的 tail 也必须保留 replay 图片（normalizeChatMessages 会丢 message.images）。
      const tailConversation = tail.conversation.map((message, index) => {
        const raw = tailRaw[index];
        if (!raw) return message;
        const rawImages = Array.isArray(raw.images) && raw.images.length
          ? raw.images
          : Array.isArray(raw.content)
            ? raw.content.filter((part) => part && (part.type === 'image_url' || part.type === 'input_image'))
            : [];
        return rawImages.length ? { ...message, images: rawImages } : message;
      });
      if (tail.systemParts.length === 0) {
        duckMessages = [...storedConversation.upstream, ...tailConversation];
        canonicalForSave = canonicalBefore;
        try {
          retryConversation = normalizeChatMessages(canonicalBefore, { allowEmptyUser: true }).conversation;
        } catch {
          retryConversation = tailConversation;
        }
        historyMessages = messages.conversation;
        prefixReused = true;
        ctx.log.conversationChain = 'prefix-reuse';
      }
    }
  }

  if (!prefixReused) {
    const rebuild = storedConversation ? normalizeChatMessages(canonicalBefore) : messages;
    const guarded = pdfReuse
      ? { messages: pdfHot, trimmed: false }
      : pdfSpillPlanned
        ? { messages: rebuild.conversation, trimmed: false }
        : guardConversation(rebuild.conversation, systemPrompt, ctx.config?.context || {});
    historyMessages = guarded.messages;
    ctx.historyMessages = historyMessages;
    if (guarded.trimmed) ctx.log.contextTrimmed = true;
    let upstreamMessages = guarded.messages;
    duckMessages = buildDuckMessages({
      systemPrompt,
      conversation: upstreamMessages,
      promptMode: ctx.config?.prompts?.mode
    });
    canonicalForSave = storedConversation ? canonicalBefore : rebuild.conversation;
    retryConversation = guarded.messages;
    ctx.log.conversationChain = storedConversation ? 'rebuild' : 'stateless';
  }
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages,
    conversation: messages.conversation,
    historyMessages,
    clientTools,
    toolsHash,
    pdfSpillConfig,
    inputCharLimit: pdfInputLimit,
    scopeKey: pdfScope,
    responseStore,
    storedPdf: pdfState,
    reuseStoredPdf: pdfReuse,
    useClientToolsPdf,
    storedToolsPdf: toolset.storedPdf,
    preserveExistingDelivery: prefixReused,
    conversationChain: ctx.log.conversationChain,
    compression: manualCompaction?.compression || null,
    logger: ctx.logger
  });
  duckMessages = assembled.duckMessages;
  const historyForDisplay = assembled.displayMessages;
  ctx.historyMessages = historyForDisplay;
  ctx.historyInjection = assembled.injection;
  Object.assign(ctx.log, assembled.logPatch);
  ctx.chatSession = {
    enabled: Boolean(responseStore?.enabled && conversationSessionKey),
    store: responseStore,
    sessionKey: conversationSessionKey || null,
    mode: conversationMode,
    systemPrompt,
    toolsHash,
    canonicalBefore,
    upstreamBeforeResponse: duckMessages,
    compression: manualCompaction?.compression || conversationState?.compression || null,
    contextPdfScope: manualCompaction?.scopeKey || conversationState?.contextPdfScope || null,
    compactedAt: manualCompaction ? Date.now() : conversationState?.compactedAt || null,
    images: conversationState?.images || []
  };

  const stream = body.stream === true;
  ctx.log.stream = stream;
  setResolutionHeaders(ctx, resolved, reasoning);

  const params = {
    resolved,
    reasoning,
    flags,
    duckMessages,
    systemPrompt,
    conversation: canonicalForSave,
    guardedMessages: retryConversation,
    historyMessages: historyForDisplay,
    clientTools,
    promptChars: messages.promptChars,
    contextTrimmed: Boolean(ctx.log.contextTrimmed),
    compactedInfo,
    streamOptions: body.stream_options && typeof body.stream_options === 'object' ? body.stream_options : null
  };
  // v2.66：context-limit 重试必须走同一装配流水线，否则第二次上游请求会丢 tools/context PDF。
  params.rebuildRetry = createContextRetryBuilder({
    ctx,
    params,
    baseInput: {
      kind: 'chat',
      clientTools,
      toolsHash,
      pdfSpillConfig,
      inputCharLimit: pdfInputLimit,
      scopeKey: pdfScope,
      responseStore,
      useClientToolsPdf,
      storedToolsPdf: toolset.storedPdf,
      conversationChain: 'context-retry',
      compression: manualCompaction?.compression || null,
      logger: ctx.logger
    },
    buildMessages: buildDuckMessages,
    systemPrompt,
    promptMode: ctx.config?.prompts?.mode,
    conversation: canonicalForSave
  });

  if (stream) {
    await streamChatCompletion(ctx, params);
  } else {
    await completeChatCompletion(ctx, params);
  }

  // v2.47：保存服务端会话（canonical + 精确 upstream 前缀），供下一轮增量/前缀复用
  const session = ctx.chatSession;
  if (session?.enabled && session.store && ctx.chatFinal && !ephemeralRequest) {
    const finalImages = mergeStoredImages(ctx.chatFinal.images);
    const assistantCanonical =
      Array.isArray(ctx.chatFinal.toolCalls) && ctx.chatFinal.toolCalls.length
        ? { role: 'assistant', content: null, tool_calls: ctx.chatFinal.toolCalls, ...(finalImages.length ? { images: finalImages } : {}) }
        : {
            role: 'assistant',
            content: String(ctx.chatFinal.content || ''),
            ...(finalImages.length ? { images: finalImages } : {})
          };
    // 图片生成没有对应的 assistant 图片消息；把真实图片挂在 assistant 快照上，
    // 下一轮 prefix-reuse 时 buildUpstreamMessages 会把它转交给紧随其后的 user，
    // 避免 assistant 空消息后直接接 user 导致图片被丢弃。
    const assistantUpstream =
      Array.isArray(ctx.chatFinal.toolCalls) && ctx.chatFinal.toolCalls.length
        ? {
            role: 'assistant',
            content: formatToolCallsForHistory(ctx.chatFinal.toolCalls),
            ...(finalImages.length ? { images: finalImages } : {})
          }
        : {
            role: 'assistant',
            content: String(ctx.chatFinal.content || ''),
            ...(finalImages.length ? { images: finalImages } : {})
          };
    try {
      const canonicalFinal = [...session.canonicalBefore, assistantCanonical];
      const statePayload = buildConversationStateWrite({
        sessionKey: session.sessionKey,
        model: resolved.id,
        mode: session.mode,
        systemPrompt: session.systemPrompt,
        canonical: canonicalFinal,
        upstream: [...session.upstreamBeforeResponse, assistantUpstream],
        toolsHash: session.toolsHash,
        compression: session.compression || null,
        contextPdfScope: session.contextPdfScope || null,
        compactedAt: session.compactedAt || null,
        images: mergeStoredImages(session.images, finalImages),
        epoch: nextEpoch({
          state: conversationState,
          sessionEpoch: ctx.log.sessionEpoch,
          toolsHash: session.toolsHash,
          systemPrompt: session.systemPrompt,
          contextPdfSaved: ctx.log.contextPdfSaved
        })
      });
      await saveConversationState({ store: session.store, payload: statePayload });
      ctx.log.conversationState = 'saved';
    } catch (error) {
      ctx.logger?.warn?.('failed to save conversation state', { error: error.message });
    }
  }
}

/**
 * 单次上游调用：收集文本/思考/来源/图片/用量（供 function calling 多轮复用）。
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} params
 * @param {{ conversation?: any[], systemPrompt?: string }} [options]
 */
async function callChatUpstreamOnce(
  ctx,
  params,
  { conversation, systemPrompt, enableNonStreamKeepalive = false, onUpstreamAccepted = null } = {}
) {
  const collected = {
    content: '',
    reasoning: '',
    sources: [],
    images: [],
    usage: null,
    finishReason: null,
    error: null
  };
  const handlers = {
    onTextDelta(value) {
      if (typeof value === 'string') collected.content += value;
    },
    onReasoningDelta(value) {
      if (typeof value === 'string') collected.reasoning += value;
    },
    onSearchResults(results) {
      collected.sources = mergeSources(collected.sources, results);
    },
    onImage(image) {
      const normalized = normalizeImage(image);
      if (normalized) collected.images.push(normalized);
    },
    onUsage(usage) {
      collected.usage = usage;
    },
    onToolCall() {},
    onToolResult() {},
    onError(error) {
      collected.error = error;
    }
  };
  const model = params.resolved.id;
  const upstreamConversation = conversation || params.guardedMessages || params.conversation;
  const prompt = typeof systemPrompt === 'string' ? systemPrompt : params.systemPrompt;
  const initialMessages = conversation
    ? buildDuckMessages({
        systemPrompt: prompt,
        conversation: upstreamConversation,
        promptMode: ctx.config?.prompts?.mode
      })
    : params.duckMessages ||
      buildDuckMessages({
        systemPrompt: prompt,
        conversation: upstreamConversation,
        promptMode: ctx.config?.prompts?.mode
      });
  const { result, duckMessages: finalDuckMessages } = await executeUpstreamChatTurn(ctx, {
    model,
    duckMessages: initialMessages,
    conversation: upstreamConversation,
    systemPrompt: prompt,
    reasoningEffort: params.reasoning.effort,
    webSearch: params.flags.webSearch,
    imageGeneration: params.flags.imageGeneration,
    approxLocation: ctx.config?.tools?.location === true,
    handlers,
    enableNonStreamKeepalive,
    onUpstreamAccepted,
    buildRetryDuckMessages: params.rebuildRetry
      ? (guardedMessages) => params.rebuildRetry(guardedMessages)
      : (guardedMessages) =>
          buildDuckMessages({
            systemPrompt: prompt,
            conversation: guardedMessages,
            promptMode: ctx.config?.prompts?.mode
          })
  });
  if (finalDuckMessages && !conversation) params.duckMessages = finalDuckMessages;
  return { collected, result };
}

/**
 * 解析一次 chat 请求的最终结果。
 * @returns {Promise<{content:string, reasoningText:string, sources:any[], images:any[], usage:any,
 *   finishReason:string|null, collected:any, result:any}>}
 */
async function resolveChatCompletion(ctx, params, options = {}) {
  const outcome = await callChatUpstreamOnce(ctx, params, {
    systemPrompt: params.systemPrompt,
    enableNonStreamKeepalive: options.enableNonStreamKeepalive === true,
    onUpstreamAccepted: options.onUpstreamAccepted || null
  });
  const { collected, result } = outcome;
  if (collected.error && !collected.content && !result) throw collected.error;

  const rawContent =
    typeof result?.content === 'string' && result.content ? result.content : collected.content;
  const clientTools = Array.isArray(params.clientTools) ? params.clientTools : [];
  const toolCalls = clientTools.length ? parseToolCalls(rawContent, clientTools) : [];
  let content = stripToolCallText(cleanCitationText(rawContent), toolCalls.length > 0);
  if (toolCalls.length && /^```|^\{|^<tool_call>/i.test(String(rawContent || '').trim())) content = '';
  const reasoningText = cleanCitationText(
    typeof result?.reasoning === 'string' && result.reasoning ? result.reasoning : collected.reasoning
  );
  const sources = mergeSources(collected.sources, result?.sources);
  const images = mergeImages(collected.images, result?.images);
  const finishReason = toolCalls.length ? 'tool_calls' : result?.finishReason || collected.finishReason;
  const usage = buildEstimatedUsage({
    promptChars: params.promptChars,
    completionChars: content.length,
    reasoningChars: reasoningText.length,
    promptTokens: countMessagesTokens(params.duckMessages || []),
    completionTokens: countTextTokens(content) + countTextTokens(reasoningText),
    upstreamUsage: collected.usage
  });
  return {
    content,
    reasoningText,
    sources,
    images,
    usage,
    finishReason,
    toolCalls: toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments }
    })),
    collected,
    result
  };
}

async function completeChatCompletion(ctx, params) {
  const resolved = await resolveChatCompletion(ctx, params, { enableNonStreamKeepalive: true });
  const { content, reasoningText, sources, images, finishReason, toolCalls } = resolved;
  const model = params.resolved.id;

  // v2.31：写入会话历史（附 function calls）
  recordHistoryOnLog(ctx, {
    messages: params.historyMessages || params.guardedMessages || params.conversation,
    assistantText: content || '',
    reasoning: reasoningText,
    images,
    sources,
    toolCalls: [
      ...normalizeToolCalls({
        toolCalls: [...(resolved.collected.toolCalls || []), ...((resolved.result && resolved.result.toolCalls) || [])],
        approvals: (resolved.result && resolved.result.approvals) || [],
        images
      }),
      ...toolCalls.map((call) => ({ name: call.function?.name || call.name, args: call.function?.arguments, result: '等待客户端执行' }))
    ],
    model
  });
  recordUsageOnLog(ctx, resolved.usage);

  const payload = buildChatCompletion({
    id: genId('chatcmpl-'),
    created: nowSec(),
    model,
    content,
    reasoning: reasoningText,
    sources,
    images,
    finishReason,
    usage: resolved.usage,
    toolCalls
  });
  ctx.chatFinal = { content, toolCalls, images };
  if (ctx.log.contextTrimmed) payload.context_trimmed = true;
  if (params.compactedInfo) {
    payload.compacted = true;
    payload.summary_chars = params.compactedInfo.text.length;
    payload.covered_message_count = params.compactedInfo.coveredMessageCount;
    payload.summary = params.compactedInfo;
  }
  ctx.json(200, payload);
}

/**
 * Deferred "first upstream event" gate used by the streaming handlers.
 * The SSE response headers are only written after the upstream produced its
 * first event, so a pre-stream failure (e.g. 429 rate limit) can still be
 * reported as a normal HTTP JSON error.
 */
export function createFirstEventGate() {
  let fired = false;
  let resolveFn = () => {};
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });
  return {
    get fired() {
      return fired;
    },
    notify() {
      if (fired) return;
      fired = true;
      resolveFn();
    },
    promise
  };
}

function sendStreamError(ctx, writer, error) {
  const normalized = toOpenAIError(error);
  ctx.log.error = normalized.message;
  ctx.log.status = normalized.status;
  if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
  try {
    writer.data(errorPayload(normalized));
    writer.data('[DONE]');
  } catch {
    // client already disconnected
  }
  writer.end();
}

/**
 * v2.44：带客户端工具的流式响应——先完整解析（需要工具 JSON），再按 OpenAI chunk 回放。
 */
async function streamChatCompletionWithTools(ctx, params) {
  let writer = null;
  let resolved;
  const preKA = ctx.beginPreHeaderSSEKeepalive?.({}, { streamMode: 'chat' });
  try {
    resolved = await resolveChatCompletion(ctx, params, {
      onUpstreamAccepted: () => {
        preKA?.stop?.();
        if (!writer) writer = ctx.openSSE({}, { streamMode: 'chat' });
      }
    });
  } catch (error) {
    const committed = preKA?.stop?.() || Boolean(writer) || Boolean(ctx.streamWriter && !ctx.streamWriter.closed);
    if (!committed) throw error;
    sendStreamError(ctx, writer || ctx.openSSE({}, { streamMode: 'chat' }), error);
    return;
  }
  const { content, reasoningText, sources, images, finishReason, toolCalls } = resolved;
  const base = {
    id: genId('chatcmpl-'),
    object: 'chat.completion.chunk',
    created: nowSec(),
    model: params.resolved.id,
    system_fingerprint: null
  };
  ctx.chatFinal = { content, toolCalls, images };
  preKA?.stop?.();
  if (!writer) writer = ctx.openSSE({}, { streamMode: 'chat' });
  const emit = (delta, finish = null) => {
    if (!writer.closed) writer.data({ ...base, choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }] });
  };
  emit({ role: 'assistant', content: '' });
  if (reasoningText) {
    for (let index = 0; index < reasoningText.length; index += 200) {
      emit({ reasoning_content: reasoningText.slice(index, index + 200) });
    }
  }
  if (toolCalls.length) {
    toolCalls.forEach((call, index) =>
      emit({
        tool_calls: [{
          index,
          id: call.id,
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments }
        }]
      })
    );
    emit({}, 'tool_calls');
  } else {
    const text = content || '';
    for (let index = 0; index < text.length; index += 120) {
      emit({ content: text.slice(index, index + 120) });
    }
    if (sources.length) emit({ annotations: buildAnnotations(sources), sources });
    if (images.length) emit({ images: images.map(toChatImage) });
    emit({}, finishReason);
  }
  ctx.chatFinal = { content, toolCalls, images };
  if (params.streamOptions?.include_usage === true) {
    writer.data({ ...base, choices: [], usage: resolved.usage });
  }
  writer.data('[DONE]');
  writer.end();
}

async function streamChatCompletion(ctx, params) {
  const id = genId('chatcmpl-');
  const created = nowSec();
  const model = params.resolved.id;
  const base = { id, object: 'chat.completion.chunk', created, model, system_fingerprint: null };

  if (Array.isArray(params.clientTools) && params.clientTools.length > 0) {
    return streamChatCompletionWithTools(ctx, params);
  }

  let writer = null;
  const pendingChoices = [];
  const deliver = (choice) => {
    if (writer) {
      if (!writer.closed) writer.data({ ...base, choices: [choice] });
    } else {
      pendingChoices.push(choice);
    }
  };
  const emitDelta = (delta, finishReason = null) =>
    deliver({ index: 0, delta, logprobs: null, finish_reason: finishReason });
  const flushPendingChoices = () => {
    if (!writer) return;
    for (const choice of pendingChoices.splice(0)) {
      if (!writer.closed) writer.data({ ...base, choices: [choice] });
    }
  };

  const collected = { content: '', reasoning: '', sources: [], images: [], usage: null, error: null };
  // v2.24：流式请求的 token 统计（在结束处生成，写入 ctx.log 供概览聚合）
  let streamUsage = null;
  const textFilter = createCitationFilter();
  const reasoningFilter = createCitationFilter();
  let annotationsSent = 0;
  const imagesSent = new Set();
  const gate = createFirstEventGate();

  const sendNewAnnotations = () => {
    if (collected.sources.length <= annotationsSent) return;
    const fresh = collected.sources.slice(annotationsSent);
    annotationsSent = collected.sources.length;
    emitDelta({ annotations: buildAnnotations(fresh), sources: fresh });
  };
  const sendNewImages = () => {
    const fresh = [];
    for (const image of collected.images) {
      if (imagesSent.has(image.b64)) continue;
      imagesSent.add(image.b64);
      fresh.push(toChatImage(image));
    }
    if (fresh.length) emitDelta({ images: fresh });
  };

  const handlers = {
    onTextDelta(text) {
      const cleaned = textFilter.process(text);
      if (!cleaned) return;
      collected.content += cleaned;
      emitDelta({ content: cleaned });
    },
    onReasoningDelta(text) {
      const cleaned = reasoningFilter.process(text);
      if (!cleaned) return;
      collected.reasoning += cleaned;
      emitDelta({ reasoning_content: cleaned });
    },
    onSearchResults(results) {
      collected.sources = mergeSources(collected.sources, results);
      sendNewAnnotations();
    },
    onImage(image) {
      const normalized = normalizeImage(image);
      if (!normalized) return;
      collected.images.push(normalized);
      sendNewImages();
    },
    onUsage(usage) {
      collected.usage = usage;
    },
    onToolCall() {},
    onToolResult() {},
    onError(error) {
      collected.error = error;
    }
  };

  // Any non-error upstream callback (or 200 acceptance) means the stream is alive → safe to send SSE.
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

  const preKA = ctx.beginPreHeaderSSEKeepalive?.({}, { streamMode: 'chat' });
  let chatPromise;
  try {
    const taskFor = (messagesForCall) => (runtime) =>
      (runtime?.client || ctx.duck).chat(
        {
          model,
          messages: messagesForCall,
          reasoningEffort: params.reasoning.effort,
          webSearch: params.flags.webSearch,
          imageGeneration: params.flags.imageGeneration,
          approxLocation: ctx.config?.tools?.location === true,
          signal: ctx.signal
        },
        wrappedHandlers
      );
    chatPromise = Promise.resolve(
      ctx.callUpstream(taskFor(params.duckMessages), {
        model,
        onContextLimitRetry: () => {
          if (typeof params.rebuildRetry === 'function') {
            ctx.log.contextTrimmed = true;
            return params.rebuildRetry().then((messages) => taskFor(messages));
          }
          const guarded = guardConversation(params.conversation, params.systemPrompt, {
            ...(ctx.config?.context || {}),
            aggressive: true
          });
          params.duckMessages = buildDuckMessages({
            systemPrompt: params.systemPrompt,
            conversation: guarded.messages,
            promptMode: ctx.config?.prompts?.mode
          });
          ctx.log.contextTrimmed = true;
          return taskFor(params.duckMessages);
        }
      })
    );
  } catch (error) {
    preKA?.stop?.();
    // Nothing has been written yet → JSON error response.
    throw error;
  }

  let outcome;
  try {
    outcome = await Promise.race([
      chatPromise.then((value) => ({ kind: 'done', value })),
      gate.promise.then(() => ({ kind: 'event' }))
    ]);
  } catch (error) {
    const preCommitted = preKA?.stop?.();
    if (!gate.fired && !preCommitted) throw error; // upstream failed before headers committed → HTTP JSON error
    writer = ctx.openSSE({}, { streamMode: 'chat' });
    if (gate.fired) {
      emitDelta({ role: 'assistant', content: '' });
      flushPendingChoices();
    }
    sendStreamError(ctx, writer, error);
    return;
  }

  preKA?.stop?.();
  writer = ctx.openSSE({}, { streamMode: 'chat' });
  emitDelta({ role: 'assistant', content: '' });
  flushPendingChoices();

  let result;
  if (outcome.kind === 'event') {
    try {
      result = await chatPromise;
    } catch (error) {
      sendStreamError(ctx, writer, error);
      return;
    }
  } else {
    result = outcome.value;
  }

  try {
    const textTail = textFilter.process('', { flush: true });
    if (textTail) {
      collected.content += textTail;
      emitDelta({ content: textTail });
    }
    const reasoningTail = reasoningFilter.process('', { flush: true });
    if (reasoningTail) {
      collected.reasoning += reasoningTail;
      emitDelta({ reasoning_content: reasoningTail });
    }

    if (!collected.content && typeof result?.content === 'string' && result.content) {
      const cleaned = cleanCitationText(result.content);
      if (cleaned) {
        collected.content = cleaned;
        emitDelta({ content: cleaned });
      }
    }
    if (!collected.reasoning && typeof result?.reasoning === 'string' && result.reasoning) {
      const cleaned = cleanCitationText(result.reasoning);
      if (cleaned) {
        collected.reasoning = cleaned;
        emitDelta({ reasoning_content: cleaned });
      }
    }

    collected.sources = mergeSources(collected.sources, result?.sources);
    collected.images = mergeImages(collected.images, result?.images);
    sendNewAnnotations();
    sendNewImages();

    const finishReason = normalizeFinishReason(result?.finishReason || collected.finishReason);
  // v2.31：写入会话历史（流式）
  recordHistoryOnLog(ctx, {
    messages: params.guardedMessages || params.conversation,
    assistantText: collected.content || params.content || '',
    reasoning: collected.reasoning || '',
    images: collected.images || [],
    sources: collected.sources || [],
    toolCalls: normalizeToolCalls({
      toolCalls: collected.toolCalls || [],
      approvals: collected.approvals || [],
      images: collected.images || []
    }),
    model: params.resolved.id
  });
    emitDelta({}, finishReason);
    ctx.chatFinal = { content: collected.content, toolCalls: [], images: collected.images || [] };

    // v2.24：流式请求也要统计 token（无论是否 include_usage）
    streamUsage = buildEstimatedUsage({
      promptChars: params.promptChars,
      completionChars: collected.content.length,
      reasoningChars: collected.reasoning.length,
      promptTokens: countMessagesTokens(params.duckMessages || []),
      completionTokens: countTextTokens(collected.content) + countTextTokens(collected.reasoning),
      upstreamUsage: collected.usage
    });
    recordUsageOnLog(ctx, streamUsage);

    if (params.streamOptions?.include_usage === true) {
      writer.data({
        ...base,
        choices: [],
        usage: streamUsage
      });
    }

    writer.data('[DONE]');
    writer.end();
  } catch (error) {
    const normalized = toOpenAIError(error);
    ctx.log.error = normalized.message;
    ctx.log.status = normalized.status;
    if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
    try {
      writer.data(errorPayload(normalized));
      writer.data('[DONE]');
    } catch {
      // client already disconnected
    }
    writer.end();
  }
}
