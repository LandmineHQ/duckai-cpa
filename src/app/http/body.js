/** HTTP body parsing (Phase 1 split from src/http/server.js; behavior unchanged). */
import { badRequest, payloadTooLarge } from '../../openai/errors.js';
import { parseMultipart } from './multipart.js';

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/**
 * Images Edits 走 `multipart/form-data`：单图上限 25 MiB（与 OpenAI 一致），
 * 最多 4 张参考图 + mask，因此整体放宽到 64 MiB。仅对 `/v1/images/edits` 生效。
 */
export const MAX_MULTIPART_BYTES = 64 * 1024 * 1024;

export function isMultipartContentType(contentType) {
  return /^multipart\/form-data\b/i.test(String(contentType || '').trim());
}

function resolveLimit({ pathname, contentType }) {
  if (isMultipartContentType(contentType) && /\/(?:v1\/)?images\/edits$/.test(String(pathname || ''))) {
    return MAX_MULTIPART_BYTES;
  }
  return MAX_BODY_BYTES;
}

async function readRawBody(req, limitBytes) {
  const contentLength = Number(req.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > limitBytes) {
    throw payloadTooLarge();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw payloadTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req) {
  const buffer = await readRawBody(req, MAX_BODY_BYTES);
  if (buffer.length === 0) return {};
  const text = buffer.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    throw badRequest(`Invalid JSON body: ${error.message}`, null, 'invalid_json');
  }
}

/**
 * 读取请求体：按 content-type 分派 JSON / multipart。
 * - JSON → `{ body, multipart: null }`
 * - multipart → `{ body: fields, multipart: { fields, files } }`
 *
 * `body` 对 multipart 也是「字段名 → 字符串」的对象，路由层可以像 JSON 一样读 `prompt` / `model`。
 * @param {import('node:http').IncomingMessage} req
 * @param {{ pathname?: string }} [options]
 * @returns {Promise<{ body: Record<string, any>, multipart: null | { fields: Record<string, string|string[]>, files: Array<{ field: string, filename: string|null, contentType: string|null, buffer: Buffer }> } }>}
 */
export async function readRequestBody(req, options = {}) {
  const contentType = req.headers?.['content-type'];
  if (isMultipartContentType(contentType)) {
    const limit = resolveLimit({ pathname: options.pathname, contentType });
    const buffer = await readRawBody(req, limit);
    const multipart = parseMultipart(buffer, contentType);
    return { body: multipart.fields, multipart };
  }
  return { body: await readJsonBody(req), multipart: null };
}

export default { MAX_BODY_BYTES, MAX_MULTIPART_BYTES, isMultipartContentType, readJsonBody, readRequestBody };
