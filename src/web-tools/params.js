/**
 * DeepSeek Search & Fetch 兼容端点的参数校验（v2.71）。
 *
 * 契约来源：`POST /v1/tools/search` / `POST /v1/tools/fetch`
 * （官方 DeepSeek 把这两个工具放在 `/v1/tools/*`）。这里只做参数形状与范围校验，
 * 不涉及任何上游语义；所有错误都走 OpenAI 风格 `{error:{message,type,code,param}}`。
 */
import { badRequest, OpenAIError } from '../openai/errors.js';

export const MAX_QUERY_CHARS = 128;
export const MAX_ORI_QUESTION_CHARS = 128;
export const MAX_COUNT = 50;
export const DEFAULT_COUNT = 10;
export const MAX_URL_CHARS = 8192;
export const MAX_LOCALIZATION_CHARS = 64;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireObjectBody(body) {
  if (!isPlainObject(body)) {
    throw badRequest('请求体必须是 JSON 对象', null, 'invalid_body');
  }
  return body;
}

/** 只有「未提供」才允许走默认值；`0` / `false` 一律按显式值校验。 */
function isAbsent(value) {
  return value === undefined || value === null || value === '';
}

/**
 * 解析 `/v1/tools/search` 请求体。
 * @param {Record<string, any>} body
 * @returns {{ query: string, count: number, oriQuestion: string|null, localization: string|null, needContent: boolean }}
 */
export function parseSearchParams(body) {
  const source = requireObjectBody(body);

  const rawQuery = source.query;
  if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
    throw badRequest(
      `"query" 必须是非空字符串（1-${MAX_QUERY_CHARS} 字符）`,
      'query',
      'invalid_query'
    );
  }
  const query = rawQuery.trim();
  if (query.length > MAX_QUERY_CHARS) {
    throw badRequest(
      `"query" 过长（最多 ${MAX_QUERY_CHARS} 字符，当前 ${query.length}）`,
      'query',
      'invalid_query'
    );
  }

  let count = DEFAULT_COUNT;
  if (!isAbsent(source.count)) {
    const value = typeof source.count === 'number' ? source.count : Number(String(source.count).trim());
    if (!Number.isInteger(value) || value < 1 || value > MAX_COUNT) {
      throw badRequest(
        `"count" 必须是 1-${MAX_COUNT} 之间的整数（默认 ${DEFAULT_COUNT}）`,
        'count',
        'invalid_count'
      );
    }
    count = value;
  }

  let oriQuestion = null;
  if (!isAbsent(source.ori_question)) {
    if (typeof source.ori_question !== 'string') {
      throw badRequest(
        `"ori_question" 必须是字符串（最多 ${MAX_ORI_QUESTION_CHARS} 字符）`,
        'ori_question',
        'invalid_ori_question'
      );
    }
    const trimmed = source.ori_question.trim();
    if (trimmed.length > MAX_ORI_QUESTION_CHARS) {
      throw badRequest(
        `"ori_question" 过长（最多 ${MAX_ORI_QUESTION_CHARS} 字符，当前 ${trimmed.length}）`,
        'ori_question',
        'invalid_ori_question'
      );
    }
    oriQuestion = trimmed || null;
  }

  // localization 在 duck.ai 后端无法真正生效：接受并忽略，但必须仍是字符串。
  let localization = null;
  if (!isAbsent(source.localization)) {
    if (typeof source.localization !== 'string') {
      throw badRequest(
        `"localization" 必须是字符串（最多 ${MAX_LOCALIZATION_CHARS} 字符）`,
        'localization',
        'invalid_localization'
      );
    }
    const trimmed = source.localization.trim();
    if (trimmed.length > MAX_LOCALIZATION_CHARS) {
      throw badRequest(
        `"localization" 过长（最多 ${MAX_LOCALIZATION_CHARS} 字符）`,
        'localization',
        'invalid_localization'
      );
    }
    localization = trimmed || null;
  }

  let needContent = false;
  if (!isAbsent(source.need_content)) {
    if (typeof source.need_content !== 'boolean') {
      throw badRequest(
        '"need_content" 必须是布尔值（true 抓取网页正文，false 默认不抓取）',
        'need_content',
        'invalid_need_content'
      );
    }
    needContent = source.need_content;
  }

  return { query, count, oriQuestion, localization, needContent };
}

/**
 * 解析并规范化 `/v1/tools/fetch` 的 URL。
 * 只做语法层校验；内网/私有地址拦截在 url-policy.js（需要 DNS 解析）里做。
 * @param {Record<string, any>} body
 * @returns {{ url: string }}
 */
export function parseFetchParams(body) {
  const source = requireObjectBody(body);
  const raw = source.url;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw badRequest('"url" 必须是非空的绝对 http(s) URL', 'url', 'invalid_url');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_URL_CHARS) {
    throw badRequest(`"url" 过长（最多 ${MAX_URL_CHARS} 字符）`, 'url', 'invalid_url');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('"url" 不是合法的绝对 URL', 'url', 'invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('"url" 只支持 http:// 或 https://', 'url', 'invalid_url');
  }
  if (parsed.username || parsed.password) {
    throw new OpenAIError('"url" 不能内嵌用户名或密码', {
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_url',
      param: 'url'
    });
  }
  // 片段不会发送给服务器，去掉可避免同一页面出现多个「不同」URL。
  parsed.hash = '';
  return { url: parsed.href };
}

export default { parseSearchParams, parseFetchParams };
