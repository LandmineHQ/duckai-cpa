/**
 * v2.44：把图片统一转为上游可接收的 PNG（≤ maxDimension）。
 *
 * 背景：duck.ai 的图像输入只接受 PNG/WebP（实测 JPEG data URL 返回 400 ERR_BAD_REQUEST sc22，
 * PNG 512/1024 均通过）；而 GenerateImage 返回 JPEG。因此在把上一轮生成图回填到上下文前，
 * 需要 JPEG → PNG 并缩到模型 maxDimension（默认 512，保守兼容所有模型）。
 *
 * 使用纯 JS 编解码（jpeg-js / pngjs），不引入原生依赖，Windows/Docker alpine 均可运行。
 */
import { createHash } from 'node:crypto';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

export const DEFAULT_MAX_IMAGE_DIMENSION = 512;
export const DEFAULT_THUMB_MAX_DIMENSION = 480;
export const DEFAULT_THUMB_QUALITY = 80;
const SMALL_JPEG_PASSTHROUGH_BYTES = 80 * 1024;

function base64ToBuffer(b64) {
  return Buffer.from(String(b64 || ''), 'base64');
}

function sniffImageFormat(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buffer.slice(0, 3).toString('ascii') === 'GIF') return 'gif';
  if (buffer.slice(4, 12).toString('ascii') === 'ftypavif') return 'avif';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  return null;
}

function decodeToRgba(buffer) {
  const format = sniffImageFormat(buffer);
  if (format === 'jpeg') {
    const decoded = jpeg.decode(buffer, { useTArray: true });
    return { width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data) };
  }
  if (format === 'png') {
    const decoded = PNG.sync.read(buffer);
    return { width: decoded.width, height: decoded.height, data: decoded.data };
  }
  return null;
}

/** 图片尺寸缓存（按 base64 哈希），避免每轮回放都解码。 */
const SIZE_CACHE = new Map();
const SIZE_CACHE_LIMIT = 64;

/**
 * 读取图片像素尺寸（支持 base64 字符串或 Buffer）。
 * duck.ai 的 `generated-image` part 必须带 width/height（实测缺失则上游 400 ERR_BAD_REQUEST）。
 * @param {string | Buffer} input
 * @returns {{ width: number, height: number } | null}
 */
export function imagePixelSize(input) {
  let buffer = null;
  let cacheKey = null;
  if (Buffer.isBuffer(input)) {
    if (!input.length) return null;
    buffer = input;
    cacheKey = createHash('sha256').update(buffer).digest('hex').slice(0, 32);
  } else {
    const b64 = typeof input === 'string' ? input : '';
    if (!b64) return null;
    cacheKey = cryptoHash(b64);
    if (SIZE_CACHE.has(cacheKey)) return SIZE_CACHE.get(cacheKey);
    buffer = base64ToBuffer(b64);
  }
  if (SIZE_CACHE.has(cacheKey)) return SIZE_CACHE.get(cacheKey);
  let size = null;
  try {
    const decoded = decodeToRgba(buffer);
    if (decoded && decoded.width > 0 && decoded.height > 0) {
      size = { width: decoded.width, height: decoded.height };
    }
  } catch {
    size = null;
  }
  if (size) {
    if (SIZE_CACHE.size >= SIZE_CACHE_LIMIT) SIZE_CACHE.delete(SIZE_CACHE.keys().next().value);
    SIZE_CACHE.set(cacheKey, size);
  }
  return size;
}

function cryptoHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function resizeRgba(image, maxDimension) {
  const { width, height, data } = image;
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  if (scale >= 1) return image;
  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(nextWidth * nextHeight * 4);
  for (let y = 0; y < nextHeight; y += 1) {
    const srcY = Math.min(height - 1, Math.floor((y + 0.5) / scale));
    for (let x = 0; x < nextWidth; x += 1) {
      const srcX = Math.min(width - 1, Math.floor((x + 0.5) / scale));
      const src = (srcY * width + srcX) * 4;
      const dst = (y * nextWidth + x) * 4;
      out[dst] = data[src];
      out[dst + 1] = data[src + 1];
      out[dst + 2] = data[src + 2];
      out[dst + 3] = data[src + 3];
    }
  }
  return { width: nextWidth, height: nextHeight, data: out };
}

/**
 * 归一化为上游可接受的 PNG data URL。
 * @param {{ b64?: string, dataUrl?: string, mimeType?: string, format?: string }} image
 * @param {{ maxDimension?: number }} [options]
 * @returns {{ mimeType: 'image/png', dataUrl: string, width?: number, height?: number } | null}
 */
export function toUpstreamPngDataUrl(image, options = {}) {
  const maxDimension = Number.isFinite(options.maxDimension)
    ? Math.max(64, Math.trunc(options.maxDimension))
    : DEFAULT_MAX_IMAGE_DIMENSION;
  let b64 = typeof image?.b64 === 'string' ? image.b64 : '';
  if (!b64 && typeof image?.dataUrl === 'string') {
    const match = image.dataUrl.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
    if (match) b64 = match[1];
  }
  if (!b64) return null;
  const buffer = base64ToBuffer(b64);
  const decoded = decodeToRgba(buffer);
  if (!decoded) return null;
  const resized = resizeRgba(decoded, maxDimension);
  const png = new PNG({ width: resized.width, height: resized.height });
  png.data = resized.data;
  const encoded = PNG.sync.write(png, { colorType: 6 });
  return {
    mimeType: 'image/png',
    dataUrl: `data:image/png;base64,${encoded.toString('base64')}`,
    width: resized.width,
    height: resized.height
  };
}

/** 区域均值缩放（比最近邻锯齿更少，适合画廊缩略图）。 */
function downscaleAreaRgba(image, maxDimension) {
  const { width, height, data } = image;
  const longest = Math.max(width, height);
  if (longest <= maxDimension) return image;
  const scale = maxDimension / longest;
  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(nextWidth * nextHeight * 4);
  const ratioX = width / nextWidth;
  const ratioY = height / nextHeight;
  for (let y = 0; y < nextHeight; y += 1) {
    const y0 = Math.floor(y * ratioY);
    const y1 = Math.min(height, Math.max(y0 + 1, Math.ceil((y + 1) * ratioY)));
    for (let x = 0; x < nextWidth; x += 1) {
      const x0 = Math.floor(x * ratioX);
      const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil((x + 1) * ratioX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        let rowOffset = sy * width * 4;
        for (let sx = x0; sx < x1; sx += 1) {
          const idx = rowOffset + sx * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          a += data[idx + 3];
          count += 1;
        }
      }
      const dst = (y * nextWidth + x) * 4;
      out[dst] = Math.round(r / count);
      out[dst + 1] = Math.round(g / count);
      out[dst + 2] = Math.round(b / count);
      out[dst + 3] = Math.round(a / count);
    }
  }
  return { width: nextWidth, height: nextHeight, data: out };
}

/** 将透明通道合成到白色底上，避免透明 PNG 转 JPEG 出现黑底。 */
function compositeAlphaOnWhite(image) {
  const { width, height, data } = image;
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 255) {
      out[i] = data[i];
      out[i + 1] = data[i + 1];
      out[i + 2] = data[i + 2];
      out[i + 3] = 255;
    } else if (alpha === 0) {
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
      out[i + 3] = 255;
    } else {
      const inv = 255 - alpha;
      out[i] = Math.round((data[i] * alpha + 255 * inv) / 255);
      out[i + 1] = Math.round((data[i + 1] * alpha + 255 * inv) / 255);
      out[i + 2] = Math.round((data[i + 2] * alpha + 255 * inv) / 255);
      out[i + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/**
 * 为画廊生成轻量 JPEG 缩略图（纯 JS，无原生依赖）。
 * 若输入非 PNG/JPEG 或本身已是小体积 JPEG，则返回 null 由调用方直接回退原图。
 * @param {Buffer | string} input
 * @param {{ maxDimension?: number, quality?: number }} [options]
 * @returns {{ buffer: Buffer, format: 'jpeg', mimeType: 'image/jpeg', width: number, height: number } | null}
 */
export function createImageThumbnail(input, options = {}) {
  const buffer = Buffer.isBuffer(input) ? input : base64ToBuffer(input);
  if (!buffer || buffer.length < 4) return null;
  const format = sniffImageFormat(buffer);
  if (format !== 'png' && format !== 'jpeg') return null;

  const maxDimension = Number.isFinite(options.maxDimension)
    ? Math.max(64, Math.min(2048, Math.trunc(options.maxDimension)))
    : DEFAULT_THUMB_MAX_DIMENSION;
  const quality = Number.isFinite(options.quality)
    ? Math.max(40, Math.min(95, Math.trunc(options.quality)))
    : DEFAULT_THUMB_QUALITY;

  let decoded;
  try {
    decoded = decodeToRgba(buffer);
  } catch {
    return null;
  }
  if (!decoded || !(decoded.width > 0) || !(decoded.height > 0)) return null;

  // 原图本身已经是尺寸合适的小体积 JPEG：无需重复有损编码，直接回退原图。
  if (
    format === 'jpeg' &&
    Math.max(decoded.width, decoded.height) <= maxDimension &&
    buffer.length <= SMALL_JPEG_PASSTHROUGH_BYTES
  ) {
    return null;
  }

  const resized = downscaleAreaRgba(decoded, maxDimension);
  const opaque = compositeAlphaOnWhite(resized);
  const encoded = jpeg.encode(
    { data: opaque.data, width: opaque.width, height: opaque.height },
    quality
  );
  if (!encoded || !encoded.data || !encoded.data.length) return null;
  const thumbBuffer = Buffer.from(encoded.data);
  // 若小图（如测试 1x1 PNG）转 JPEG 后反而更大且本身像素很小，直接回退原图即可
  if (Math.max(decoded.width, decoded.height) <= maxDimension && thumbBuffer.length >= buffer.length) {
    return null;
  }
  return {
    buffer: thumbBuffer,
    format: 'jpeg',
    mimeType: 'image/jpeg',
    width: opaque.width,
    height: opaque.height
  };
}

export default { toUpstreamPngDataUrl, createImageThumbnail, imagePixelSize, DEFAULT_MAX_IMAGE_DIMENSION };
