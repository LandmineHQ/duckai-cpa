/** /v1/images/* routes (v2.70): generations、edits（multipart / JSON）、签名 URL 内容端点。 */
import { handleImagesRequest, handleImageContent, collectReferenceImages } from '../../../openai/images-api.js';
import { requireMethod } from '../../http/router.js';
import { badRequest } from '../../../openai/errors.js';

/**
 * multipart → 参考图 / mask / gallery_image_id。
 * 文件按魔数判定格式（不信任 content-type），统一转 base64。
 */
function readMultipartAssets(ctx) {
  const multipart = ctx.multipart;
  if (!multipart) return { referenceImages: null, mask: null, galleryImageId: null };

  const files = Array.isArray(multipart.files) ? multipart.files : [];
  const imageFiles = files.filter((file) => file.field === 'image' || file.field === 'images');
  const maskFile = files.find((file) => file.field === 'mask') || null;

  const toAssets = (buffers) =>
    buffers.map((buffer) => {
      const b64 = buffer.toString('base64');
      if (!b64) throw badRequest('empty image upload', 'image', 'invalid_image');
      const [normalized] = collectReferenceImages({ image: b64 }, { strict: true });
      return normalized;
    });

  const referenceImages = imageFiles.length ? toAssets(imageFiles.map((file) => file.buffer)) : null;
  const mask = maskFile ? toAssets([maskFile.buffer])[0] || null : null;

  const galleryImageId =
    typeof multipart.fields?.gallery_image_id === 'string' && multipart.fields.gallery_image_id.trim()
      ? multipart.fields.gallery_image_id.trim()
      : null;

  return { referenceImages, mask, galleryImageId };
}

export function createImagesRoutes() {
  return [
    {
      path: '/v1/images/generations',
      handler: async (ctx) => {
        requireMethod(ctx, ['POST'], 'POST');
        await handleImagesRequest(ctx, 'generation');
      }
    },
    {
      path: '/v1/images/edits',
      handler: async (ctx) => {
        requireMethod(ctx, ['POST'], 'POST');
        const assets = readMultipartAssets(ctx);
        await handleImagesRequest(ctx, 'edit', {
          referenceImages: assets.referenceImages,
          mask: assets.mask,
          galleryImageId: assets.galleryImageId
        });
      }
    },
    {
      // 签名 URL 的落点：`/v1/images/content/<id>?token=...`（无需 Bearer）
      path: '/v1/images/content',
      prefix: true,
      handler: async (ctx) => {
        requireMethod(ctx, ['GET', 'HEAD'], 'GET, HEAD');
        ctx.log.record = false;
        const rest = ctx.pathname.slice('/v1/images/content/'.length);
        const id = decodeURIComponent(rest.split('/')[0] || '');
        if (!id) throw badRequest('image id is required', 'id', 'image_id_required');
        await handleImageContent(ctx, id);
      }
    }
  ];
}

export default { createImagesRoutes };
