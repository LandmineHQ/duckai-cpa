/**
 * DeepSeek 兼容的 Search & Fetch 端点（v2.71）。
 *
 *   POST /v1/tools/search  { query, count?, ori_question?, localization?, need_content? }
 *   POST /v1/tools/fetch   { url }
 *
 * Search 借用一次 duck.ai 单轮 chat（提示词 + citations）拿到真实命中的网页；
 * Fetch 完全由网关本地抓取（`fetchDocument`），不请求上游。
 *
 * 两个端点都是**无状态**的：不写 history / responses / conversation_state / PDF，
 * 也不注入工具协议。参数校验必须发生在 `beginJsonKeepalive()` 之前，否则 4xx
 * 会退化成「200 + 错误 JSON」。
 */
import { parseFetchParams, parseSearchParams } from './params.js';
import { runDuckSearch } from './search-provider.js';
import { fetchDocument } from './fetch-document.js';

/** Fetch 默认走代理（与其它上游请求一致的出网策略），无代理时直连。 */
function resolveFetchImpl(ctx) {
  if (ctx.proxy && typeof ctx.proxy.fetch === 'function') {
    return (target, init) => ctx.proxy.fetch(target, init);
  }
  return globalThis.fetch;
}

export async function handleSearch(ctx) {
  ctx.log.source = 'v1-tools';
  ctx.log.kind = 'upstream';
  ctx.log.endpoint = 'POST /v1/tools/search';

  const params = parseSearchParams(ctx.body);
  ctx.log.promptChars = params.query.length;

  ctx.beginJsonKeepalive?.({ 'Cache-Control': 'no-store' });
  const { results, model } = await runDuckSearch(ctx, params);
  ctx.log.model = model;
  ctx.json(200, { results });
}

export async function handleFetch(ctx) {
  ctx.log.source = 'v1-tools';
  ctx.log.kind = 'upstream';
  ctx.log.endpoint = 'POST /v1/tools/fetch';

  const params = parseFetchParams(ctx.body);

  ctx.beginJsonKeepalive?.({ 'Cache-Control': 'no-store' });
  const document = await fetchDocument({
    url: params.url,
    fetchImpl: resolveFetchImpl(ctx),
    signal: ctx.signal,
    config: ctx.config
  });
  ctx.json(200, {
    title: document.title,
    content: document.content,
    truncated: document.truncated,
    url: document.finalUrl,
    content_type: document.contentType
  });
}

export default { handleSearch, handleFetch };
