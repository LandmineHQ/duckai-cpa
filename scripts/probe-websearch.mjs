/**
 * 最小实测探针：验证 `metadata.toolChoice.WebSearch` 的形状是否被真实上游接受。
 *
 * 只用 1 次上游请求（省额度），非天气问题（避免触发 LocationPrompt 审批续传）。
 * 打印：注入的 toolChoice、tool-call/tool-result 事件、citations 字段形状。
 *
 * 用法：node scripts/probe-websearch.mjs
 *
 * 红线：_fetch 包装只解析 body 里的 metadata，绝不打印 headers / token / durableStream。
 */
import { DuckClient } from '../src/duck/index.js';

const MODEL = process.env.PROBE_MODEL || 'gpt-6-luna';

// 本机直连出口所在地区被 duck.ai 拒绝（451 ERR_COUNTRY_NOT_SUPPORTED），
// 必须走代理（环境里 HTTP_PROXY/HTTPS_PROXY 指向 127.0.0.1:10808，但 Node fetch 不读 env）。
const PROXY_URL = process.env.PROBE_PROXY || 'http://127.0.0.1:10808';
const proxyUrl = new URL(PROXY_URL);

const client = new DuckClient({
  baseUrl: 'https://duck.ai',
  defaultModel: MODEL,
  timeoutMs: 180000,
  strictInit: false,
  proxy: {
    enabled: true,
    type: proxyUrl.protocol.replace(':', '') === 'https' ? 'https' : 'http',
    host: proxyUrl.hostname,
    port: Number(proxyUrl.port) || 8080,
    username: proxyUrl.username || '',
    password: proxyUrl.password || '',
    noProxy: ['127.0.0.1', 'localhost']
  },
  humanize: {
    minDelayMs: 0,
    maxDelayMs: 0,
    minIntervalMs: 0,
    concurrency: 1,
    // 形状错误时不要自动重试，避免浪费额度
    maxRetries: 0,
    retryBaseDelayMs: 0,
    rateLimitCooldownMs: 60000,
    rateLimitWaitMs: 1000
  }
});

async function main() {
  await client.init();
  console.log('[probe] init ok, model=' + MODEL + ', proxy=' + PROXY_URL);

  // 记录真实请求体里的 toolChoice 形状（不碰 headers）。
  const originalFetch = client._fetch;
  client._fetch = async (url, init = {}) => {
    if (String(url).includes('/duckchat/v1/chat') && init.body) {
      try {
        const body = JSON.parse(init.body);
        console.log('[probe] 实际发出 metadata =', JSON.stringify(body.metadata ?? null));
        console.log('[probe] canUseTools =', body.canUseTools);
      } catch {
        /* ignore */
      }
    }
    return originalFetch(url, init);
  };

  const toolCalls = [];
  const toolResults = [];
  let streamedSources = [];

  const result = await client.chat(
    {
      model: MODEL,
      webSearch: true,
      messages: [
        { role: 'user', content: 'Vue 3.5 版本的主要新特性是什么？请联网检索后简要回答。' }
      ]
    },
    {
      onToolCall: (call) => toolCalls.push(call),
      onToolResult: (r) => toolResults.push(r),
      onSearchResults: (list) => {
        streamedSources = list;
      }
    }
  );

  const sources = result.sources || [];
  console.log('\n[probe] === 结果 ===');
  console.log('toolCalls =', toolCalls.length, JSON.stringify(toolCalls.map((c) => c.name ?? c.toolName)));
  console.log('toolResults =', toolResults.length);
  console.log('onSearchResults 流式回调 =', streamedSources.length);
  console.log('result.sources =', sources.length);
  console.log('result.citations =', (result.citations || []).length);
  if (sources.length) {
    console.log('citation[0] 完整字段:\n' + JSON.stringify(sources[0], null, 2));
    if (sources.length > 1) {
      console.log('citation[1] 完整字段:\n' + JSON.stringify(sources[1], null, 2));
    }
    const withPublished = sources.filter((s) => s.published != null).length;
    const withSiteName = sources.filter((s) => s.siteName).length;
    const withSnippet = sources.filter((s) => s.snippet).length;
    console.log(
      `字段填充率: published=${withPublished}/${sources.length} siteName=${withSiteName}/${sources.length} snippet=${withSnippet}/${sources.length}`
    );
  }
  console.log('正文长度 =', (result.content || '').length);
  console.log('cleanContent 前 200 字:', (result.cleanContent || result.content || '').slice(0, 200));
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[probe] FAILED:', error.message);
    console.error('  code=', error.code, 'status=', error.status, 'type=', error.type);
    if (error.upstreamType) console.error('  upstreamType=', error.upstreamType);
    if (error.reason) console.error('  reason=', error.reason);
    if (error.body) console.error('  body=', String(error.body).slice(0, 600));
    process.exit(1);
  });
