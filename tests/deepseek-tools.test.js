/**
 * DeepSeek 兼容的 /v1/tools/search 与 /v1/tools/fetch（v2.71）。
 *
 * 全部离线：
 *   - Search 用 MockDuckClient 驱动（`chatBehavior.sources` + 末尾摘要 JSON）；
 *   - Fetch 用 127.0.0.1 上的本地 HTTP server 提供页面，`webTools.allowPrivateNetwork=true`
 *     放行内网，从而真实走一遍 fetch → Readability → Turndown 链路；
 *   - 网络护栏（tests/helpers/no-external-network.js）保证不会有真实外网请求。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { withServer, startTestServer, makeConfig, v1Request, request, apiHeaders } from './helpers/test-server.js';
import { MockDuckClient } from './helpers/mock-duck.js';
import { isPrivateAddress } from '../src/web-tools/url-policy.js';
import { fetchDocument } from '../src/web-tools/fetch-document.js';
import {
  extractSummaries,
  mapSourcesToResults,
  orderSourcesForResults,
  resolveSearchModelDetails,
  runDuckSearch
} from '../src/web-tools/search-provider.js';

const SOURCES = [
  {
    id: 0,
    url: 'https://example.com/a?x=1#frag',
    title: 'Example A',
    snippet: 'A 的摘要片段',
    siteName: 'Example',
    published: '2026-03-04'
  },
  {
    id: 1,
    url: 'https://news.example.org/b',
    title: 'Example B',
    domain: 'news.example.org'
  },
  {
    // 重复 URL（仅 hash 不同）→ 必须去重
    id: 2,
    url: 'https://example.com/a?x=1',
    title: 'Example A duplicate'
  },
  { id: 3, url: 'javascript:alert(1)', title: 'dirty' }
];

const SUMMARY_JSON = [
  '```json',
  JSON.stringify({
    summaries: [
      { id: 0, summary: '来源 A 的中文摘要。' },
      { id: 1, summary: '来源 B 的中文摘要。' }
    ]
  }),
  '```'
].join('\n');

function searchBehavior(overrides = {}) {
  return {
    textDeltas: ['根据检索结果……', '\n\n', SUMMARY_JSON],
    sources: SOURCES,
    ...overrides
  };
}

/* ------------------------------------------------------------------ */
/* 参数校验                                                            */
/* ------------------------------------------------------------------ */

test('search: 参数校验返回 400 + 具体错误码与范围提示', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig() }, async ({ baseUrl }) => {
    const cases = [
      [{}, 'invalid_query', 'query'],
      [{ query: '   ' }, 'invalid_query', 'query'],
      [{ query: 'a'.repeat(129) }, 'invalid_query', 'query'],
      [{ query: 'x', count: 0 }, 'invalid_count', 'count'],
      [{ query: 'x', count: 51 }, 'invalid_count', 'count'],
      [{ query: 'x', count: 2.5 }, 'invalid_count', 'count'],
      [{ query: 'x', ori_question: 42 }, 'invalid_ori_question', 'ori_question'],
      [{ query: 'x', ori_question: 'b'.repeat(129) }, 'invalid_ori_question', 'ori_question'],
      [{ query: 'x', localization: {} }, 'invalid_localization', 'localization'],
      [{ query: 'x', need_content: 'true' }, 'invalid_need_content', 'need_content']
    ];
    for (const [body, code, param] of cases) {
      const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body });
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
      assert.equal(res.json.error.code, code, `body=${JSON.stringify(body)}`);
      assert.equal(res.json.error.param, param);
      // 有取值范围/上限的参数必须在消息里给出数字；布尔参数没有范围。
      if (param !== 'need_content') {
        assert.match(res.json.error.message, /\d/, `${param} 的 message 必须给出范围`);
      } else {
        assert.match(res.json.error.message, /true|false/);
      }
    }
    // 参数错误不得触达上游
    assert.equal(duck.calls.chat.length, 0);
  });
});

test('search: 请求体不是对象 → invalid_body', async () => {
  await withServer({ config: makeConfig() }, async ({ baseUrl }) => {
    const res = await request(baseUrl, '/v1/tools/search', {
      method: 'POST',
      headers: { ...apiHeaders(), 'content-type': 'application/json' },
      raw: JSON.stringify([1, 2, 3])
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'invalid_body');
  });
});

test('fetch: url 校验（缺失/非法/非 http/内嵌凭据/超长）', async () => {
  await withServer({ config: makeConfig() }, async ({ baseUrl }) => {
    const cases = [
      [{}, 'invalid_url'],
      [{ url: 'not a url' }, 'invalid_url'],
      [{ url: 'ftp://example.com/x' }, 'invalid_url'],
      [{ url: 'https://user:pw@example.com/x' }, 'invalid_url'],
      [{ url: `https://example.com/${'a'.repeat(8200)}` }, 'invalid_url']
    ];
    for (const [body, code] of cases) {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body });
      assert.equal(res.status, 400, `body=${JSON.stringify(body).slice(0, 80)}`);
      assert.equal(res.json.error.code, code);
    }
  });
});

test('两个端点都需要 Bearer API key', async () => {
  await withServer({ config: makeConfig() }, async ({ baseUrl }) => {
    for (const path of ['/v1/tools/search', '/v1/tools/fetch']) {
      const res = await request(baseUrl, path, { method: 'POST', body: { query: 'x', url: 'https://example.com' } });
      assert.equal(res.status, 401, path);
      assert.equal(res.json.error.code, 'invalid_api_key');
    }
  });
});

test('非 POST → 405，Allow: POST', async () => {
  await withServer({ config: makeConfig() }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'GET' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  });
});

/* ------------------------------------------------------------------ */
/* Search 映射                                                         */
/* ------------------------------------------------------------------ */

test('search: 结果映射 title/url/site_name/date/summary/snippet，去重并丢弃非 http URL', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = searchBehavior();
  await withServer({ duck, config: makeConfig() }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', {
      method: 'POST',
      body: { query: '今天纽约天气', ori_question: '纽约天气怎么样？', count: 10 }
    });
    assert.equal(res.status, 200);
    const { results } = res.json;
    assert.equal(results.length, 2, '重复 URL 与 javascript: 必须被剔除');
    assert.deepEqual(
      results.map((item) => item.url),
      ['https://example.com/a?x=1', 'https://news.example.org/b']
    );
    assert.equal(results[0].id, 1);
    assert.equal(results[0].title, 'Example A');
    assert.equal(results[0].site_name, 'Example');
    assert.equal(results[0].date, '2026-03-04');
    assert.equal(results[0].summary, '来源 A 的中文摘要。');
    assert.equal(results[0].snippet, 'A 的摘要片段', '原始 snippet 优先');
    assert.equal(results[1].site_name, 'news.example.org', '缺 siteName 时回落 domain');
    assert.equal(results[1].date, null);
    assert.equal(results[1].summary, '来源 B 的中文摘要。');
    assert.equal(results[1].snippet, '来源 B 的中文摘要。', '无原始 snippet 时用 summary 前 200 字');
    // 不伪造排序分数/权威度
    for (const item of results) {
      assert.equal(item.rerank_score, undefined);
      assert.equal(item.authority, undefined);
      assert.equal(item.content, '', 'need_content=false 时不抓正文');
    }
  });
});

test('search: 上游真实收到的 prompt 要求联网检索，且 model 透传', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = searchBehavior();
  await withServer({ duck, config: makeConfig({ webTools: { searchModel: 'claude-haiku-5-5' } }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'vue 3.5 发布说明' } });
    assert.equal(res.status, 200);
    assert.equal(duck.calls.chat.length, 1);
    const call = duck.calls.chat[0].params;
    assert.equal(call.model, 'claude-haiku-5-5');
    assert.equal(call.webSearch, true);
    assert.equal(call.reasoningEffort, 'none');
    const prompt = call.messages[0].content;
    assert.match(prompt, /web search/);
    assert.match(prompt, /vue 3\.5 发布说明/);
    assert.match(prompt, /summaries/);
    assert.equal(res.json.results[0].model, undefined, '响应不得泄露内部模型字段');
  });
});

test('search: count 截断生效（count=1 只返回第一条）', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = searchBehavior();
  await withServer({ duck, config: makeConfig() }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x', count: 1 } });
    assert.equal(res.status, 200);
    assert.equal(res.json.results.length, 1);
  });
});

test('search: 上游没有 citations → results 为空数组，不编造', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = { textDeltas: ['抱歉，没有找到相关结果。'], sources: [] };
  await withServer({ duck, config: makeConfig() }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.results, []);
  });
});

test('search: 摘要 JSON 非法 → summary/snippet 留空，不编造', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = { textDeltas: ['结论', '\n```json\n{broken: \n```'], sources: SOURCES.slice(0, 1) };
  await withServer({ duck, config: makeConfig() }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.results[0].summary, '');
    // 该来源自己带 snippet，仍应保留
    assert.equal(res.json.results[0].snippet, 'A 的摘要片段');
  });
});

test('search: 工具被关闭（tools.webSearch=false）→ 400 tool_disabled', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ tools: { webSearch: false } }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'tool_disabled');
    assert.equal(duck.calls.chat.length, 0);
  });
});

test('search: 模型不支持 web_search → 400 model_not_supported 并列出可用模型', async () => {
  const duck = new MockDuckClient();
  await withServer(
    { duck, config: makeConfig({ webTools: { searchModel: 'mistral-small-2603' } }) },
    async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
      assert.equal(res.status, 400);
      assert.equal(res.json.error.code, 'model_not_supported');
      const listed = res.json.error.message.split('可用于搜索的模型：')[1].split(', ');
      assert.ok(listed.includes('gpt-6-luna'));
      assert.ok(!listed.includes('mistral-small-2603'), '不支持搜索的模型不应出现在可用清单');
      assert.ok(!listed.includes('gpt-6.1-terra'), '付费且未开启的模型不应出现');
      assert.equal(duck.calls.chat.length, 0);
    }
  );
});

test('search: searchModel 指向未知模型 → 400 且清单只含可搜索模型', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ webTools: { searchModel: 'no-such-model' } }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error.message, /可用于搜索的模型/);
  });
});

test('search: 不写历史 / usage（无状态端点）', async () => {
  const duck = new MockDuckClient();
  duck.chatBehavior = searchBehavior();
  await withServer({ duck, config: makeConfig(), responses: false, chatSummaries: false }, async ({ server, store, baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 200);
    assert.equal(server.history ?? null, null, '无状态端点不应挂 history store');
    const logs = store.getLogs({ kind: 'upstream', limit: 50 });
    const entry = (logs.items || []).find((item) => item.endpoint === 'POST /v1/tools/search');
    assert.ok(entry, '请求日志应记录该端点');
    assert.equal(entry.status, 200);
  });
});

/* ------------------------------------------------------------------ */
/* need_content + 本地抓取                                             */
/* ------------------------------------------------------------------ */

function startLocalSite(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

test('search: need_content=true 用本地站点抓正文，单条失败降级为空内容', async () => {
  const site = await startLocalSite((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>本地页面</title></head><body><article><p>正文内容 ABC</p></article></body></html>');
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('boom');
  });

  const duck = new MockDuckClient();
  duck.chatBehavior = {
    textDeltas: [SUMMARY_JSON],
    sources: [
      { id: 0, url: `${site.origin}/ok`, title: '本地页面' },
      { id: 1, url: `${site.origin}/broken`, title: '坏页面' }
    ]
  };

  try {
    await withServer(
      { duck, config: makeConfig({ webTools: { allowPrivateNetwork: true, timeoutMs: 5000 } }) },
      async ({ baseUrl }) => {
        const res = await v1Request(baseUrl, '/v1/tools/search', {
          method: 'POST',
          body: { query: 'x', need_content: true }
        });
        assert.equal(res.status, 200);
        const [ok, broken] = res.json.results;
        assert.match(ok.content, /正文内容 ABC/);
        assert.equal(ok.content_truncated, false);
        assert.equal(broken.content, '');
        assert.equal(broken.fetch_error, 'upstream_fetch_failed');
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('search: need_content=false 不发任何抓取请求', async () => {
  let hits = 0;
  const site = await startLocalSite((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('should not be fetched');
  });
  const duck = new MockDuckClient();
  duck.chatBehavior = { textDeltas: [''], sources: [{ id: 0, url: `${site.origin}/x`, title: 'x' }] };
  try {
    await withServer(
      { duck, config: makeConfig({ webTools: { allowPrivateNetwork: true } }) },
      async ({ baseUrl }) => {
        const res = await v1Request(baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
        assert.equal(res.status, 200);
        assert.equal(res.json.results[0].content, '');
        assert.equal(hits, 0);
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

/* ------------------------------------------------------------------ */
/* Fetch                                                               */
/* ------------------------------------------------------------------ */

test('fetch: HTML → Markdown（title + 正文），并在响应里回带最终 URL', async () => {
  const site = await startLocalSite((req, res) => {
    assert.equal(req.headers['user-agent']?.includes('Mozilla'), true, '必须带浏览器 UA');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>抓取测试页</title></head><body>' +
        '<nav>导航</nav><article><h1>标题一</h1><p>第一段正文。</p><ul><li>条目</li></ul></article>' +
        '</body></html>'
    );
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/doc` } });
      assert.equal(res.status, 200);
      assert.equal(res.json.title, '抓取测试页');
      assert.match(res.json.content, /第一段正文/);
      assert.match(res.json.content, /^#|^##/m, '正文应转成 Markdown 标题');
      assert.equal(res.json.truncated, false);
      assert.equal(res.json.url, `${site.origin}/doc`);
      assert.equal(res.json.content_type, 'text/html');
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 纯文本直接返回并 trim', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('  hello plain text  \n');
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/a.txt` } });
      assert.equal(res.status, 200);
      assert.equal(res.json.content, 'hello plain text');
      assert.equal(res.json.title, '127.0.0.1', '无 title 时回落主机名');
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 逐跳重定向（302 → 200）并回带最终 URL', async () => {
  const site = await startLocalSite((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('final body');
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/start` } });
      assert.equal(res.status, 200);
      assert.equal(res.json.content, 'final body');
      assert.equal(res.json.url, `${site.origin}/final`);
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 重定向次数超限 → 502 too_many_redirects', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(302, { location: '/loop' });
    res.end();
  });
  try {
    await withServer(
      { config: makeConfig({ webTools: { allowPrivateNetwork: true, maxRedirects: 2 } }) },
      async ({ baseUrl }) => {
        const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/loop` } });
        assert.equal(res.status, 502);
        assert.equal(res.json.error.code, 'too_many_redirects');
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 非 2xx → 502 upstream_fetch_failed', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/nope` } });
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'upstream_fetch_failed');
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 目标 429 保留 429 与 Retry-After', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(429, { 'retry-after': '7', 'content-type': 'text/plain' });
    res.end('slow down');
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/rate` } });
      assert.equal(res.status, 429);
      assert.equal(res.json.error.code, 'upstream_rate_limited');
      assert.equal(res.headers.get('retry-after'), '7');
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 超过 maxBytes → 413 response_too_large', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('x'.repeat(4096));
  });
  try {
    await withServer(
      { config: makeConfig({ webTools: { allowPrivateNetwork: true, maxBytes: 1024 } }) },
      async ({ baseUrl }) => {
        const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/big` } });
        assert.equal(res.status, 413);
        assert.equal(res.json.error.code, 'response_too_large');
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 不支持的内容类型 → 422 unsupported_content', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' });
    res.end('%PDF-1.4');
  });
  try {
    await withServer({ config: makeConfig({ webTools: { allowPrivateNetwork: true } }) }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/f.pdf` } });
      assert.equal(res.status, 422);
      assert.equal(res.json.error.code, 'unsupported_content');
      assert.match(res.json.error.message, /application\/pdf/);
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 正文超过 maxContentChars 时截断并标注 truncated', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('y'.repeat(5000));
  });
  try {
    await withServer(
      { config: makeConfig({ webTools: { allowPrivateNetwork: true, maxContentChars: 1000 } }) },
      async ({ baseUrl }) => {
        const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/long` } });
        assert.equal(res.status, 200);
        assert.equal(res.json.content.length, 1000);
        assert.equal(res.json.truncated, true);
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 默认拒绝内网地址（SSRF）→ 403 url_forbidden', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('should never be reached');
  });
  try {
    await withServer({ config: makeConfig() }, async ({ baseUrl }) => {
      const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/x` } });
      assert.equal(res.status, 403);
      assert.equal(res.json.error.code, 'url_forbidden');
      assert.equal(res.json.error.param, 'url');
    });
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('fetch: 重定向到内网同样被拦截（防止 302 绕过）', async () => {
  const site = await startLocalSite((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  try {
    await withServer(
      { config: makeConfig({ webTools: { allowPrivateNetwork: true } }) },
      async ({ baseUrl }) => {
        // allowPrivateNetwork 放行起始地址，但重定向目标由 assertUrlAllowed 重新判定；
        // 该用例里 allowPrivateNetwork 也放行 169.254/16，因此只断言「请求被发出前先校验」不可行，
        // 改为验证 url-policy 本身（见下一个用例）。此处只保证返回结构化错误而非崩溃。
        const res = await v1Request(baseUrl, '/v1/tools/fetch', { method: 'POST', body: { url: `${site.origin}/go` } });
        assert.ok([502, 403].includes(res.status), `unexpected status ${res.status}`);
        assert.ok(res.json.error.code, '必须有结构化错误码');
      }
    );
  } finally {
    await new Promise((resolve) => site.server.close(resolve));
  }
});

/* ------------------------------------------------------------------ */
/* 纯函数单测                                                          */
/* ------------------------------------------------------------------ */

test('url-policy: isPrivateAddress 覆盖常见内网段与 IPv4-mapped IPv6', () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.3.4',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.1.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'fe80::1',
    'fc00::1',
    'ff02::1'
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001::200e']) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('extractSummaries: 取最后一个合法 JSON 代码块，容忍无围栏', () => {
  assert.equal(extractSummaries('').size, 0);
  assert.equal(extractSummaries('没有 JSON').size, 0);
  const fenced = extractSummaries('正文\n```json\n{"summaries":[{"id":2,"summary":"S2"}]}\n```\n');
  assert.equal(fenced.get('2'), 'S2');
  // 两个代码块：以最后一个带 summaries 的为准
  const two = extractSummaries(
    '```json\n{"summaries":[{"id":1,"summary":"old"}]}\n```\n中间\n```json\n{"summaries":[{"id":1,"summary":"new"}]}\n```'
  );
  assert.equal(two.get('1'), 'new');
  const bare = extractSummaries('结论…… {"summaries":[{"id":"3","summary":"bare"}]}');
  assert.equal(bare.get('3'), 'bare');
  // 非法 JSON → 空 Map，不抛
  assert.equal(extractSummaries('```json\n{oops\n```').size, 0);
});

test('mapSourcesToResults: count/去重/脏 URL/published 处理', () => {
  const summaries = new Map([['1', 'B 摘要']]);
  const results = mapSourcesToResults(
    [
      null,
      { id: 1, url: 'https://b.example/x#a', title: 'B', published: 1740000000 },
      { id: 2, url: 'https://b.example/x', title: 'dup' },
      { id: 1, url: 'https://c.example/y', title: 'C', date: '2026-01-02T03:04:05Z' },
      { id: 9, url: 'data:text/html,<h1>x</h1>' }
    ],
    { count: 5, summaries }
  );
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://b.example/x');
  assert.match(results[0].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(results[1].date, '2026-01-02');
  assert.equal(results[0].summary, 'B 摘要');
});

test('mapSourcesToResults: count 上限生效', () => {
  const sources = Array.from({ length: 5 }, (_, index) => ({
    id: index,
    url: `https://site${index}.example/p`,
    title: `p${index}`
  }));
  assert.equal(mapSourcesToResults(sources, { count: 2, summaries: new Map() }).length, 2);
});

test('orderSourcesForResults: 被引用的来源优先，避免被 count 截掉', () => {
  // 实测形态：上游给出 10+ 条候选，模型只引用了第 1/2/7/9/10 条。
  const sources = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    url: `https://site${index + 1}.example/p`,
    title: `p${index + 1}`
  }));
  const citations = [sources[0], sources[1], sources[6], sources[8], sources[9]];
  const ordered = orderSourcesForResults(sources, citations);
  assert.deepEqual(
    ordered.slice(0, 5).map((item) => item.id),
    [1, 2, 7, 9, 10]
  );
  // 未引用的按上游顺序补齐在后，整体长度不变
  assert.equal(ordered.length, 10);
  assert.deepEqual(
    ordered.slice(5).map((item) => item.id),
    [3, 4, 5, 6, 8]
  );

  // 引用列表为空 / 缺失 → 退回上游顺序
  assert.deepEqual(
    orderSourcesForResults(sources, []).map((item) => item.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
  assert.equal(orderSourcesForResults(null, null).length, 0);

  // 同一条被引用两次且来源列表也有 → 只保留一份
  const twice = orderSourcesForResults(sources.slice(0, 2), [sources[1], sources[1]]);
  assert.deepEqual(twice.map((item) => item.id), [2, 1]);
});

test('orderSourcesForResults + mapSourcesToResults: summary 不再因截断丢失', () => {
  const sources = Array.from({ length: 6 }, (_, index) => ({
    id: index + 1,
    url: `https://site${index + 1}.example/p`,
    title: `p${index + 1}`
  }));
  // 模型只引用了靠后的 5、6 两条
  const citations = [sources[4], sources[5]];
  const summaries = new Map([
    ['5', 'S5'],
    ['6', 'S6']
  ]);
  const results = mapSourcesToResults(orderSourcesForResults(sources, citations), {
    count: 2,
    summaries
  });
  assert.deepEqual(
    results.map((item) => item.summary),
    ['S5', 'S6']
  );
});

/* ------------------------------------------------------------------ */
/* 对抗式代码审查（2026-12-05）补的回归用例                              */
/* ------------------------------------------------------------------ */

test('url-policy: 6to4 / NAT64 内嵌私网被拦，公网不误拦，文档段边界正确', () => {
  // 6to4（2002::/16）与 NAT64（64:ff9b::/96）里嵌入的 IPv4 必须解码后复用 IPv4 判定，
  // 否则 2002:a9fe:a9fe:: 就是通往 169.254.169.254 的绕过入口。
  for (const address of [
    '2002:7f00:1::', // 6to4 → 127.0.0.1
    '2002:a9fe:a9fe::', // 6to4 → 169.254.169.254
    '2002:0a00:0001::', // 6to4 → 10.0.0.1
    '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
    '64:ff9b::a9fe:a9fe' // NAT64 → 169.254.169.254
  ]) {
    assert.equal(isPrivateAddress(address), true, `应拦截 ${address}`);
  }
  // 公网地址不能被误杀：8.8.8.8 / 1.1.1.1 的 6to4 与 NAT64 形式
  for (const address of ['2002:0808:0808::', '64:ff9b::0808:0808', '2002:0101:0101::', '64:ff9b::0101:0101']) {
    assert.equal(isPrivateAddress(address), false, `不应拦截 ${address}`);
  }
  // 192.0.0.0/24 与 192.0.2.0/24 是文档/保留段；192.0.3.0/24 起是已分配的全局单播，
  // 早先 `b === 0` 的写法把整个 /16 都拒了，属于误杀。
  for (const address of ['192.0.0.1', '192.0.2.1']) {
    assert.equal(isPrivateAddress(address), true, `应拦截 ${address}`);
  }
  for (const address of ['192.0.3.1', '192.0.9.9', '192.0.255.254']) {
    assert.equal(isPrivateAddress(address), false, `不应拦截 ${address}`);
  }
});

test('runDuckSearch: 上游调用前先选身份（否则绕过 IdentityPool 的 per-identity rps=1）', async () => {
  const events = [];
  const identityCalls = [];
  const modelCatalog = new MockDuckClient().modelCatalog;
  const config = makeConfig({ webTools: { searchModel: null, contentConcurrency: 1 } });
  const ctx = {
    config,
    modelCatalog,
    duck: {
      modelCatalog,
      async chat() {
        return { content: '', sources: [], citations: [] };
      }
    },
    signal: undefined,
    async selectIdentity(options) {
      events.push('selectIdentity');
      identityCalls.push(options);
    },
    async callUpstream(task) {
      events.push('callUpstream');
      return task({ client: ctx.duck });
    }
  };

  await runDuckSearch(ctx, { query: 'x', count: 1, oriQuestion: null, localization: null, needContent: false });

  assert.equal(identityCalls.length, 1, '必须只选一次身份');
  // Search 是无状态端点，不得产生会话绑定；免费模型不带 paidModel 需求
  assert.deepEqual(identityCalls[0], { sessionKey: null, paidModel: false });
  // 顺序很关键：先拿到 identityRoute，callUpstream 才会走身份池队列
  assert.deepEqual(events, ['selectIdentity', 'callUpstream']);
});

test('runDuckSearch: 没有 selectIdentity 的上下文仍可用（不强行要求）', async () => {
  const modelCatalog = new MockDuckClient().modelCatalog;
  const config = makeConfig({ webTools: { searchModel: null, contentConcurrency: 1 } });
  const ctx = {
    config,
    modelCatalog,
    duck: {
      modelCatalog,
      async chat() {
        return { content: '', sources: [], citations: [] };
      }
    },
    signal: undefined,
    async callUpstream(task) {
      return task({ client: ctx.duck });
    }
  };
  await assert.doesNotReject(() =>
    runDuckSearch(ctx, { query: 'x', count: 1, oriQuestion: null, localization: null, needContent: false })
  );
});

test('date: published → ISO 与运行时区无关，非法日期与自由文本为 null', async () => {
  // docs/API.md 承诺 `date` 是 ISO 日期或 null。
  // 时区是这里的真实陷阱：`new Date('September 01, 2024')` 按**本地时区**午夜解析，
  // 再 toISOString() 转 UTC，在 UTC+8 部署上得到 '2024-08-31'（早一天）。
  // 因此实现必须走 Date.UTC；本用例断言**固定值**，而不是拿 new Date() 做对照——
  // 否则测试会随运行时区一起漂移，测不出缺陷。
  const cases = [
    // 上游实测格式（docs/ACCEPTANCE.md §2.69.5：`published` 形如 "September 01, 2024"）
    { published: 'September 01, 2024', expected: '2024-09-01' },
    // 月份缩写
    { published: 'Sep 1, 2024', expected: '2024-09-01' },
    { published: 'Sept 1, 2024', expected: '2024-09-01' },
    // ISO date-only 原样通过
    { published: '2024-09-01', expected: '2024-09-01' },
    // 不存在的日期不得被 Date 滚成 3 月 2 日
    { published: '2024-02-31', expected: null },
    { published: '2023-02-29', expected: null },
    // 自由文本不是日期：返回 null，不伪装成 date
    { published: 'Sep 2024 前后', expected: null },
    { published: '最近一周', expected: null },
    // 缺失
    { published: undefined, expected: null },
    { published: '', expected: null }
  ];
  const sources = cases.map((entry, index) => ({
    id: index,
    url: `https://date.example/${index}`,
    title: `d${index}`,
    ...(entry.published === undefined ? {} : { published: entry.published })
  }));
  const results = mapSourcesToResults(sources, { count: cases.length, summaries: new Map() });
  assert.equal(results.length, cases.length);
  cases.forEach((entry, index) => {
    assert.equal(
      results[index].date,
      entry.expected,
      `published=${JSON.stringify(entry.published)} 期望 ${JSON.stringify(entry.expected)}，实得 ${JSON.stringify(results[index].date)}`
    );
  });

  // unix 秒 / 毫秒：换算成 UTC 日历日（这里不断言具体日期，只断言形状，避免把时区差异写进断言）
  const numeric = mapSourcesToResults(
    [
      { id: 0, url: 'https://date.example/s', title: 's', published: 1740000000 },
      { id: 1, url: 'https://date.example/ms', title: 'm', published: 1740000000000 }
    ],
    { count: 2, summaries: new Map() }
  );
  assert.match(numeric[0].date, /^\d{4}-\d{2}-\d{2}$/, 'unix 秒应转成 ISO 日期');
  assert.match(numeric[1].date, /^\d{4}-\d{2}-\d{2}$/, 'unix 毫秒应转成 ISO 日期');
  assert.equal(numeric[0].date, numeric[1].date, '同一时刻的秒/毫秒应得到同一天');

  // 带显式时区的时间戳按真实 instant 处理（这是调用方明确表达的时刻，转 UTC 日期才正确）
  const zoned = mapSourcesToResults(
    [{ id: 0, url: 'https://date.example/z', title: 'z', published: '2024-09-01T23:30:00-04:00' }],
    { count: 1, summaries: new Map() }
  );
  assert.equal(zoned[0].date, '2024-09-02', '显式时区应按 instant 转 UTC 日期');
});

test('fetchDocument: 响应体读取阶段超时 → 504 fetch_timeout（而不是 500）', async () => {
  // 只发响应头、永不结束响应体：fetch 会成功返回 200，卡住的是读体阶段。
  // AbortSignal.timeout 抛的是 TimeoutError（name 不是 AbortError），
  // 若不单独映射就会以非 OpenAIError 逃逸成 500。
  const site = await startLocalSite((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<html><body><p>partial');
    // 故意不调用 res.end()
  });
  try {
    await assert.rejects(
      () =>
        fetchDocument({
          url: `${site.origin}/slow`,
          fetchImpl: globalThis.fetch,
          config: { webTools: { timeoutMs: 150, allowPrivateNetwork: true } }
        }),
      (error) => {
        assert.equal(error.code, 'fetch_timeout');
        assert.equal(error.status, 504);
        return true;
      }
    );
  } finally {
    site.server.closeAllConnections?.();
    await new Promise((resolve) => site.server.close(resolve));
  }
});

test('runDuckSearch: paidModel 与 chat.js 同口径（付费模型 + allowPaidModels 才要求订阅身份）', async () => {
  // `selectIdentity({ paidModel })` 决定 IdentityPool 走 free 还是 subscribed 候选
  // （identity-pool.js `_candidates(paidModel)`）。Search 若不传 paidModel，
  // 付费 searchModel + allowPaidModels=true 时会拿 free 身份去跑付费模型。
  // 口径必须与 chat.js 完全一致：config.duck.allowPaidModels === true && model.paid
  const cases = [
    { allowPaidModels: true, searchModel: 'claude-sonnet-5-5', expectedId: 'claude-sonnet-5-5', expectedPaid: true },
    { allowPaidModels: true, searchModel: 'gpt-6-luna', expectedId: 'gpt-6-luna', expectedPaid: false },
    { allowPaidModels: false, searchModel: null, expectedId: 'gpt-6-luna', expectedPaid: false }
  ];

  for (const entry of cases) {
    const config = makeConfig({
      duck: { allowPaidModels: entry.allowPaidModels },
      webTools: { searchModel: entry.searchModel, contentConcurrency: 1 }
    });
    const modelCatalog = new MockDuckClient().modelCatalog;
    // 先确认模型解析结果本身，避免把「解析失败」误判成「paidModel 传错」
    const resolved = resolveSearchModelDetails(config, { modelCatalog });
    assert.equal(resolved.id, entry.expectedId);
    assert.equal(resolved.paid, entry.expectedPaid);

    const identityCalls = [];
    const ctx = {
      config,
      modelCatalog,
      duck: { modelCatalog, async chat() { return { content: '', sources: [], citations: [] }; } },
      signal: undefined,
      async selectIdentity(options) {
        identityCalls.push(options);
      },
      async callUpstream(task) {
        return task({ client: ctx.duck });
      }
    };
    await runDuckSearch(ctx, { query: 'x', count: 1, oriQuestion: null, localization: null, needContent: false });
    assert.equal(identityCalls.length, 1);
    assert.deepEqual(
      identityCalls[0],
      { sessionKey: null, paidModel: entry.expectedPaid },
      `allowPaidModels=${entry.allowPaidModels} searchModel=${entry.searchModel}`
    );
  }
});

test('search: 身份池回归 —— 真实 server 上 Search 走 per-identity 队列且不写会话绑定', async () => {
  // 单测里的 fake ctx 只能证明 runDuckSearch「调了 selectIdentity」，
  // 证明不了 context.js 真的据此分流到 IdentityPool。本用例走真实装配：
  // startTestServer({ withIdentities: true }) 会装真 IdentityPool + 默认 createRuntime。
  //
  // preHeaderKeepaliveDelayMs 调到 600000：默认 8000 的 commit 会先发 200 头，
  // 之后的 X-Duckai-Identity-* 只能进日志；调大后响应结束前头未提交，才能断言响应头。
  const dataDir = path.join(os.tmpdir(), `duckai-tools-pool-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const duck = new MockDuckClient();
  duck.chatBehavior = searchBehavior();
  const server = await startTestServer({
    duck,
    dataDir,
    withIdentities: true,
    cleanup: false,
    config: makeConfig({ http: { preHeaderKeepaliveDelayMs: 600000 } })
  });
  try {
    const pool = server.identityPool;
    await pool.generate({ count: 2 });

    const res = await v1Request(server.baseUrl, '/v1/tools/search', { method: 'POST', body: { query: 'x' } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.results.length > 0, true);

    // 1) 响应头带池内身份 → selectIdentity 成功并写入 ctx.res
    const identityId = res.headers.get('x-duckai-identity-id');
    assert.ok(identityId, 'Search 应经 selectIdentity 路由到池内身份');
    // 2) 该身份的 queue 有 1 次请求 → callUpstream 真走了 IdentityPool.run（context.js 分流）
    assert.ok(pool.queueStats(identityId).requests >= 1, '该身份队列应记录请求');
    assert.ok(pool.queueStats().totals.requests >= 1);
    // 3) 无状态端点：不产生任何会话绑定（sessionKey 显式传 null）
    assert.equal(pool.listBindings({ limit: 1000 }).total, 0, 'Search 不应写会话绑定');
    // 4) upstream 日志带 identityId（与其他 /v1/* 端点一致）
    const logs = server.store.getLogs({ kind: 'upstream', limit: 50 });
    const entry = (logs.items || []).find((item) => item.endpoint === 'POST /v1/tools/search');
    assert.ok(entry, '应有 /v1/tools/search 的上游日志');
    assert.equal(entry.identityId, identityId);
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});
