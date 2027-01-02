/**
 * 图片工坊 Admin API (/admin/api/images/*):
 *   GET    /admin/api/images/presets
 *   GET    /admin/api/images/gallery           (v2.73: 仅返回元数据 + 签名二进制 URL，不含 base64)
 *   GET    /admin/api/images/gallery/:id       (仅元数据 + URL)
 *   DELETE /admin/api/images/gallery/:id
 *   POST   /admin/api/images/gallery/bulk-delete
 *   POST   /admin/api/images/generate          (返回元数据 + URL)
 *   GET    /admin/api/images/content/:id       (二进制原图/缩略图，支持 ?sig= / Bearer、ETag 304、?variant=thumb、?download=1)
 */
import { adminCatalogItems, ensureCatalogLoaded, modelSupportsTool, resolveModel } from '../../openai/models.js';
import {
  composeImagePrompt,
  IMAGE_ASPECT_RATIOS,
  IMAGE_INSPIRATIONS,
  IMAGE_MOOD_PRESETS,
  IMAGE_STYLE_PRESETS
} from '../../openai/image-prompt.js';
import { normalizeMessageImages } from '../../openai/image-context.js';
import { detectImageFormat, normalizeFormat } from '../../duck/image-format.js';
import { badRequest, notFound, OpenAIError } from '../../openai/errors.js';
import { authorizeAdmin } from '../../app/http/auth.js';
import { requireMethod } from './helpers.js';

const GALLERY_SIGN_BUCKET_MS = 30 * 60 * 1000;
const GALLERY_SIGN_TTL_MS = 2 * 60 * 60 * 1000;

function ensureGallery(ctx) {
  if (!ctx.imageGallery) {
    throw new OpenAIError('图片画廊存储不可用（SQLite 未就绪）', {
      status: 503,
      type: 'server_error',
      code: 'image_gallery_unavailable'
    });
  }
  return ctx.imageGallery;
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const cleanTarget = String(etag).trim();
  const candidates = String(headerValue)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return candidates.some((candidate) => {
    if (candidate === '*') return true;
    const stripped = candidate.startsWith('W/') ? candidate.slice(2).trim() : candidate;
    return stripped === cleanTarget;
  });
}

async function attachGalleryUrls(ctx, item) {
  if (!item) return null;
  const encodedId = encodeURIComponent(item.id);
  const basePath = `/admin/api/images/content/${encodedId}`;
  let sigParam = '';
  if (ctx.imageSigner && typeof ctx.imageSigner.sign === 'function') {
    try {
      const signed = await ctx.imageSigner.sign(item.id, {
        stableBucketMs: GALLERY_SIGN_BUCKET_MS,
        ttlMs: GALLERY_SIGN_TTL_MS
      });
      if (signed?.token) sigParam = `sig=${encodeURIComponent(signed.token)}`;
    } catch {
      sigParam = '';
    }
  }
  const join = (params) => {
    const query = params.filter(Boolean).join('&');
    return query ? `${basePath}?${query}` : basePath;
  };
  return {
    ...item,
    imageUrl: join([sigParam]),
    thumbUrl: join(['variant=thumb', sigParam]),
    downloadUrl: join(['download=1', sigParam])
  };
}

/**
 * `GET /admin/api/images/content/:id`：按需输出磁盘二进制原图或缩略图。
 * - 带 `?sig=` 时校验 HMAC 签名（无效/过期返回 403，不触发前端 401 登出）；
 * - 不带 `?sig=` 时要求管理鉴权（Bearer 或 `?token=`）；
 * - 支持 `?variant=thumb|orig`、`?download=1`、`ETag` / `If-None-Match` 304。
 */
export async function handleAdminImageContent(ctx, id, config) {
  const gallery = ensureGallery(ctx);
  const sig = ctx.query.get('sig');
  if (sig) {
    const valid = ctx.imageSigner ? await ctx.imageSigner.verify(id, sig) : false;
    if (!valid) {
      throw new OpenAIError('Invalid or expired image URL', {
        status: 403,
        type: 'permission_error',
        code: 'invalid_image_token'
      });
    }
  } else {
    authorizeAdmin(ctx, config);
  }

  const variant = ctx.query.get('variant') === 'thumb' ? 'thumb' : 'orig';
  const download = ctx.query.get('download') === '1' || ctx.query.get('download') === 'true';
  const binary = await gallery.readBinary(id, { variant });
  if (!binary) throw notFound(`Image "${id}" not found`, 'image_not_found');

  const cacheControl = 'private, max-age=3600';
  const ifNoneMatch = ctx.req?.headers?.['if-none-match'];
  if (!download && binary.etag && matchesIfNoneMatch(ifNoneMatch, binary.etag)) {
    ctx.head(304, {
      ETag: binary.etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    });
    return;
  }

  const ext = binary.format === 'jpeg' ? 'jpg' : binary.format || 'png';
  const disposition = download
    ? `attachment; filename="duckai-${binary.item.id}.${ext}"`
    : `inline; filename="duckai-${binary.item.id}.${ext}"`;

  ctx.text(200, binary.buffer, binary.mimeType, {
    'Cache-Control': cacheControl,
    ...(binary.etag ? { ETag: binary.etag } : {}),
    'Content-Disposition': disposition,
    'X-Content-Type-Options': 'nosniff'
  });
}

/**
 * 画廊删除后同步清理图片缓存（hash 记录、指向这些图的别名、编辑会话链）。
 * 缓存层用的是普通表不是外键，不清理会留下命中不到画廊的悬挂记录。
 */
async function dropCacheEntries(ctx, ids) {
  if (!ctx.imageCache || !Array.isArray(ids)) return;
  for (const id of ids) {
    try {
      await ctx.imageCache.removeImage(id);
    } catch {
      // 清理失败不影响删除结果；下次编辑会因画廊记录不存在而落到 miss
    }
  }
}

export async function handleImagesAdmin(ctx, parts, method, route) {
  if (parts.length === 2 && parts[1] === 'presets') {
    requireMethod(ctx, ['GET', 'HEAD']);
    await ensureCatalogLoaded(ctx);
    const catalog = adminCatalogItems(ctx.config, ctx);
    const models = catalog
      .filter((m) => m?.capabilities?.imageGeneration === true)
      .map((m) => ({
        id: m.id,
        name: m.name,
        paid: Boolean(m.paid),
        tier: m.tier || (m.paid ? 'paid' : 'free'),
        available: m.available !== false,
        default: Boolean(m.default)
      }));
    ctx.json(200, {
      ok: true,
      styles: IMAGE_STYLE_PRESETS,
      aspectRatios: IMAGE_ASPECT_RATIOS,
      moods: IMAGE_MOOD_PRESETS,
      inspirations: IMAGE_INSPIRATIONS,
      models
    });
    return;
  }

  if (parts.length >= 2 && parts[1] === 'gallery') {
    const gallery = ensureGallery(ctx);
    if (parts.length === 2) {
      requireMethod(ctx, ['GET', 'HEAD']);
      const rawLimit = ctx.query.get('limit');
      const rawOffset = ctx.query.get('offset');
      const list = await gallery.list({
        limit: rawLimit !== null ? Number(rawLimit) : 24,
        offset: rawOffset !== null ? Number(rawOffset) : 0,
        style: ctx.query.get('style') || null,
        model: ctx.query.get('model') || null,
        q: ctx.query.get('q') || null
      });
      const items = await Promise.all(list.items.map((item) => attachGalleryUrls(ctx, item)));
      const stats = await gallery.stats();
      ctx.json(200, { ok: true, ...list, items, stats });
      return;
    }
    if (parts.length === 3 && parts[2] === 'bulk-delete') {
      requireMethod(ctx, ['POST']);
      const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : [];
      if (!ids.length) throw badRequest('"ids" must be a non-empty array', 'ids', 'ids_required');
      const result = await gallery.bulkRemove(ids);
      // 缓存层不是外键约束：画廊删除后必须同步清理 hash 记录/别名/会话链，
      // 否则后续 edits 会命中已不存在的画廊 id。
      await dropCacheEntries(ctx, ids);
      ctx.json(200, { ok: true, ...result });
      return;
    }
    if (parts.length === 3) {
      const id = decodeURIComponent(parts[2]);
      if (ctx.method === 'DELETE') {
        const deleted = await gallery.remove(id);
        if (!deleted) throw notFound(`Image "${id}" not found`, 'image_not_found');
        await dropCacheEntries(ctx, [id]);
        ctx.json(200, { ok: true, deleted: true, id });
        return;
      }
      requireMethod(ctx, ['GET', 'HEAD']);
      const item = await gallery.get(id);
      if (!item) throw notFound(`Image "${id}" not found`, 'image_not_found');
      ctx.json(200, { ok: true, item: await attachGalleryUrls(ctx, item) });
      return;
    }
  }

  if (parts.length === 2 && parts[1] === 'generate') {
    requireMethod(ctx, ['POST']);
    await ensureCatalogLoaded(ctx);
    const gallery = ensureGallery(ctx);
    const body = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? ctx.body : {};
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) throw badRequest('"prompt" 不能为空', 'prompt', 'prompt_required');
    if (prompt.length > 16000) throw badRequest('"prompt" 过长（最多 16000 字符）', 'prompt');

    const resolved = resolveModel(ctx.config, body.model, { ctx });
    if (!modelSupportsTool(resolved.model, 'image_generation')) {
      throw badRequest(`模型 "${resolved.id}" 不支持图片生成`, 'model', 'model_not_supported');
    }

    const style = typeof body.style === 'string' && body.style.trim() ? body.style.trim() : 'auto';
    const aspectRatio = typeof body.aspectRatio === 'string' && body.aspectRatio.trim() ? body.aspectRatio.trim() : '1:1';
    const mood = typeof body.mood === 'string' && body.mood.trim() ? body.mood.trim() : 'none';
    const negativePrompt = typeof body.negativePrompt === 'string' ? body.negativePrompt.trim() : '';
    const customStyle = typeof body.customStyle === 'string' ? body.customStyle.trim() : '';
    const parentId = typeof body.parentId === 'string' && body.parentId.trim() ? body.parentId.trim() : null;

    let parentRecord = null;
    if (parentId) {
      parentRecord = await gallery.get(parentId, { includeB64: true });
      if (!parentRecord) throw notFound(`参考作品 "${parentId}" 不存在`, 'parent_not_found');
    }

    const refImages = body.referenceImage
      ? normalizeMessageImages([{ dataUrl: String(body.referenceImage) }])
      : Array.isArray(body.images)
        ? normalizeMessageImages(body.images)
        : [];

    const composedPrompt = composeImagePrompt({
      prompt,
      style,
      aspectRatio,
      mood,
      negativePrompt,
      customStyle,
      isEdit: Boolean(parentRecord || refImages.length)
    });

    // 严格遵守 duck.ai 请求结构：所有风格与画幅均经由自然语言 prompt 传达，不往 upstream body 添任何非标字段
    let messages;
    if (parentRecord) {
      messages = [
        { role: 'user', content: parentRecord.composedPrompt || parentRecord.prompt },
        {
          role: 'assistant',
          content: '',
          images: [
            {
              kind: 'generated',
              b64: parentRecord.b64,
              format: parentRecord.format,
              ...(parentRecord.upstreamImageId ? { id: parentRecord.upstreamImageId } : {}),
              ...(parentRecord.moderationToken ? { moderationToken: parentRecord.moderationToken } : {}),
              ...(Number.isFinite(parentRecord.width) ? { width: parentRecord.width } : {}),
              ...(Number.isFinite(parentRecord.height) ? { height: parentRecord.height } : {})
            }
          ]
        },
        {
          role: 'user',
          content: composedPrompt,
          ...(refImages.length ? { images: refImages } : {})
        }
      ];
    } else {
      messages = [
        {
          role: 'user',
          content: composedPrompt,
          ...(refImages.length ? { images: refImages } : {})
        }
      ];
    }

    ctx.log.endpoint = 'POST /admin/api/images/generate';
    ctx.log.model = resolved.id;
    ctx.log.promptChars = composedPrompt.length;

    const paidModel = resolved.paid === true || resolved.model?.paid === true;
    if (typeof ctx.selectIdentity === 'function') {
      await ctx.selectIdentity({ paidModel, rebindPaid: true });
    }

    const startedAt = Date.now();
    ctx.beginJsonKeepalive?.();
    const upstreamResult = await ctx.callUpstream(
      (runtime) =>
        (runtime?.client || ctx.duck).chat(
          {
            model: resolved.id,
            messages,
            imageGeneration: true,
            // 纯图片端点标记：只用于告诉测试 mock 走 imageBehavior，不会进入上游 body。
            imageEndpoint: true,
            reasoningEffort: 'none',
            approxLocation: false,
            signal: ctx.signal
          },
          {
            onUpstreamAccepted: () => {
              ctx.markJsonKeepaliveAccepted?.();
            }
          }
        ),
      { model: resolved.id, source: 'admin-image-studio' }
    );

    const rawImages = Array.isArray(upstreamResult?.images) ? upstreamResult.images : [];
    if (!rawImages.length) {
      throw badRequest('上游未返回生成图片，请调整提示词后重试', 'prompt', 'no_image_returned');
    }

    const latencyMs = Date.now() - startedAt;
    const savedItems = [];
    for (const img of rawImages) {
      if (!img || !img.b64) continue;
      const format = detectImageFormat(img.b64, normalizeFormat(img.format) || 'png');
      const saved = await gallery.save({
        prompt,
        composedPrompt,
        style,
        aspectRatio,
        mood,
        negativePrompt,
        model: resolved.id,
        modelDisplayName: img.modelDisplayName || upstreamResult.modelDisplayName || null,
        identityId: ctx.log.identityId ?? null,
        identityLabel: ctx.log.identityLabel ?? null,
        format,
        width: img.width,
        height: img.height,
        b64: img.b64,
        upstreamImageId: img.id || null,
        moderationToken: img.moderationToken || null,
        parentId: parentRecord?.id || null,
        latencyMs
      });
      if (saved) savedItems.push(await attachGalleryUrls(ctx, saved));
      // v2.70：画廊产出同样进入图片缓存（供 /v1/images/edits 的 sha256 / dHash 命中）。
      if (saved && ctx.imageCache) {
        try {
          await ctx.imageCache.indexImage({
            id: saved.id,
            b64: img.b64,
            model: saved.model,
            identityId: ctx.log.identityId ?? null,
            width: saved.width,
            height: saved.height,
            format: saved.format
          });
        } catch {
          // 索引失败不影响画廊保存
        }
      }
    }

    ctx.recordUpstream?.({
      endpoint: 'POST /admin/api/images/generate',
      status: 200,
      model: resolved.id,
      latencyMs,
      stream: false,
      identityId: ctx.log.identityId ?? null,
      identityLabel: ctx.log.identityLabel ?? null
    });

    ctx.json(200, {
      ok: true,
      items: savedItems,
      composedPrompt,
      style,
      aspectRatio,
      mood,
      model: resolved.id,
      latencyMs,
      identityId: ctx.log.identityId ?? null,
      identityLabel: ctx.log.identityLabel ?? null
    });
    return;
  }

  throw notFound(`Unknown admin endpoint: ${method} ${route}`);
}

export default { handleImagesAdmin };
