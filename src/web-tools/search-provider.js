/**
 * `/v1/tools/search` 的检索实现（v2.71）。
 *
 * duck.ai 没有独立的搜索 API，也没有 `/search` 端点。这里把 DeepSeek 的
 * search 语义映射到一次**无状态单轮 chat**：
 *   1. 用注入提示词要求模型必须联网检索给定 query；
 *   2. 从 `DuckClient.chat` 返回的 `sources`（上游 `citations`）取出真实命中的网页；
 *   3. 让模型在回复末尾额外输出一段 `{"summaries":[...]}` JSON，按 citation id 补齐
 *      DeepSeek 需要的 `summary` / `snippet`。
 *
 * 明确的能力边界（不伪造）：
 *   - duck.ai 的 citation 只有 title/url/domain/published，**没有** rerank 分数、
 *     authority、正文；因此 `rerank_score` / `authority` 一律省略而不是填 0；
 *   - `summary` 依赖模型生成的 JSON，解析失败时留空字符串；
 *   - `date` 只能取上游 `published`，没有就留空。
 *
 * 该模块**不写任何会话状态**（history / responses / conversation_state / PDF 全部不碰），
 * 每次调用都是独立的一轮上游请求。
 */
import { badRequest } from '../openai/errors.js';
import {
  TOOL_WEB_SEARCH,
  effectiveModelTools,
  isModelAvailable,
  getStaticCatalog,
  resolveModel
} from '../openai/models.js';
import { fetchDocument } from './fetch-document.js';

const SNIPPET_MAX_CHARS = 200;

function webSearchModelIds(config) {
  const catalog = getStaticCatalog();
  const ids = [];
  for (const entry of catalog) {
    if (!isModelAvailable(config, entry)) continue;
    const { enabled } = effectiveModelTools(config, entry);
    if (enabled.includes(TOOL_WEB_SEARCH)) ids.push(entry.id);
  }
  return ids;
}

/** 选出实际用于检索的模型；不支持 web_search / 不可用时给出可操作的中文错误。 */
export function resolveSearchModel(config) {
  const configured = config?.webTools?.searchModel || null;
  let resolved;
  try {
    resolved = resolveModel(config, configured || undefined, { param: 'model' });
  } catch (error) {
    // 付费模型未开启等策略错误原样抛出（403 语义不应被降级成 400）。
    if (error?.code !== 'model_not_found' && error?.code !== 'model_required') throw error;
    // 配错模型 id 时把可用清单换成「支持搜索」的清单，而不是全部模型。
    const available = webSearchModelIds(config);
    throw badRequest(
      `配置项 webTools.searchModel 指向的模型不可用${configured ? `（"${configured}"）` : ''}。` +
        `可用于搜索的模型：${available.join(', ') || '(无)'}`,
      'model',
      error?.code || 'model_not_found'
    );
  }

  const { enabled } = effectiveModelTools(config, resolved.model);
  if (!enabled.includes(TOOL_WEB_SEARCH)) {
    const available = webSearchModelIds(config);
    throw badRequest(
      `模型 "${resolved.id}" 不支持 web_search，无法用于 /v1/tools/search。` +
        `可用于搜索的模型：${available.join(', ') || '(无)'}`,
      'model',
      'model_not_supported'
    );
  }
  return resolved.id;
}

/** 让模型「必须联网检索」，并在末尾输出可解析的摘要 JSON。 */
export function buildSearchPrompt({ query, oriQuestion, count }) {
  const lines = [
    '你是一个联网检索引擎。请**必须调用 web search 工具**检索下面的查询，不要凭记忆或训练数据作答。',
    '',
    `检索查询：${query}`
  ];
  if (oriQuestion && oriQuestion !== query) {
    lines.push(`原始问题（用于消歧，不要原样再搜一遍）：${oriQuestion}`);
  }
  lines.push(
    '',
    `请检索并浏览至少 ${Math.min(count, 8)} 个不同来源的网页；优先权威站点与近期内容，忽略搜索结果页、导航页与广告。`,
    '',
    '输出要求：',
    '1. 先用不超过 120 字概述检索结论；',
    '2. 然后在**回复的最后**输出一个 ```json 代码块，格式严格为：',
    '```json',
    '{"summaries": [{"id": <引用编号，整数>, "summary": "<该来源 1-2 句中文摘要>"}]}',
    '```',
    '3. summaries 必须覆盖你实际引用到的每个来源，id 用正文里的引用编号；没有引用的来源不要编造。',
    '4. 除该 JSON 代码块外不要输出其它 JSON。'
  );
  return lines.join('\n');
}

/**
 * 从模型回复里提取 `{"summaries":[...]}`。
 * 取**最后一个**合法 JSON 代码块（提示词要求放在末尾），失败返回空 Map（不猜）。
 */
export function extractSummaries(text) {
  const result = new Map();
  const source = typeof text === 'string' ? text : '';
  if (!source) return result;

  // 候选 1：```json 代码块（提示词要求的形态）。
  const blocks = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(source)) !== null) blocks.push(match[1]);

  // 候选 2：裸 JSON（模型可能省略代码块标记）——从最后一个 `{"summaries"` 开始做括号配平。
  if (!blocks.length) {
    const markerRe = /\{\s*"summaries"\s*:/g;
    const starts = [];
    while ((match = markerRe.exec(source)) !== null) starts.push(match.index);
    for (let index = starts.length - 1; index >= 0; index -= 1) {
      const sliced = sliceBalancedObject(source, starts[index]);
      if (sliced) blocks.push(sliced);
    }
  }

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    let parsed;
    try {
      parsed = JSON.parse(String(blocks[index]).trim());
    } catch {
      continue;
    }
    const list = Array.isArray(parsed?.summaries) ? parsed.summaries : null;
    if (!list) continue;
    for (const item of list) {
      const id = item?.id;
      const summary = typeof item?.summary === 'string' ? item.summary.trim() : '';
      if (summary && (typeof id === 'number' || typeof id === 'string')) {
        result.set(String(id), summary);
      }
    }
    break;
  }
  return result;
}

/** 从 `start` 处的 `{` 起做括号配平（跳过字符串里的括号）；不完整返回 null。 */
function sliceBalancedObject(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function toIsoDate(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? text.slice(0, 40) : date.toISOString().slice(0, 10);
}

/** 只接受 http(s) 的 URL；上游偶发返回 javascript:/data: 之类的脏值。 */
function safeHttpUrl(value) {
  try {
    const parsed = new URL(String(value));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 重排来源：**被模型正文实际引用的放前面**（保持引用出现顺序），其余按上游顺序补齐。
 *
 * 上游 `citations` 常返回远超 `count` 的候选（实测一次查询给出 10+ 条，模型只引用其中 5 条）。
 * 若直接取上游前 N 条，被引用的条目会被截掉，`summary` 全部落空——这是实测发现的真实缺陷。
 */
export function orderSourcesForResults(sources, citations) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
  const cited = Array.isArray(citations) ? citations.filter(Boolean) : [];
  const keyOf = (item) => String(item?.url || item?.link || '');
  const ordered = [];
  const seen = new Set();
  const push = (item) => {
    const key = keyOf(item);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(item);
  };
  for (const item of cited) push(item);
  for (const item of list) push(item);
  return ordered;
}

/**
 * `sources` → DeepSeek `results[]`。
 * 去重按规范化 URL，保持传入顺序（调用方应先用 `orderSourcesForResults` 排序），再按 count 截断。
 */
export function mapSourcesToResults(sources, { count, summaries }) {
  const seen = new Set();
  const results = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source) continue;
    const url = safeHttpUrl(source.url || source.link);
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const summary = summaries?.get(String(source.id)) || '';
    const rawSnippet = typeof source.snippet === 'string' ? source.snippet.trim() : '';
    const siteName = source.siteName || source.site_name || source.domain || null;

    results.push({
      id: results.length + 1,
      title: String(source.title || source.site || siteName || url).trim(),
      url,
      site_name: siteName,
      date: toIsoDate(source.published ?? source.date),
      summary,
      snippet: rawSnippet || (summary ? summary.slice(0, SNIPPET_MAX_CHARS) : ''),
      content: ''
    });
    if (results.length >= count) break;
  }
  return results;
}

/** 以固定并发度跑 `worker`，保持输入顺序返回结果（单条失败由 worker 自己兜住）。 */
async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length || 1));
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 执行一次检索。
 *
 * @param {Record<string, any>} ctx 请求上下文（需要 config / callUpstream / duck / signal）
 * @param {{ query: string, count: number, oriQuestion: string|null, needContent: boolean }} params
 * @param {{ fetchImpl?: Function, lookup?: Function }} [deps]
 * @returns {Promise<{ results: Array<Record<string, any>>, model: string, answer: string }>}
 */
export async function runDuckSearch(ctx, params, deps = {}) {
  const config = ctx.config || {};
  if (config.tools?.webSearch === false) {
    throw badRequest('本网关已关闭 web_search（tools.webSearch=false），/v1/tools/search 不可用', 'tools', 'tool_disabled');
  }

  const model = resolveSearchModel(config);
  const prompt = buildSearchPrompt(params);

  const result = await ctx.callUpstream(
    (runtime) =>
      (runtime?.client || ctx.duck).chat(
        {
          model,
          messages: [{ role: 'user', content: prompt }],
          // v2.71：显式启用上游 web_search —— duck/index.js 会把它注入 metadata.toolChoice.WebSearch。
          // 提示词仍保留，用来约束输出格式（摘要 JSON）与结果质量。
          webSearch: true,
          reasoningEffort: 'none',
          approxLocation: false,
          signal: ctx.signal
        },
        {
          onUpstreamAccepted: () => ctx.markJsonKeepaliveAccepted?.()
        }
      ),
    { model }
  );

  const summaries = extractSummaries(result?.content || '');
  const orderedSources = orderSourcesForResults(result?.sources, result?.citations);
  const results = mapSourcesToResults(orderedSources, { count: params.count, summaries });

  if (params.needContent && results.length) {
    const settings = config.webTools || {};
    const fetchImpl =
      typeof deps.fetchImpl === 'function'
        ? deps.fetchImpl
        : ctx.proxy
          ? (target, init) => ctx.proxy.fetch(target, init)
          : globalThis.fetch;
    await runWithConcurrency(results, Number(settings.contentConcurrency) || 3, async (entry) => {
      try {
        const document = await fetchDocument({
          url: entry.url,
          fetchImpl,
          signal: ctx.signal,
          config,
          ...(deps.lookup ? { lookup: deps.lookup } : {})
        });
        entry.content = document.content;
        if (!entry.title || entry.title === entry.url) entry.title = document.title || entry.title;
        entry.content_truncated = document.truncated === true;
      } catch (error) {
        // 单条失败不毁掉整个检索：留空正文并标注原因（不伪造内容）。
        entry.content = '';
        entry.fetch_error = error?.code || 'fetch_failed';
      }
    });
  }

  return {
    results,
    model,
    answer: String(result?.content || '').trim()
  };
}

export default {
  runDuckSearch,
  buildSearchPrompt,
  extractSummaries,
  mapSourcesToResults,
  orderSourcesForResults,
  resolveSearchModel
};
