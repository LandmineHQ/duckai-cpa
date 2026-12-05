/**
 * `/v1/tools/fetch` 的本地抓取实现（v2.71）。
 *
 * 该端点**不访问 duck.ai**：完全由网关按给定 URL 取回页面并转成 Markdown。
 * 因为发起点在内网，这里必须逐跳做 SSRF 校验（url-policy.js）并限制体积/超时。
 *
 * 契约（响应体）：`{ title, content, truncated, finalUrl, contentType }`
 *   - title 缺失时回落 URL 主机名；
 *   - content 为 Readability + Turndown 生成的 Markdown，超长按 maxContentChars 截断；
 *   - truncated 明确标注是否发生截断，不静默丢内容。
 */
import { OpenAIError } from '../openai/errors.js';
import { assertUrlAllowed } from './url-policy.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'text/x-markdown']);

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

function fetchError(message, { status = 502, code = 'fetch_failed', headers = null, detail = null } = {}) {
  return new OpenAIError(message, {
    status,
    type: status === 504 ? 'upstream_timeout' : status === 422 ? 'invalid_request_error' : 'upstream_error',
    code,
    param: 'url',
    ...(headers ? { headers } : {}),
    ...(detail ? { detail } : {})
  });
}

/** `text/html; charset=gbk` → `{ mime: 'text/html', charset: 'gbk' }` */
function parseContentType(raw) {
  const value = String(raw || '').trim();
  if (!value) return { mime: '', charset: null };
  const [mime, ...params] = value.split(';');
  let charset = null;
  for (const param of params) {
    const match = /^\s*charset\s*=\s*"?([^";]+)"?\s*$/i.exec(param);
    if (match) charset = match[1].trim().toLowerCase();
  }
  return { mime: mime.trim().toLowerCase(), charset };
}

/** 从 HTML 开头的字节里嗅探 `<meta charset>`（用于 header 未声明时）。 */
function sniffMetaCharset(buffer) {
  const head = buffer.subarray(0, 4096).toString('latin1');
  const direct = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  if (direct) return direct[1].toLowerCase();
  const httpEquiv = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
  if (httpEquiv) return httpEquiv[1].toLowerCase();
  return null;
}

function decodeBody(buffer, charset) {
  const candidates = [charset, 'utf-8'].filter(Boolean);
  for (const label of candidates) {
    try {
      return new TextDecoder(label, { fatal: false }).decode(buffer);
    } catch {
      // 未知 charset 标签 → 继续试下一个
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

/** 流式读取并限制总字节数；超限抛 413（不静默截断正文）。 */
async function readBodyWithLimit(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch?.(() => {});
    throw fetchError(`目标页面超过 ${maxBytes} 字节上限（Content-Length: ${declared}）`, {
      status: 413,
      code: 'response_too_large'
    });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw fetchError(`目标页面超过 ${maxBytes} 字节上限`, { status: 413, code: 'response_too_large' });
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      throw fetchError(`目标页面超过 ${maxBytes} 字节上限`, { status: 413, code: 'response_too_large' });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * HTML → Markdown。Readability 抽正文，失败时回退 `document.body`（不返回空内容）。
 */
async function htmlToMarkdown(html, finalUrl) {
  const [{ JSDOM, VirtualConsole }, { Readability }, turndownModule] = await Promise.all([
    import('jsdom'),
    import('@mozilla/readability'),
    import('turndown')
  ]);
  const TurndownService = turndownModule.default || turndownModule;
  const virtualConsole = new VirtualConsole(); // 不转发页面里的 console 噪音
  const dom = new JSDOM(html, {
    url: finalUrl,
    // runScripts 默认不执行脚本；不配置 resources 即不加载任何外部资源。
    virtualConsole
  });
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  turndown.remove(['script', 'style', 'noscript', 'iframe']);

  let title = '';
  let articleHtml = '';
  try {
    const article = new Readability(dom.window.document).parse();
    if (article) {
      title = typeof article.title === 'string' ? article.title.trim() : '';
      articleHtml = typeof article.content === 'string' ? article.content : '';
    }
  } catch {
    // Readability 对畸形页面可能抛错；回退 body
  }

  if (!articleHtml) {
    const body = dom.window.document.body;
    if (!body) return { title: dom.window.document.title || '', content: '' };
    const docTitle = dom.window.document.title || '';
    title = title || docTitle;
    articleHtml = body.innerHTML || '';
  }

  let content = '';
  try {
    content = turndown.turndown(articleHtml);
  } catch {
    content = dom.window.document.body?.textContent || '';
  }
  dom.window.close();
  return { title: String(title || '').trim(), content: String(content || '').trim() };
}

/**
 * 抓取并转换一个 URL。
 *
 * @param {{
 *   url: string,
 *   fetchImpl: Function,
 *   signal?: AbortSignal,
 *   config: Record<string, any>,
 *   lookup?: Function,
 *   userAgent?: string
 * }} options
 * @returns {Promise<{ title: string, content: string, truncated: boolean, finalUrl: string, contentType: string }>}
 */
export async function fetchDocument({ url, fetchImpl, signal, config, lookup, userAgent }) {
  const settings = config?.webTools || {};
  const timeoutMs = Number.isFinite(Number(settings.timeoutMs)) ? Number(settings.timeoutMs) : 30000;
  const maxBytes = Number.isFinite(Number(settings.maxBytes)) ? Number(settings.maxBytes) : 2097152;
  const maxContentChars = Number.isFinite(Number(settings.maxContentChars))
    ? Number(settings.maxContentChars)
    : 120000;
  const maxRedirects = Number.isFinite(Number(settings.maxRedirects)) ? Number(settings.maxRedirects) : 5;
  const allowPrivateNetwork = settings.allowPrivateNetwork === true;

  if (typeof fetchImpl !== 'function') throw fetchError('网关未配置可用的抓取实现');

  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  /**
   * 把读取阶段的异常统一成 504 / 原样抛出。
   *
   * `AbortSignal.timeout()` 拒绝时抛的是 `TimeoutError`（DOMException code 23），
   * 不是 `AbortError`，所以 `openai/errors.js` 的 `isAbortError` 认不出它——
   * 不包这一层，读体超时会以非 OpenAIError 逃逸，客户端看到 500 而不是 504。
   */
  const mapReadFailure = (error) => {
    if (signal?.aborted) return error; // 客户端断开 → 交给 server 层记 499
    if (timeoutSignal.aborted) {
      return fetchError(`抓取超时（${timeoutMs}ms）`, { status: 504, code: 'fetch_timeout' });
    }
    return fetchError(`读取响应体失败：${error?.message || String(error)}`, {
      code: 'fetch_failed',
      detail: error?.code ?? error?.name ?? null
    });
  };

  let current = await assertUrlAllowed(url, { allowPrivateNetwork, lookup });
  let response = null;

  for (let hop = 0; ; hop += 1) {
    try {
      response = await fetchImpl(current.href, {
        method: 'GET',
        redirect: 'manual',
        signal: combined,
        headers: {
          'user-agent': userAgent || DEFAULT_USER_AGENT,
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
        }
      });
    } catch (error) {
      if (signal?.aborted) throw error; // 客户端断开 → 交给 server 层记 499
      if (timeoutSignal.aborted) {
        throw fetchError(`抓取超时（${timeoutMs}ms）`, { status: 504, code: 'fetch_timeout' });
      }
      throw fetchError(`抓取失败：${error?.message || String(error)}`, {
        code: 'fetch_failed',
        detail: error?.code || null
      });
    }

    const status = Number(response?.status) || 0;
    if (REDIRECT_STATUSES.has(status)) {
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch?.(() => {});
      if (!location) {
        throw fetchError(`目标返回 ${status} 但没有 Location 头`, { code: 'upstream_fetch_failed' });
      }
      if (hop >= maxRedirects) {
        throw fetchError(`重定向次数超过上限（${maxRedirects}）`, { code: 'too_many_redirects' });
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw fetchError(`重定向 Location 不是合法 URL：${location}`, { code: 'upstream_fetch_failed' });
      }
      current = await assertUrlAllowed(next, { allowPrivateNetwork, lookup });
      continue;
    }
    break;
  }

  const status = Number(response?.status) || 0;
  if (status === 429) {
    const retryAfter = response.headers.get('retry-after');
    throw fetchError('目标站点限流（429）', {
      status: 429,
      code: 'upstream_rate_limited',
      ...(retryAfter ? { headers: { 'Retry-After': String(retryAfter) } } : {})
    });
  }
  if (status < 200 || status >= 300) {
    await response.body?.cancel?.().catch?.(() => {});
    throw fetchError(`目标站点返回 HTTP ${status}`, {
      code: 'upstream_fetch_failed',
      detail: `status_${status}`
    });
  }

  const { mime, charset: declaredCharset } = parseContentType(response.headers.get('content-type'));
  let buffer;
  try {
    buffer = await readBodyWithLimit(response, maxBytes);
  } catch (error) {
    // 413 等已是结构化错误，原样抛；只有底层读取/超时异常才需要重映射。
    if (error instanceof OpenAIError) throw error;
    throw mapReadFailure(error);
  }
  const sniffed = HTML_TYPES.has(mime) || !mime ? sniffMetaCharset(buffer) : null;
  const text = decodeBody(buffer, declaredCharset || sniffed);

  let title = '';
  let content = '';
  if (HTML_TYPES.has(mime) || (!mime && /<html[\s>]/i.test(text.slice(0, 2048)))) {
    const converted = await htmlToMarkdown(text, current.href);
    title = converted.title;
    content = converted.content;
  } else if (TEXT_TYPES.has(mime) || !mime) {
    content = text.trim();
  } else {
    throw fetchError(`不支持的内容类型：${mime || '(未声明)'}（仅支持 HTML / 纯文本 / Markdown）`, {
      status: 422,
      code: 'unsupported_content',
      detail: mime || null
    });
  }

  let truncated = false;
  if (content.length > maxContentChars) {
    content = content.slice(0, maxContentChars);
    truncated = true;
  }

  return {
    title: title || current.hostname,
    content,
    truncated,
    finalUrl: current.href,
    contentType: mime || 'text/plain'
  };
}

export default { fetchDocument, DEFAULT_USER_AGENT };
