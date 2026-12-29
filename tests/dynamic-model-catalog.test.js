/**
 * v2.72 动态模型目录（彻底去硬编码）专项回归测试（全离线）。
 *
 * 覆盖：
 *  1. 任意虚构模型（acme/next-free-1 / acme/next-plus-1 / acme/next-pro-1）从上游
 *     GET /duckchat/v1/models 自动推导 free/plus/pro、paid、tools、newChatDefault；
 *  2. 首次冷启动无缓存且上游失败 → /v1/models 返回空，各模型端点 503 model_catalog_unavailable；
 *     恢复后刷新即刻 200；
 *  3. SQLite 持久化跨重启：拉取成功落库后重启并断网，仍从 SQLite 缓存恢复服务；
 *  4. ETag 304 复用与并发单飞去重；
 *  5. 原生 /summarize 自学习：404 ERR_MODEL_UNAVAILABLE 自动回退 chat 并持久化，二次调用跳过；
 *     手动 /admin/api/models/refresh 后清空重学；
 *  6. reasoningEffortAccess 按身份 tier 过滤降级；
 *  7. attachmentLimits 按身份 tier 动态调整 PDF 页数上限；
 *  8. 静态防回归守卫：src/ 不再包含旧硬编码模型表/列表符号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { withServer, startTestServer, makeConfig, v1Request, adminRequest } from './helpers/test-server.js';
import { MockDuckClient } from './helpers/mock-duck.js';
import { DuckClient, DuckError } from '../src/duck/index.js';
import { createModelCatalogStore, ModelCatalogStore } from '../src/duck/models.js';
import { summarizeMessages as protocolSummarize } from '../src/duck/compact.js';
import { resolveEffectiveTier, resolvePdfMaxPages, resolveReasoningEffort, resolveModel } from '../src/openai/models.js';

const FIXTURE = JSON.parse(
  await fs.readFile(new URL('./fixtures/upstream-models.json', import.meta.url), 'utf8')
);

function customUpstreamPayload() {
  return {
    models: [
      {
        id: 'acme/next-free-1',
        provider: 'acme',
        name: 'Acme Free One',
        modelShortName: 'FreeOne',
        modelName: 'Acme',
        modelVariant: 'Free One',
        settingId: '901',
        supportsImageUpload: true,
        supportedTools: ['WebSearch', 'GenerateImage', 'ReadDocument'],
        supportedReasoningEffort: ['none', 'low', 'medium'],
        reasoningEffortAccess: [
          { id: 'none', accessTier: ['free', 'plus', 'pro'], entityHasAccess: true },
          { id: 'low', accessTier: ['free', 'plus', 'pro'], entityHasAccess: true },
          { id: 'medium', accessTier: ['pro'], entityHasAccess: false }
        ],
        accessTier: ['free', 'plus', 'pro'],
        supportedFileTypes: ['application/pdf'],
        entityHasAccess: true,
        label: 'EVERYDAY_USE'
      },
      {
        id: 'acme/next-plus-1',
        provider: 'acme',
        name: 'Acme Plus One',
        modelShortName: 'PlusOne',
        modelName: 'Acme',
        modelVariant: 'Plus One',
        settingId: '902',
        supportsImageUpload: false,
        supportedTools: ['WebSearch'],
        supportedReasoningEffort: ['none', 'low'],
        reasoningEffortAccess: [
          { id: 'none', accessTier: ['plus', 'pro'], entityHasAccess: false },
          { id: 'low', accessTier: ['plus', 'pro'], entityHasAccess: false }
        ],
        accessTier: ['plus', 'pro'],
        supportedFileTypes: ['application/pdf'],
        entityHasAccess: false,
        label: null
      },
      {
        id: 'acme/next-pro-1',
        provider: 'acme',
        name: 'Acme Pro One',
        modelShortName: 'ProOne',
        modelName: 'Acme',
        modelVariant: 'Pro One',
        settingId: '903',
        supportsImageUpload: true,
        supportedTools: ['GenerateImage'],
        supportedReasoningEffort: ['none', 'low', 'medium'],
        accessTier: ['pro'],
        supportedFileTypes: ['application/pdf'],
        entityHasAccess: false,
        label: null
      }
    ],
    attachmentLimits: {
      free: { files: { maxPagesPerFile: 12 }, images: { maxPerConversation: 4 } },
      plus: { files: { maxPagesPerFile: 30 }, images: { maxPerConversation: 8 } },
      pro: { files: { maxPagesPerFile: 60 }, images: { maxPerConversation: 12 } }
    },
    newChatDefault: { modelId: 'acme/next-free-1', reasoningEffort: 'low' }
  };
}

/* ------------------------------------------------------------------ */
/* 1) 任意虚构模型动态推导 free/plus/pro 与 newChatDefault             */
/* ------------------------------------------------------------------ */

test('动态目录：全新虚构模型 acme/* 仅凭 /duckchat/v1/models 自动推导 free/plus/pro、paid、tools 与默认模型', async () => {
  const duck = new MockDuckClient({ modelsResponse: customUpstreamPayload() });
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/models');
    assert.equal(res.status, 200);
    const free = res.json.data.find((m) => m.id === 'acme/next-free-1');
    const plus = res.json.data.find((m) => m.id === 'acme/next-plus-1');
    const pro = res.json.data.find((m) => m.id === 'acme/next-pro-1');
    assert.ok(free && plus && pro, '虚构模型必须全部出现在 /v1/models');

    assert.equal(free.paid, false);
    assert.equal(free.tier, 'free');
    assert.equal(free.available, true);
    assert.deepEqual(free.tools, ['web_search', 'image_generation']);
    assert.equal(free.supports_image_upload, true);
    assert.equal(free.default, true, 'newChatDefault.modelId 应成为默认模型');
    assert.equal(res.json.default_model, 'acme/next-free-1');

    assert.equal(plus.paid, true);
    assert.equal(plus.tier, 'plus');
    assert.equal(plus.available, false);
    assert.deepEqual(plus.tools, ['web_search']);

    assert.equal(pro.paid, true);
    assert.equal(pro.tier, 'pro');
    assert.equal(pro.available, false);
    assert.deepEqual(pro.tools, ['image_generation']);

    assert.equal(res.json.catalog_source, 'upstream');
    assert.equal(res.json.attachment_limits.free.files.maxPagesPerFile, 12);
    assert.equal(res.json.attachment_limits.pro.files.maxPagesPerFile, 60);

    // 默认 allowPaidModels=false：plus 模型 403 model_requires_subscription
    const blocked = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'acme/next-plus-1', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.error.code, 'model_requires_subscription');

    // 未传 model：走 newChatDefault → acme/next-free-1，且 reasoning 默认或指定 medium 能落到合法值
    const chat = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(chat.status, 200);
    assert.equal(duck.calls.chat.at(-1).params.model, 'acme/next-free-1');
  });
});

/* ------------------------------------------------------------------ */
/* 2) 冷启动无缓存且上游失败 → 空目录 503 model_catalog_unavailable      */
/* ------------------------------------------------------------------ */

test('冷启动空目录 + 上游不可达：/v1/models 为空，chat/responses/images/tools 均 503 model_catalog_unavailable；恢复后 200', async () => {
  const duck = new MockDuckClient({ emptyCatalog: true, modelsError: new Error('upstream unreachable') });
  await withServer({ duck }, async ({ baseUrl }) => {
    const list = await v1Request(baseUrl, '/v1/models');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data, []);
    assert.equal(list.json.catalog_source, 'empty');

    const chat = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(chat.status, 503);
    assert.equal(chat.json.error.code, 'model_catalog_unavailable');
    assert.equal(duck.calls.chat.length, 0);

    const responses = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: 'hi' }
    });
    assert.equal(responses.status, 503);
    assert.equal(responses.json.error.code, 'model_catalog_unavailable');

    const images = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { model: 'gpt-6-luna', prompt: 'a duck' }
    });
    assert.equal(images.status, 503);
    assert.equal(images.json.error.code, 'model_catalog_unavailable');

    const tools = await v1Request(baseUrl, '/v1/tools/search', {
      method: 'POST',
      body: { query: 'duck.ai' }
    });
    assert.equal(tools.status, 503);
    assert.equal(tools.json.error.code, 'model_catalog_unavailable');

    // 上游恢复后，手动刷新 /admin/api/models/refresh 立即生效
    duck.modelsError = null;
    const refreshed = await adminRequest(baseUrl, '/admin/api/models/refresh', { method: 'POST' });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.ok, true);
    assert.equal(refreshed.json.catalogSource, 'upstream');
    assert.equal(refreshed.json.modelCount, 10);

    const retry = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(retry.status, 200);
  });
});

/* ------------------------------------------------------------------ */
/* 3) SQLite 持久化跨重启                                              */
/* ------------------------------------------------------------------ */

test('SQLite 持久化：拉取成功后重建 catalog store 并断网，仍从 SQLite 恢复 source=cache 并正常运行', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duckai-catalog-sqlite-'));
  try {
    const store1 = createModelCatalogStore({ dataDir: tmpDir });
    await store1.init();
    store1.setSnapshot(FIXTURE, { source: 'upstream', etag: 'W/"persist-1"', fetchedAt: 1700000000000, persist: true });
    store1.markNativeSummarizeUnsupported('gpt-6-luna', 'ERR_MODEL_UNAVAILABLE');

    // 模拟进程重启：新建 store 实例从同一 SQLite 读取
    const store2 = createModelCatalogStore({ dataDir: tmpDir });
    await store2.init();
    const snap = store2.getSnapshot();
    assert.equal(snap.source, 'cache');
    assert.equal(snap.models.length, 10);
    assert.equal(snap.newChatDefault.modelId, 'gpt-6-luna');
    assert.equal(snap.attachmentLimits.free.files.maxPagesPerFile, 15);
    assert.equal(snap.attachmentLimits.plus.files.maxPagesPerFile, 35);
    assert.equal(snap.attachmentLimits.pro.files.maxPagesPerFile, 50);
    assert.equal(store2.isNativeSummarizeUnsupported('gpt-6-luna'), true, '自学习结果也必须跨重启保持');

    // 用恢复后的 store 解析模型（断网场景）：默认 allowPaidModels=false 拦付费模型
    assert.throws(
      () => resolveModel(makeConfig(), 'gpt-6.1-terra', { ctx: { modelCatalog: store2 } }),
      (error) => error.status === 403 && error.code === 'model_requires_subscription'
    );
    const resolved = resolveModel(makeConfig({ duck: { allowPaidModels: true } }), 'gpt-6.1-terra', {
      ctx: { modelCatalog: store2 }
    });
    assert.equal(resolved.id, 'gpt-6.1-terra');
    assert.equal(resolved.paid, true);
    assert.equal(resolved.model.tier, 'plus');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* 4) ETag 304 复用与并发单飞去重                                       */
/* ------------------------------------------------------------------ */

test('ETag 304 复用与单飞去重：并发 refreshModelCatalog 只发一次上游请求；带 If-None-Match 304 时不覆盖现有模型', async () => {
  const fetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    fetches.push({ url, headers: init.headers || {} });
    if (url.endsWith('/')) {
      return new Response(
        '<!doctype html><html data-version-tag="serp_test" data-version-sha="abc"><head></head><body></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    }
    if (url.endsWith('/duckchat/v1/capabilities')) {
      return new Response(JSON.stringify({ assignments: {}, flags: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.endsWith('/duckchat/v1/models')) {
      const inm = (init.headers || {})['if-none-match'];
      if (inm === 'W/"etag-304"') {
        return new Response(null, { status: 304, headers: { etag: 'W/"etag-304"' } });
      }
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify(FIXTURE), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: 'W/"etag-304"' }
      });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const catalog = new ModelCatalogStore({ logger: null });
    const client = new DuckClient({
      baseUrl: 'https://duck.ai',
      warmup: false,
      modelCatalog: catalog,
      humanize: { minDelayMs: 0, maxDelayMs: 0, minIntervalMs: 0, maxRetries: 0 },
      challenge: { timeoutMs: 5000, solveTimeoutMs: 5000 }
    });
    // 并发 3 次刷新：单飞去重，只应发 1 次 GET /duckchat/v1/models
    const [a, b, c] = await Promise.all([
      client.refreshModelCatalog({ force: true }),
      client.refreshModelCatalog({ force: true }),
      client.refreshModelCatalog({ force: true })
    ]);
    assert.equal(a.ok, true);
    assert.equal(catalog.getModels().length, 10);
    const modelFetches1 = fetches.filter((f) => f.url.endsWith('/duckchat/v1/models'));
    assert.equal(modelFetches1.length, 1, '单飞去重应只发 1 次 GET /models');

    // 再次强制刷新：带 If-None-Match → 304，保留模型并更新 fetchedAt
    const beforeFetchedAt = catalog.getSnapshot().fetchedAt;
    await new Promise((r) => setTimeout(r, 15));
    const notMod = await client.refreshModelCatalog({ force: true });
    assert.equal(notMod.ok, true);
    assert.equal(notMod.notModified, true);
    assert.equal(catalog.getModels().length, 10);
    assert.ok(catalog.getSnapshot().fetchedAt >= beforeFetchedAt);
    const modelFetches2 = fetches.filter((f) => f.url.endsWith('/duckchat/v1/models'));
    assert.equal(modelFetches2[1].headers['if-none-match'], 'W/"etag-304"');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------------ */
/* 5) 原生 /summarize 自学习 + 手动刷新清空重学                         */
/* ------------------------------------------------------------------ */

test('原生 /summarize 自学习：404 ERR_MODEL_UNAVAILABLE 回退 chat 并持久化，二次跳过原生；/admin/api/models/refresh 清空重学', async () => {
  class ProtocolLearningDuck extends MockDuckClient {
    async summarizeMessages(request = {}) {
      this.calls.summarize.push({ request, at: Date.now() });
      return protocolSummarize(this, request.messages, request);
    }
  }
  const duck = new ProtocolLearningDuck();
  duck.summarizeNativeError = new DuckError('model unavailable', {
    status: 404,
    type: 'ERR_MODEL_UNAVAILABLE',
    code: 'ERR_MODEL_UNAVAILABLE',
    transportStatus: 404,
    retriable: false
  });
  await withServer({ duck }, async ({ baseUrl }) => {
    const body = {
      model: 'gpt-6-luna',
      messages: [
        { role: 'user', content: '消息1'.repeat(50) },
        { role: 'assistant', content: '回复1'.repeat(50) },
        { role: 'user', content: '消息2'.repeat(50) },
        { role: 'assistant', content: '回复2'.repeat(50) },
        { role: 'user', content: '消息3'.repeat(50) },
        { role: 'assistant', content: '回复3'.repeat(50) },
        { role: 'user', content: '当前问题' }
      ],
      keep_recent_messages: 2
    };
    const first = await v1Request(baseUrl, '/v1/compact', { method: 'POST', body });
    assert.equal(first.status, 200, first.text);
    assert.equal(duck.calls.summarizeNative.length, 1, '首次应尝试原生 /summarize');
    assert.ok(duck.calls.chat.length >= 1, '404 后应自动回退 chat 摘要');
    assert.equal(duck.modelCatalog.isNativeSummarizeUnsupported('gpt-6-luna'), true);

    // 二次调用：跳过原生，直接走 chat
    const beforeNative = duck.calls.summarizeNative.length;
    const beforeChat = duck.calls.chat.length;
    const second = await v1Request(baseUrl, '/v1/compact', { method: 'POST', body });
    assert.equal(second.status, 200, second.text);
    assert.equal(duck.calls.summarizeNative.length, beforeNative, '自学习拉黑后不应再尝试原生');
    assert.ok(duck.calls.chat.length > beforeChat, '应直接走 chat 摘要');

    // 手动刷新模型列表 → 清空 summarize_unsupported，重新探测原生
    const refreshed = await adminRequest(baseUrl, '/admin/api/models/refresh', { method: 'POST' });
    assert.equal(refreshed.status, 200);
    assert.equal(duck.modelCatalog.isNativeSummarizeUnsupported('gpt-6-luna'), false);

    duck.summarizeNativeError = null;
    const third = await v1Request(baseUrl, '/v1/compact', { method: 'POST', body });
    assert.equal(third.status, 200, third.text);
    assert.equal(duck.calls.summarizeNative.length, beforeNative + 1, '清空后应重新探测原生');
  });
});

/* ------------------------------------------------------------------ */
/* 6) reasoningEffortAccess 按身份 tier 过滤与降级                      */
/* ------------------------------------------------------------------ */

test('reasoningEffortAccess：free 身份对 gpt-5.4-mini 请求 medium 自动降级为 low；pro 身份保留 medium', async () => {
  const gpt54 = FIXTURE.models.find((m) => m.id === 'gpt-5.4-mini');
  assert.ok(gpt54);

  const freeResolved = resolveReasoningEffort(
    {
      id: 'gpt-5.4-mini',
      reasoningEfforts: ['none', 'low', 'medium'],
      reasoningEffortAccess: gpt54.reasoningEffortAccess
    },
    'medium',
    { tier: 'free' }
  );
  assert.equal(freeResolved.effort, 'low');
  assert.equal(freeResolved.adjusted, true);
  assert.match(freeResolved.note, /tier free/);

  const proResolved = resolveReasoningEffort(
    {
      id: 'gpt-5.4-mini',
      reasoningEfforts: ['none', 'low', 'medium'],
      reasoningEffortAccess: gpt54.reasoningEffortAccess
    },
    'medium',
    { tier: 'pro' }
  );
  assert.equal(proResolved.effort, 'medium');
  assert.equal(proResolved.adjusted, false);

  // 端到端：匿名/free 默认模式通过 /v1/chat/completions 请求 medium → 上游收到 low
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: {
        model: 'gpt-5.4-mini',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(duck.calls.chat.at(-1).params.reasoningEffort, 'low', 'free 身份 medium 应被降级为 low');
  });

  // 端到端：身份池中绑定 pro 身份后，同一模型请求 medium 不被降级
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duckai-tier-pro-'));
  const duckPro = new MockDuckClient();
  const server = await startTestServer({
    duck: duckPro,
    dataDir,
    withIdentities: true,
    cleanup: true,
    config: makeConfig({ duck: { allowPaidModels: true } })
  });
  try {
    const defaultIdentity = server.identityPool.list()[0];
    assert.ok(defaultIdentity, '默认身份应存在');
    await server.identityPool.bindSubscription(defaultIdentity.id, {
      token: 'mock-pro-token',
      tier: 'pro',
      expiresAt: new Date(Date.now() + 86400000).toISOString()
    });
    const proRes = await v1Request(server.baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: {
        model: 'gpt-5.4-mini',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(proRes.status, 200, proRes.text);
    assert.equal(duckPro.calls.chat.at(-1).params.reasoningEffort, 'medium', 'pro 身份应保留 medium');
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* 7) attachmentLimits 按身份 tier 动态调整 PDF 页数上限                 */
/* ------------------------------------------------------------------ */

test('attachmentLimits：resolvePdfMaxPages 按身份 tier 动态取 free=15 / plus=35 / pro=50，显式配置覆盖优先', () => {
  const state = {
    attachmentLimits: FIXTURE.attachmentLimits,
    models: [],
    source: 'upstream'
  };
  const ctxWithCatalog = (tier) => ({
    modelCatalog: { getSnapshot: () => state },
    identityRoute: tier ? { tier } : null
  });
  const baseConfig = { context: { pdfSpill: { enabled: true } } };

  assert.equal(resolveEffectiveTier(ctxWithCatalog('plus')), 'plus');
  assert.equal(resolvePdfMaxPages(baseConfig, ctxWithCatalog('free')), 15);
  assert.equal(resolvePdfMaxPages(baseConfig, ctxWithCatalog('plus')), 35);
  assert.equal(resolvePdfMaxPages(baseConfig, ctxWithCatalog('pro')), 50);
  assert.equal(resolvePdfMaxPages(baseConfig, ctxWithCatalog(null)), 15, '未知 tier 回退 free');

  // 显式配置 maxPages 优先
  const explicitConfig = { context: { pdfSpill: { enabled: true, maxPages: 22 } } };
  assert.equal(resolvePdfMaxPages(explicitConfig, ctxWithCatalog('pro')), 22);
});

/* ------------------------------------------------------------------ */
/* 8) 静态防回归守卫                                                   */
/* ------------------------------------------------------------------ */

test('防回归静态守卫：src/ 中不再存在旧硬编码模型符号（DUCK_MODELS/FREE_MODEL_IDS/PAID_MODEL_IDS/COMPACTION_MODELS/MODEL_CONTEXT_TOKENS/getStaticCatalog）', async () => {
  const forbidden = [
    /\bDUCK_MODELS\b/,
    /\bFREE_MODEL_IDS\b/,
    /\bPAID_MODEL_IDS\b/,
    /\bCOMPACTION_MODELS\b/,
    /\bCOMPACTION_SUPPORTED_MODELS\b/,
    /\bMODEL_CONTEXT_TOKENS\b/,
    /\bgetStaticCatalog\b/
  ];
  const srcRoot = path.resolve(import.meta.dirname, '..', 'src');
  const hits = [];
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.js')) {
        const text = await fs.readFile(full, 'utf8');
        for (const re of forbidden) {
          if (re.test(text)) hits.push(`${path.relative(srcRoot, full)}: ${re}`);
        }
      }
    }
  }
  await walk(srcRoot);
  assert.deepEqual(hits, [], `发现残留硬编码符号: ${hits.join(', ')}`);
});
