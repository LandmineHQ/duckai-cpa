/**
 * 第二段实测：验证 `/v1/tools/search` 的核心链路（不启动网关、不触碰任何密钥）。
 *
 * 直接调用 src/web-tools/search-provider.js 的 runDuckSearch，用一个最小 ctx
 * （callUpstream 直接转发到 DuckClient），验证：
 *   1. 提示词能否让模型在末尾输出可解析的 {"summaries":[...]}；
 *   2. citations → DeepSeek results[] 的字段映射在真实数据上是否正确；
 *   3. need_content=true 时本地抓取真实网页是否可用。
 *
 * 用法：node scripts/probe-tools-search.mjs
 */
import { DuckClient } from '../src/duck/index.js';
import { runDuckSearch } from '../src/web-tools/search-provider.js';
import { fetchDocument } from '../src/web-tools/fetch-document.js';
import { parseSearchParams } from '../src/web-tools/params.js';

const MODEL = process.env.PROBE_MODEL || 'gpt-6-luna';
const PROXY_URL = process.env.PROBE_PROXY || 'http://127.0.0.1:10808';
const proxyUrl = new URL(PROXY_URL);

const config = {
  tools: { webSearch: true },
  duck: { defaultModel: MODEL, allowPaidModels: false },
  models: { tools: { perModel: {} } },
  webTools: {
    searchModel: null,
    timeoutMs: 30000,
    maxBytes: 2097152,
    maxContentChars: 120000,
    maxRedirects: 5,
    contentConcurrency: 3,
    allowPrivateNetwork: false
  }
};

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
    maxRetries: 0,
    retryBaseDelayMs: 0,
    rateLimitCooldownMs: 60000,
    rateLimitWaitMs: 1000
  }
});

/** 最小 ctx：只实现 runDuckSearch 用到的接口。 */
function makeCtx() {
  return {
    config,
    duck: client,
    proxy: null,
    signal: undefined,
    markJsonKeepaliveAccepted() {},
    async callUpstream(task) {
      return task({ client });
    }
  };
}

async function main() {
  await client.init();
  console.log('[probe2] init ok, model=' + MODEL + ', proxy=' + PROXY_URL);

  const params = parseSearchParams({
    query: 'Vue 3.5 主要新特性',
    count: 5,
    need_content: false
  });
  console.log('[probe2] 解析后的参数 =', JSON.stringify(params));

  const started = Date.now();
  const { results, model, answer } = await runDuckSearch(makeCtx(), params);
  console.log(`[probe2] runDuckSearch 耗时 ${Date.now() - started}ms, model=${model}`);
  console.log('[probe2] 模型回复长度 =', answer.length);

  console.log('\n[probe2] === results（need_content=false） ===');
  console.log('条数 =', results.length);
  for (const item of results) {
    console.log(
      JSON.stringify({
        id: item.id,
        title: item.title,
        url: item.url,
        site_name: item.site_name,
        date: item.date,
        summary: item.summary ? item.summary.slice(0, 80) : '',
        snippet: item.snippet ? item.snippet.slice(0, 80) : '',
        content: item.content
      })
    );
  }
  const filled = results.filter((r) => r.summary).length;
  console.log(`\n[probe2] summary 填充率 = ${filled}/${results.length}`);
  console.log('[probe2] 回复末尾 400 字（看是否真的输出了 JSON）:\n' + answer.slice(-400));

  if (!results.length) {
    console.log('\n[probe2] 没有 results，跳过 need_content 测试');
    return;
  }

  // need_content —— 直接对上面已拿到的 results 调 fetchDocument，
  // 不再跑第二次 runDuckSearch（避免多消耗一次上游额度）。
  console.log('\n[probe2] === 本地抓取这些 results（模拟 need_content=true） ===');
  await runWithConcurrencyLocal(results, 3, async (item) => {
    try {
      const document = await fetchDocument({
        url: item.url,
        fetchImpl: globalThis.fetch,
        config
      });
      console.log(
        JSON.stringify({
          id: item.id,
          url: item.url,
          contentChars: (document.content || '').length,
          truncated: document.truncated === true,
          title: document.title,
          preview: (document.content || '').slice(0, 100).replace(/\s+/g, ' ')
        })
      );
    } catch (error) {
      console.log(JSON.stringify({ id: item.id, url: item.url, fetch_error: error?.code || error.message }));
    }
  });
}

/** 与 search-provider 内部同构的并发工具（探针自用，不依赖模块私有函数）。 */
async function runWithConcurrencyLocal(items, limit, worker) {
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        await worker(items[index], index);
      }
    })
  );
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[probe2] FAILED:', error.message);
    console.error('  code=', error.code, 'status=', error.status, 'type=', error.type);
    if (error.reason) console.error('  reason=', error.reason);
    if (error.body) console.error('  body=', String(error.body).slice(0, 600));
    process.exit(1);
  });
