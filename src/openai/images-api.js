/**
 * OpenAI Images 共享流水线（v2.70）：generations 与 edits 共用。
 *
 * 对外严格执行 OpenAI Images API 形状；上游是 duck.ai 的 Chat + GenerateImage 工具。
 *
 * 关键事实（不要假装）：duck.ai 没有像素级 `size` / `quality` 旋钮，也没有「按图片的会话句柄」。
 *   - `size` / `quality` → 翻译成提示词指令（构图比例、渲染精度）；
 *   - 「复用会话」→ 复用画廊记录保存的**消息前缀**（`image_sessions` 表），不是上游会话 id；
 *   - 命中缓存但无历史链（例如画廊手工生成的第一张）→ 用「原始提示词 + assistant generated-image」补前缀；
 *   - 未命中缓存 → 新会话，参考图按 user 上传图（PNG ≤512）发送。
 */
import {
  resolveModel,
  modelSupportsTool,
  getCatalog,
  isModelAvailable,
  ensureCatalogLoaded
} from './models.js';
import { badRequest, genId, nowSec, notFound, OpenAIError } from './errors.js';
import { detectImageFormat, imageDataUri, imageMimeType, normalizeFormat } from '../duck/image-format.js';
import { imagePixelSize, toUpstreamPngDataUrl } from '../duck/image-convert.js';
import { composeImagePrompt, sizeToAspectRatio, OPENAI_IMAGE_SIZES } from './image-prompt.js';
import { sha256ImageB64 } from './image-cache.js';

export const OPENAI_RESPONSE_FORMATS = Object.freeze(['b64_json', 'url']);
export const OPENAI_OUTPUT_FORMATS = Object.freeze(['png', 'jpeg', 'webp']);
export const OPENAI_BACKGROUNDS = Object.freeze(['auto', 'transparent', 'opaque']);
export const OPENAI_MODERATION_LEVELS = Object.freeze(['auto', 'low']);
export const OPENAI_QUALITIES = Object.freeze(['auto', 'low', 'medium', 'high', 'standard', 'hd']);
export const MAX_PROMPT_CHARS = 32000;
export const MAX_N = 4;
export const MAX_REFERENCE_IMAGES = 4;

const SSE_PARTIAL_EVENT = { generation: 'image_generation.partial_image', edit: 'image_edit.partial_image' };
const SSE_COMPLETED_EVENT = { generation: 'image_generation.completed', edit: 'image_edit.completed' };

/**
 * 当前配置下「真正可用」的生图模型 id 列表。
 * 与 `resolveModel` 使用同一静态目录：未开启 `duck.allowPaidModels` 时付费模型不可用，
 * 不支持 `image_generation` 的模型也不可用，二者都不应出现在错误提示的可选项中。
 * @param {Record<string, any>} config
 * @returns {string[]}
 */
export function listImageGenerationModelIds(config, ctx = null) {
  return getCatalog(ctx)
    .filter((entry) => modelSupportsTool(entry, 'image_generation') && isModelAvailable(config, entry, ctx))
    .map((entry) => entry.id);
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

function readString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseBooleanFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

/**
 * 解析 OpenAI Images 公共参数（generations / edits 共用）。
 * @param {Record<string, any>} body
 */
export function parseImagesParams(body) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const prompt = readString(source.prompt);
  if (!prompt) {
    throw badRequest('"prompt" is required and must be a non-empty string', 'prompt', 'prompt_required');
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw badRequest(`"prompt" is too long (max ${MAX_PROMPT_CHARS} characters)`, 'prompt', 'prompt_too_long');
  }

  let n = 1;
  if (source.n !== undefined && source.n !== null && source.n !== '') {
    n = Number(source.n);
    if (!Number.isInteger(n) || n < 1 || n > MAX_N) {
      throw badRequest(`"n" must be an integer between 1 and ${MAX_N}`, 'n', 'invalid_n');
    }
  }

  const rawSize =
    source.size === undefined || source.size === null || source.size === '' ? 'auto' : String(source.size).trim();
  if (!OPENAI_IMAGE_SIZES.includes(rawSize)) {
    throw badRequest(`"size" must be one of ${OPENAI_IMAGE_SIZES.join(', ')}`, 'size', 'invalid_size');
  }

  const quality =
    source.quality === undefined || source.quality === null || source.quality === ''
      ? 'auto'
      : String(source.quality).trim().toLowerCase();
  if (!OPENAI_QUALITIES.includes(quality)) {
    throw badRequest(`"quality" must be one of ${OPENAI_QUALITIES.join(', ')}`, 'quality', 'invalid_quality');
  }

  const responseFormat =
    source.response_format === undefined || source.response_format === null || source.response_format === ''
      ? 'b64_json'
      : String(source.response_format).trim();
  if (!OPENAI_RESPONSE_FORMATS.includes(responseFormat)) {
    throw badRequest(
      `"response_format" must be one of ${OPENAI_RESPONSE_FORMATS.join(', ')}`,
      'response_format',
      'invalid_response_format'
    );
  }

  const outputFormat =
    source.output_format === undefined || source.output_format === null || source.output_format === ''
      ? null
      : String(source.output_format).trim().toLowerCase();
  if (outputFormat && !OPENAI_OUTPUT_FORMATS.includes(outputFormat)) {
    throw badRequest(
      `"output_format" must be one of ${OPENAI_OUTPUT_FORMATS.join(', ')}`,
      'output_format',
      'invalid_output_format'
    );
  }

  let outputCompression = null;
  if (source.output_compression !== undefined && source.output_compression !== null && source.output_compression !== '') {
    outputCompression = Number(source.output_compression);
    if (!Number.isInteger(outputCompression) || outputCompression < 0 || outputCompression > 100) {
      throw badRequest(
        '"output_compression" must be an integer between 0 and 100',
        'output_compression',
        'invalid_output_compression'
      );
    }
  }

  const background =
    source.background === undefined || source.background === null || source.background === ''
      ? 'auto'
      : String(source.background).trim().toLowerCase();
  if (!OPENAI_BACKGROUNDS.includes(background)) {
    throw badRequest(`"background" must be one of ${OPENAI_BACKGROUNDS.join(', ')}`, 'background', 'invalid_background');
  }
  if (background === 'transparent') {
    throw new OpenAIError(
      'background="transparent" is not supported: the upstream model always renders an opaque image',
      { status: 400, type: 'invalid_request_error', code: 'unsupported_parameter', param: 'background' }
    );
  }

  const moderation =
    source.moderation === undefined || source.moderation === null || source.moderation === ''
      ? 'auto'
      : String(source.moderation).trim().toLowerCase();
  if (!OPENAI_MODERATION_LEVELS.includes(moderation)) {
    throw badRequest(
      `"moderation" must be one of ${OPENAI_MODERATION_LEVELS.join(', ')}`,
      'moderation',
      'invalid_moderation'
    );
  }

  return {
    prompt,
    n,
    size: rawSize,
    quality,
    responseFormat,
    outputFormat,
    outputCompression,
    background,
    moderation,
    stream: parseBooleanFlag(source.stream, false),
    user: readString(source.user) || null,
    aspectRatio: sizeToAspectRatio(rawSize)
  };
}

/* ------------------------------------------------------------------ */
/* 参考图解析                                                          */
/* ------------------------------------------------------------------ */

function extractBase64(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  if (typeof candidate.b64 === 'string' && candidate.b64) return candidate.b64.trim();
  const value =
    typeof candidate.dataUrl === 'string'
      ? candidate.dataUrl
      : typeof candidate.url === 'string'
        ? candidate.url
        : typeof candidate.image === 'string'
          ? candidate.image
          : '';
  const trimmed = String(value || '').trim();
  const match = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
  if (match) return match[1];
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length > 64) return trimmed.replace(/\s+/g, '');
  return '';
}

function newReferenceImage(b64) {
  const format = detectImageFormat(b64, 'png');
  return { b64, format, mimeType: imageMimeType(format), dataUrl: imageDataUri(b64, format) };
}

/** JSON 请求里的 `mask`（data URL / base64）。上游不做像素级蒙版，只用来标注降级。 */
function collectMask(body) {
  const raw = body && typeof body === 'object' ? body.mask : null;
  if (!raw) return null;
  const candidate = typeof raw === 'string' ? { dataUrl: raw } : raw;
  const b64 = extractBase64(candidate);
  return b64 ? newReferenceImage(b64) : null;
}

/**
 * 收集参考图（JSON 与 multipart 统一成 `[{ b64, format, mimeType, dataUrl }]`）。
 * 支持 `image` / `image[]`（重复字段）/ `images` / `image_url` / `input_image`。
 */
export function collectReferenceImages(source = {}, { strict = false } = {}) {
  const raw = [];
  const push = (value) => {
    if (value === undefined || value === null || value === '') return;
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    raw.push(value);
  };
  push(source.image);
  push(source.images);
  push(source.image_url);
  push(source.input_image);

  const out = [];
  for (const item of raw) {
    let candidate = item;
    if (typeof candidate === 'string') {
      candidate = /^data:image\//i.test(candidate.trim()) ? { dataUrl: candidate } : { b64: candidate };
    }
    if (candidate && typeof candidate === 'object') {
      if (candidate.image_url && typeof candidate.image_url === 'object') {
        candidate = { dataUrl: candidate.image_url.url };
      } else if (typeof candidate.image_url === 'string') {
        candidate = { dataUrl: candidate.image_url };
      }
    }
    const b64 = extractBase64(candidate);
    if (!b64) {
      if (strict) {
        throw badRequest(
          'reference image must be a data URL (data:image/...;base64,...) or raw base64',
          'image',
          'invalid_image'
        );
      }
      continue;
    }
    out.push(newReferenceImage(b64));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 输出归一化                                                          */
/* ------------------------------------------------------------------ */

function normalizeUpstreamImages(result) {
  const list = Array.isArray(result?.images) ? result.images : [];
  const images = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const b64 =
      typeof raw.b64 === 'string'
        ? raw.b64
        : typeof raw.b64Image === 'string'
          ? raw.b64Image
          : typeof raw.b64_json === 'string'
            ? raw.b64_json
            : '';
    if (!b64) continue;
    images.push({
      b64,
      format: detectImageFormat(b64, normalizeFormat(raw.format) || 'png'),
      ...(Number.isFinite(raw.width) ? { width: raw.width } : {}),
      ...(Number.isFinite(raw.height) ? { height: raw.height } : {}),
      ...(typeof raw.id === 'string' || typeof raw.id === 'number' ? { upstreamImageId: String(raw.id) } : {}),
      ...(typeof raw.moderationToken === 'string' && raw.moderationToken
        ? { moderationToken: raw.moderationToken }
        : {}),
      ...(typeof raw.modelDisplayName === 'string' && raw.modelDisplayName
        ? { modelDisplayName: raw.modelDisplayName }
        : {})
    });
  }
  return images;
}

/**
 * 按 OpenAI `output_format` 归一化产出。
 * 上游返回 JPEG；`png` 用纯 JS 编解码转换（不缩放）；`webp` 无编码器 → 保持原格式并标注真实格式。
 */
function applyOutputFormat(image, params) {
  const requested = params.outputFormat;
  if (!requested || requested === image.format) {
    return { ...image, outputFormatApplied: image.format };
  }
  if (requested === 'png') {
    const converted = toUpstreamPngDataUrl(
      { b64: image.b64, format: image.format },
      { maxDimension: Math.max(image.width || 0, image.height || 0, 1024) }
    );
    if (converted) {
      return {
        ...image,
        b64: converted.dataUrl.replace(/^data:image\/png;base64,/, ''),
        format: 'png',
        outputFormatApplied: 'png'
      };
    }
  }
  return { ...image, outputFormatApplied: image.format };
}

/* ------------------------------------------------------------------ */
/* 画廊落库 + 缓存索引                                                 */
/* ------------------------------------------------------------------ */

async function persistImage(ctx, image, params, extra = {}) {
  const gallery = ctx.imageGallery;
  if (!gallery) return null;
  const size = imagePixelSize(image.b64);
  const saved = await gallery.save({
    prompt: params.prompt,
    composedPrompt: extra.composedPrompt || params.prompt,
    style: 'auto',
    aspectRatio: extra.aspectRatio || params.aspectRatio || 'auto',
    mood: 'none',
    negativePrompt: '',
    model: extra.model,
    modelDisplayName: image.modelDisplayName || null,
    identityId: ctx.log.identityId ?? null,
    identityLabel: ctx.log.identityLabel ?? null,
    format: image.format,
    width: image.width ?? size?.width ?? null,
    height: image.height ?? size?.height ?? null,
    b64: image.b64,
    upstreamImageId: image.upstreamImageId || null,
    moderationToken: image.moderationToken || null,
    parentId: extra.parentId || null,
    latencyMs: extra.latencyMs
  });
  if (ctx.imageCache && saved) {
    try {
      await ctx.imageCache.indexImage({
        id: saved.id,
        b64: image.b64,
        model: saved.model,
        identityId: ctx.log.identityId ?? null,
        width: saved.width,
        height: saved.height,
        format: saved.format,
        aliasImageId: extra.aliasImageId || null
      });
    } catch {
      // 索引失败不影响响应；下次编辑会退化成「新会话 + 参考图」
    }
  }
  return saved;
}

/**
 * 为「用户上传的参考图」建一条 hash 记录，并把它 alias 到本轮产出图。
 * 这样同一张参考图第二次来编辑时，能直接命中由它生成的编辑会话链。
 */
async function indexReferenceImage(ctx, referenceImages, producedItem, model) {
  if (!ctx.imageCache || !producedItem || !referenceImages?.length) return;
  for (const reference of referenceImages) {
    try {
      const existing = await ctx.imageCache.findByExact(reference.b64, { model });
      if (existing) {
        if (!existing.aliasImageId) {
          await ctx.imageCache.linkReference(reference.b64, { aliasImageId: producedItem.id, model });
        }
        continue;
      }
      // 参考图本身不进入画廊（它是用户上传图，不是本网关的产出）；只建一条哈希记录 + 别名。
      await ctx.imageCache.indexImage({
        id: `ref_${sha256ImageB64(reference.b64).slice(0, 16)}`,
        b64: reference.b64,
        model,
        identityId: ctx.log.identityId ?? null,
        format: reference.format,
        aliasImageId: producedItem.id
      });
    } catch {
      // 忽略：退化为下次「新会话 + 参考图」
    }
  }
}

/** 画廊记录 → duck.ai assistant `generated-image` 片段（三件套由 buildUpstreamMessages 补齐）。 */
function galleryImageMessage(record) {
  return {
    role: 'assistant',
    content: '',
    images: [
      {
        kind: 'generated',
        b64: record.b64,
        format: record.format,
        ...(record.upstreamImageId ? { id: record.upstreamImageId } : {}),
        ...(record.moderationToken ? { moderationToken: record.moderationToken } : {}),
        ...(Number.isFinite(record.width) ? { width: record.width } : {}),
        ...(Number.isFinite(record.height) ? { height: record.height } : {})
      }
    ]
  };
}

/* ------------------------------------------------------------------ */
/* 缓存命中判定                                                        */
/* ------------------------------------------------------------------ */

/**
 * 解析编辑目标：显式 `gallery_image_id` → 精确 sha256 → 近似 dHash。
 * @returns {Promise<null | { record: object, match: string, distance?: number, session: object|null }>}
 */
async function resolveEditTarget(ctx, { referenceImages, galleryImageId, model }) {
  const gallery = ctx.imageGallery || null;
  const cache = ctx.imageCache || null;

  if (galleryImageId) {
    const record = gallery ? await gallery.get(galleryImageId, { includeB64: true }) : null;
    if (!record) throw notFound(`Gallery image "${galleryImageId}" not found`, 'image_not_found');
    const session = cache ? await cache.getSessionByImage(record.id) : null;
    return { record, match: 'gallery_image_id', session };
  }

  if (!cache || !gallery || !referenceImages.length) return null;
  const primary = referenceImages[0];

  const exact = await cache.findByExact(primary.b64, { model });
  if (exact) {
    // 参考图本身也是一条 hash 记录（alias → 它生成的产出图）；先解析别名再取画廊记录。
    const resolved = cache.resolveAlias ? await cache.resolveAlias(exact) : exact;
    const record = await gallery.get(resolved.id, { includeB64: true });
    if (record) {
      return {
        record,
        match: 'exact',
        session: await cache.getSessionByImage(record.id)
      };
    }
  }

  const similar = await cache.findBySimilar(primary.b64, { model });
  if (similar?.entry) {
    const resolved = cache.resolveAlias ? await cache.resolveAlias(similar.entry) : similar.entry;
    // 注意：`gallery.get` 对参考图自身记录（`ref_*`）返回 null，因此这里已天然排除
    // 「无有效别名的参考图」被当成命中；只有真正解析到画廊作品才算 perceptual。
    const record = await gallery.get(resolved.id, { includeB64: true });
    if (record) {
      return {
        record,
        match: 'perceptual',
        distance: similar.distance,
        session: await cache.getSessionByImage(record.id)
      };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 提示词组装                                                          */
/* ------------------------------------------------------------------ */

function buildComposedPrompt(params, { isEdit, maskNote }) {
  const extraDirectives = [];
  if (maskNote) extraDirectives.push(maskNote);
  // 画幅不作为 extraDirective 追加：composeImagePrompt 已统一输出 Framing 指令（生成与编辑均适用），
  // 再推一条会出现两个 Framing 行。`isEdit` 仍要传，它决定指令句首是 Generate 还是 Modify。
  return composeImagePrompt({
    prompt: params.prompt,
    aspectRatio: params.aspectRatio,
    isEdit,
    quality: params.quality,
    extraDirectives
  });
}

/**
 * 组装上游 messages：命中链 → 复用链 + 当前指令；未命中 → 单条 user（含参考图）。
 */
function buildUpstreamMessages({ composedPrompt, target, referenceImages }) {
  const messages = [];
  if (target?.session?.messages?.length) {
    messages.push(...target.session.messages);
  } else if (target?.record) {
    const rootPrompt = target.record.composedPrompt || target.record.prompt;
    if (rootPrompt) messages.push({ role: 'user', content: rootPrompt });
    messages.push(galleryImageMessage(target.record));
  }

  const userMessage = { role: 'user', content: composedPrompt };
  if (!target?.record && referenceImages.length) userMessage.images = referenceImages;
  messages.push(userMessage);
  return messages;
}

/* ------------------------------------------------------------------ */
/* 上游调用                                                            */
/* ------------------------------------------------------------------ */

async function selectImageIdentity(ctx, { model, chainKey }) {
  if (typeof ctx.selectIdentity !== 'function') return;
  const resolved = resolveModel(ctx.config, model, { ctx });
  const paidModel =
    ctx.config?.duck?.allowPaidModels === true && (resolved.paid === true || resolved.model?.paid === true);
  // 同一编辑链固定使用同一身份：generated-image 回放要求身份一致（否则上游会重新审核/400）。
  await ctx.selectIdentity({
    paidModel,
    ...(chainKey ? { sessionKey: `image-session:${chainKey}` } : {})
  });
}

async function callUpstreamImage(ctx, { model, messages, onPartial }) {
  ctx.beginJsonKeepalive?.();
  const handlers = {
    onUpstreamAccepted: () => ctx.markJsonKeepaliveAccepted?.(),
    ...(typeof onPartial === 'function' ? { onEvent: onPartial } : {})
  };
  return ctx.callUpstream(
    (runtime) =>
      (runtime?.client || ctx.duck).chat(
        {
          model,
          messages,
          imageGeneration: true,
          imageEndpoint: true,
          reasoningEffort: 'none',
          approxLocation: false,
          signal: ctx.signal
        },
        handlers
      ),
    { model, source: 'v1-images' }
  );
}

function partialFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type !== 'image-partial') return null;
  const b64 = typeof event.b64 === 'string' ? event.b64 : '';
  if (!b64) return null;
  return { b64, format: event.format || detectImageFormat(b64, 'jpeg') };
}

/* ------------------------------------------------------------------ */
/* 响应组装                                                            */
/* ------------------------------------------------------------------ */

function buildImagePayload(image, params, galleryItem, signed) {
  const format = galleryItem?.format || image.format;
  const body = {
    ...(params.responseFormat === 'url'
      ? { url: signed?.url || imageDataUri(image.b64, format) }
      : { b64_json: galleryItem?.b64 || image.b64 }),
    revised_prompt: params.prompt,
    format,
    mime_type: galleryItem?.mimeType || imageMimeType(format),
    ...(galleryItem?.id ? { id: galleryItem.id } : {})
  };
  if (signed?.expiresAt) body.expires_at = new Date(signed.expiresAt).toISOString();
  if (image.outputFormatApplied && image.outputFormatApplied !== (galleryItem?.format || image.format)) {
    body.output_format_applied = image.outputFormatApplied;
  }
  return body;
}

async function signPayload(ctx, galleryItem) {
  if (!galleryItem || !ctx.imageSigner) return null;
  const signed = await ctx.imageSigner.sign(galleryItem.id);
  return { url: `/v1/images/content/${galleryItem.id}?token=${signed.token}`, expiresAt: signed.expiresAt };
}

/**
 * 维护编辑会话链。
 * 命中链 → 追加本轮（user 指令 + assistant 图）；未命中 → 以「本条指令 + 生成的图」新建链。
 */
async function updateSessionChain(
  ctx,
  { session, rootImageId, composedPrompt, referenceImages, producedItems, messages, model }
) {
  const cache = ctx.imageCache;
  if (!cache || !rootImageId) return null;
  const saved = producedItems[0] || null;
  const userEntry = {
    role: 'user',
    content: composedPrompt,
    ...(session?.messages?.length ? {} : referenceImages.length ? { images: referenceImages } : {})
  };
  const assistantEntry = saved ? galleryImageMessage(saved) : null;
  const appended = assistantEntry ? [userEntry, assistantEntry] : [userEntry];

  try {
    if (session?.id) {
      await cache.appendTurn(session.id, { messages: appended, currentImageId: saved?.id || null });
      return { id: session.id, rootImageId: session.rootImageId || rootImageId };
    }
    const prefix = messages.slice(0, -1);
    const created = await cache.createSession({
      rootImageId,
      currentImageId: saved?.id || rootImageId,
      model,
      identityId: ctx.log.identityId ?? null,
      messages: [...prefix, ...appended],
      turnCount: 1
    });
    return created ? { id: created.id, rootImageId: created.rootImageId || rootImageId } : null;
  } catch {
    // 缓存失败不影响响应
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/**
 * `/v1/images/generations` 与 `/v1/images/edits` 的统一实现。
 * @param {Record<string, any>} ctx
 * @param {'generation'|'edit'} kind
 * @param {{ referenceImages?: Array<object>, mask?: object|null, galleryImageId?: string|null }} [assets]
 */
export async function handleImagesRequest(ctx, kind, assets = {}) {
  const isEdit = kind === 'edit';
  ctx.log.endpoint = isEdit ? 'POST /v1/images/edits' : 'POST /v1/images/generations';

  if (ctx.config?.tools?.imageGeneration === false) {
    throw badRequest('image_generation is disabled in server configuration', 'tools', 'tool_disabled');
  }

  const params = parseImagesParams(ctx.body || {});
  await ensureCatalogLoaded(ctx);
  const resolved = resolveModel(ctx.config, ctx.body?.model, { ctx });
  if (!modelSupportsTool(resolved.model, 'image_generation')) {
    const available = listImageGenerationModelIds(ctx.config, ctx);
    const suffix = available.length
      ? ` Available image-generation models: ${available.join(', ')}`
      : ' No image-generation model is currently available; enable duck.allowPaidModels or pick a model whose catalog entry supports image_generation.';
    throw badRequest(
      `Model "${resolved.id}" does not support image generation.${suffix}`,
      'model',
      'model_not_supported'
    );
  }
  ctx.log.model = resolved.id;
  ctx.log.promptChars = params.prompt.length;

  const referenceImages = isEdit
    ? assets.referenceImages?.length
      ? assets.referenceImages
      : collectReferenceImages(ctx.body || {}, { strict: true })
    : [];
  const galleryImageId = isEdit
    ? assets.galleryImageId || readString(ctx.body?.gallery_image_id) || null
    : null;
  // gallery_image_id 是「引用画廊已有图片」的显式途径，此时不需要再上传图片。
  if (isEdit && !referenceImages.length && !galleryImageId) {
    throw badRequest(
      '"image" is required: send multipart field "image" (or "image[]"), JSON "image" with a data URL / base64, or reference an existing image via "gallery_image_id"',
      'image',
      'image_required'
    );
  }
  if (referenceImages.length > MAX_REFERENCE_IMAGES) {
    throw badRequest(
      `too many reference images: at most ${MAX_REFERENCE_IMAGES} are supported`,
      'image',
      'too_many_images'
    );
  }

  const mask = isEdit ? assets.mask || collectMask(ctx.body) || null : null;

  return params.stream
    ? runStreaming(ctx, { kind, params, resolved, referenceImages, mask, galleryImageId })
    : runNonStreaming(ctx, { kind, params, resolved, referenceImages, mask, galleryImageId });
}

async function prepare(ctx, { kind, params, resolved, referenceImages, mask, galleryImageId }) {
  const isEdit = kind === 'edit';
  const target = isEdit
    ? await resolveEditTarget(ctx, { referenceImages, galleryImageId, model: resolved.id })
    : null;

  const maskNote = mask ? 'Preserve the unmasked region exactly; modify only the masked area.' : null;
  const composedPrompt = buildComposedPrompt(params, { isEdit, maskNote });
  const messages = buildUpstreamMessages({ composedPrompt, target, referenceImages });
  const rootImageId = target?.session?.rootImageId || target?.record?.id || null;

  await selectImageIdentity(ctx, { model: resolved.id, chainKey: rootImageId });

  return { target, composedPrompt, messages, rootImageId };
}

async function generateImages(ctx, { params, resolved, messages, onPartial }) {
  const produced = [];
  for (let index = 0; index < params.n; index += 1) {
    const result = await callUpstreamImage(ctx, { model: resolved.id, messages, onPartial });
    const images = normalizeUpstreamImages(result).map((image) => applyOutputFormat(image, params));
    if (!images.length) {
      if (index === 0) throw badRequest('Upstream returned no image', 'prompt', 'no_image_returned');
      break;
    }
    produced.push(...images);
    if (produced.length >= params.n) break;
  }
  return produced.slice(0, params.n);
}

async function saveAll(ctx, produced, params, { resolved, composedPrompt, target, latencyMs, referenceImages }) {
  const items = [];
  let previousId = target?.record?.id || null;
  for (const image of produced) {
    const saved = await persistImage(ctx, image, params, {
      composedPrompt,
      model: resolved.id,
      parentId: previousId,
      latencyMs,
      aspectRatio: params.aspectRatio
    });
    if (saved) previousId = saved.id;
    items.push(saved);
  }
  // 首张产出图与参考图建立别名：同一张参考图下次来编辑时直接命中这条链。
  if (items[0] && referenceImages?.length && !target?.record) {
    await indexReferenceImage(ctx, referenceImages, items[0], resolved.id);
  }
  return items;
}

async function runNonStreaming(ctx, options) {
  const startedAt = Date.now();
  const { kind, params, resolved, referenceImages } = options;
  const isEdit = kind === 'edit';
  const { target, composedPrompt, messages, rootImageId } = await prepare(ctx, options);

  const produced = await generateImages(ctx, { params, resolved, messages });
  const latencyMs = Date.now() - startedAt;
  const items = await saveAll(ctx, produced, params, {
    resolved,
    composedPrompt,
    target,
    latencyMs,
    referenceImages
  });

  const chain = await updateSessionChain(ctx, {
    session: target?.session || null,
    rootImageId: items[0]?.id || rootImageId,
    composedPrompt,
    referenceImages,
    producedItems: items,
    messages,
    model: resolved.id
  });

  const data = [];
  for (let index = 0; index < produced.length; index += 1) {
    const image = produced[index];
    const galleryItem = items[index] || null;
    const signed = params.responseFormat === 'url' ? await signPayload(ctx, galleryItem) : null;
    data.push(buildImagePayload(image, params, galleryItem, signed));
  }

  const firstImage = produced[0] || {};
  ctx.json(200, {
    created: nowSec(),
    data,
    model: resolved.id,
    ...(firstImage.modelDisplayName ? { model_display_name: firstImage.modelDisplayName } : {}),
    response_id: genId(isEdit ? 'imgedit_' : 'img_'),
    // 扩展字段：说明哪些参数只经由提示词引导，客户端可忽略
    size_requested: params.size,
    aspect_ratio: params.aspectRatio,
    quality: params.quality,
    ...(options.mask
      ? { mask_applied: false, mask_note: 'mask is accepted but the upstream model edits by prompt only' }
      : {}),
    ...(target
      ? {
          edit_session: {
            match: target.match,
            ...(Number.isFinite(target.distance) ? { distance: target.distance } : {}),
            reused: Boolean(target.session?.messages?.length),
            root_image_id: chain?.rootImageId || rootImageId
          }
        }
      : isEdit
        ? { edit_session: { match: 'miss', reused: false, root_image_id: chain?.rootImageId || items[0]?.id || null } }
        : {})
  });
}

async function runStreaming(ctx, options) {
  const { kind, params, resolved, referenceImages } = options;
  const isEdit = kind === 'edit';
  const startedAt = Date.now();
  const partialEvent = SSE_PARTIAL_EVENT[kind];
  const completedEvent = SSE_COMPLETED_EVENT[kind];
  let partialIndex = 0;

  // `prepare` 会做只有 4xx 能表达完的校验（gallery_image_id 不存在、上游无身份等）。
  // 这些必须在 openSSE 提交 200 之前失败，否则客户端拿到「200 + SSE error 帧」，
  // 与 OpenAI 对非法参数始终返回 4xx 的行为不符。只有真正开始生成后的失败才走 error 帧。
  const { target, composedPrompt, messages, rootImageId } = await prepare(ctx, options);

  const writer = ctx.openSSE({}, { streamMode: 'images' });
  ctx.log.stream = true;

  try {
    const produced = await generateImages(ctx, {
      params,
      resolved,
      messages,
      onPartial: (event) => {
        const partial = partialFromEvent(event);
        if (!partial) return;
        writer.event(partialEvent, {
          type: partialEvent,
          b64_json: partial.b64,
          partial_image_index: partialIndex,
          format: partial.format
        });
        partialIndex += 1;
      }
    });

    const latencyMs = Date.now() - startedAt;
    const items = await saveAll(ctx, produced, params, {
      resolved,
      composedPrompt,
      target,
      latencyMs,
      referenceImages
    });
    await updateSessionChain(ctx, {
      session: target?.session || null,
      rootImageId: items[0]?.id || rootImageId,
      composedPrompt,
      referenceImages,
      producedItems: items,
      messages,
      model: resolved.id
    });

    const data = [];
    for (let index = 0; index < produced.length; index += 1) {
      const image = produced[index];
      const galleryItem = items[index] || null;
      const signed = params.responseFormat === 'url' ? await signPayload(ctx, galleryItem) : null;
      data.push(buildImagePayload(image, params, galleryItem, signed));
    }

    writer.event(completedEvent, {
      type: completedEvent,
      created: nowSec(),
      data,
      model: resolved.id,
      response_id: genId(isEdit ? 'imgedit_' : 'img_'),
      ...(options.mask ? { mask_applied: false } : {})
    });
    writer.end();
  } catch (error) {
    ctx.log.error = error?.message || 'image generation failed';
    ctx.log.status = Number.isInteger(error?.status) ? error.status : 500;
    writer.event('error', {
      type: 'error',
      code: error?.code || error?.type || 'image_generation_failed',
      message: error?.message || 'image generation failed',
      param: error?.param ?? null
    });
    writer.end();
  }
}

/* ------------------------------------------------------------------ */
/* 签名 URL 的内容端点                                                 */
/* ------------------------------------------------------------------ */

/**
 * `GET /v1/images/content/:id?token=...`：`response_format:"url"` 的落点。
 * 不要求 Bearer（URL 本身即凭证），但必须通过 HMAC + 过期校验。
 */
export async function handleImageContent(ctx, id) {
  const gallery = ctx.imageGallery;
  if (!gallery) throw notFound('Image storage is unavailable', 'image_gallery_unavailable');
  const token = ctx.query.get('token') || '';
  const signer = ctx.imageSigner;
  const valid = signer ? await signer.verify(id, token) : false;
  if (!valid) {
    throw new OpenAIError('Invalid or expired image URL', {
      status: 403,
      type: 'permission_error',
      code: 'invalid_image_token'
    });
  }
  const variant = ctx.query.get('variant') === 'thumb' ? 'thumb' : 'orig';
  const download = ctx.query.get('download') === '1' || ctx.query.get('download') === 'true';
  const binary =
    typeof gallery.readBinary === 'function'
      ? await gallery.readBinary(id, { variant })
      : await (async () => {
          const item = await gallery.get(id, { includeB64: true });
          if (!item) return null;
          const buffer = Buffer.from(item.b64 || '', 'base64');
          return {
            buffer,
            format: item.format || 'png',
            mimeType: item.mimeType || imageMimeType(item.format),
            sizeBytes: buffer.length,
            etag: null,
            item
          };
        })();
  if (!binary) throw notFound(`Image "${id}" not found`, 'image_not_found');

  const cacheControl = 'private, max-age=300';
  const ifNoneMatch = String(ctx.req?.headers?.['if-none-match'] || '');
  if (!download && binary.etag && ifNoneMatch.includes(binary.etag)) {
    ctx.head(304, {
      ETag: binary.etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    });
    return;
  }

  const extension = binary.format === 'jpeg' ? 'jpg' : binary.format || 'png';
  const disposition = download
    ? `attachment; filename="${binary.item.id}.${extension}"`
    : `inline; filename="${binary.item.id}.${extension}"`;
  ctx.text(200, binary.buffer, binary.mimeType, {
    'Cache-Control': cacheControl,
    ...(binary.etag ? { ETag: binary.etag } : {}),
    'Content-Disposition': disposition,
    'X-Content-Type-Options': 'nosniff'
  });
}

export default { handleImagesRequest, handleImageContent, parseImagesParams, collectReferenceImages };
