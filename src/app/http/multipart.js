/**
 * 极简 `multipart/form-data` 解析器（无第三方依赖，Node/Bun 通用）。
 *
 * 仅支持 OpenAI Images Edits 需要的子集：
 *   - `Content-Disposition: form-data; name="..."; filename="..."`
 *   - `Content-Type: image/png`（可选）
 *   - 重复字段（`image` 多次出现 / `image[]`）合并为数组
 *
 * 不支持：`Content-Transfer-Encoding`、嵌套 multipart、quoted-printable。
 * 这些在 OpenAI 兼容客户端里不会出现；遇到时按普通字节返回。
 */
import { badRequest } from '../../openai/errors.js';

const HEADER_END = Buffer.from('\r\n\r\n');

/** 从 content-type 里取 boundary。 */
export function readBoundary(contentType) {
  const value = String(contentType || '');
  const match = /;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(value);
  const boundary = match ? (match[1] || match[2] || '').trim() : '';
  return boundary || '';
}

/** 规范化字段名：去掉 `[]` 后缀（`image[]` → `image`）。 */
function normalizeFieldName(name) {
  return String(name || '').replace(/\[\]$/, '').trim();
}

function parsePartHeaders(headerBuffer) {
  const text = headerBuffer.toString('utf8');
  const headers = {};
  for (const line of text.split('\r\n')) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (key) headers[key] = value;
  }
  const disposition = headers['content-disposition'] || '';
  const nameMatch = /;\s*name=(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  const filenameMatch = /;\s*filename\*?=(?:"([^"]*)"|([^;]+))/i.exec(disposition);
  return {
    headers,
    name: normalizeFieldName(nameMatch ? nameMatch[1] ?? nameMatch[2] : ''),
    filename: filenameMatch ? (filenameMatch[1] ?? filenameMatch[2] ?? '').trim() : null,
    contentType: headers['content-type'] || null
  };
}

/**
 * 解析 multipart body。
 * @param {Buffer} buffer 原始请求体
 * @param {string} contentType 请求头 content-type（含 boundary）
 * @returns {{ fields: Record<string, string|string[]>, files: Array<{ field: string, filename: string|null, contentType: string|null, buffer: Buffer }> }}
 */
export function parseMultipart(buffer, contentType) {
  const boundary = readBoundary(contentType);
  if (!boundary) {
    throw badRequest(
      'multipart/form-data request is missing the "boundary" parameter',
      null,
      'invalid_multipart'
    );
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest('multipart/form-data request body is empty', null, 'invalid_multipart');
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];

  const pushField = (name, value) => {
    if (!name) return;
    if (fields[name] === undefined) fields[name] = value;
    else if (Array.isArray(fields[name])) fields[name].push(value);
    else fields[name] = [fields[name], value];
  };

  let cursor = buffer.indexOf(delimiter);
  if (cursor < 0) {
    throw badRequest('multipart/form-data body does not contain the declared boundary', null, 'invalid_multipart');
  }
  cursor += delimiter.length;

  while (cursor <= buffer.length) {
    // 结束标记：`--`
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) break;
    // 跳过 boundary 后的 CRLF
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2;

    const next = buffer.indexOf(delimiter, cursor);
    if (next < 0) break;
    let end = next;
    // 去掉紧邻 boundary 的 CRLF
    if (end >= cursor + 2 && buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2;

    const part = buffer.subarray(cursor, end);
    const headerEnd = part.indexOf(HEADER_END);
    if (headerEnd > 0) {
      const meta = parsePartHeaders(part.subarray(0, headerEnd));
      const content = part.subarray(headerEnd + HEADER_END.length);
      if (meta.filename !== null) {
        if (meta.name) {
          files.push({
            field: meta.name,
            filename: meta.filename || null,
            contentType: meta.contentType,
            buffer: Buffer.from(content)
          });
        }
      } else if (meta.name) {
        pushField(meta.name, content.toString('utf8'));
      }
    }
    cursor = next + delimiter.length;
  }

  return { fields, files };
}

/** 取某个字段（重复字段返回首个）。 */
export function firstField(fields, ...names) {
  for (const name of names) {
    const value = fields?.[name];
    if (value === undefined || value === null) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string') return first;
  }
  return undefined;
}

/** 取某个字段的全部值（重复字段返回数组）。 */
export function listField(fields, ...names) {
  for (const name of names) {
    const value = fields?.[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
    if (typeof value === 'string') return [value];
  }
  return [];
}

export default { parseMultipart, readBoundary, firstField, listField };
