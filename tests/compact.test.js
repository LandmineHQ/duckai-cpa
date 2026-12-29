/**
 * v2.11 compact 协议层（task-41，`src/duck/compact.js`）+ 模型上下文能力（`src/duck/models.js`）。
 *
 * 按 duck-protocol 最终签名：
 *   buildSummaryPrompt / serializeMessages / estimateChars / estimateTokens / shouldCompact / summarizeMessages
 *   getModelCapabilities / getApiModelCatalog 的 contextWindowChars/maxInputChars/maxOutputTokens/capabilities
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  buildSummaryPrompt,
  serializeMessages,
  estimateChars,
  estimateTokens,
  shouldCompact,
  summarizeMessages,
  DEFAULT_MAX_SUMMARY_CHARS,
  MIN_SUMMARY_CHARS,
  MAX_SUMMARY_PROMPT_CHARS
} from '../src/duck/compact.js';
import { createModelCatalogStore } from '../src/duck/models.js';
import { getCatalog, getCatalogState, normalizeModelEntry } from '../src/openai/models.js';
import { DuckError } from '../src/duck/index.js';

const MESSAGES = [
  { role: 'user', content: '帮我把订单 A-102 改成明天发货' },
  { role: 'assistant', content: '好的，已记录订单 A-102 明天发货，需要保留发票地址。', reasoning: '内部推理不应出现在摘要输入' },
  { role: 'reasoning', content: '这段 reasoning 必须跳过' },
  { role: 'user', content: '另外提醒我周四给客户回电' },
  { role: 'assistant', content: '' }
];

function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    defaultModel: 'gpt-6-luna',
    async chat(params) {
      calls.push(params);
      if (overrides.error) throw overrides.error;
      if (overrides.empty) return { cleanContent: '' };
      return {
        cleanContent: overrides.text ?? '  - 订单 A-102 明天发货\n- 周四回电客户  ',
        model: overrides.model ?? 'gpt-6-luna',
        finishReason: overrides.finishReason ?? 'stop'
      };
    }
  };
}

/* ------------------------------------------------------------------ */
/* prompt / 序列化                                                      */
/* ------------------------------------------------------------------ */

test('buildSummaryPrompt：关键指令齐全；maxSummaryChars 写入并 clamp 200–20000', () => {
  const prompt = buildSummaryPrompt();
  for (const re of [
    /user goals/i,
    /confirmed facts/i,
    /decisions/i,
    /pending work/i,
    /key numbers, identifiers, constraints/i,
    /Do not invent or guess/i,
    /plain text only/i,
    /dominant language/i,
    new RegExp(`under ${DEFAULT_MAX_SUMMARY_CHARS} characters`)
  ]) {
    assert.match(prompt, re);
  }
  assert.ok(!/existing summary/i.test(prompt), '无 previousSummary 时不应有 merge 指令');

  const custom = buildSummaryPrompt({ maxSummaryChars: 500 });
  assert.match(custom, /under 500 characters/);
  assert.match(buildSummaryPrompt({ maxSummaryChars: 10 }), new RegExp(`under ${MIN_SUMMARY_CHARS} characters`));
  assert.match(buildSummaryPrompt({ maxSummaryChars: 999999 }), new RegExp(`under ${MAX_SUMMARY_PROMPT_CHARS} characters`));

  const incremental = buildSummaryPrompt({ previousSummary: '旧摘要：订单 A-102 待发货' });
  assert.match(incremental, /existing summary/i);
  assert.match(incremental, /merge new information/i);
  assert.match(incremental, /do not repeat unchanged details/i);
});

test('serializeMessages：role 行格式，跳过 reasoning 与空 content', () => {
  const text = serializeMessages(MESSAGES);
  assert.match(text, /\[user\] 帮我把订单 A-102 改成明天发货/);
  assert.match(text, /\[assistant\] 好的，已记录订单 A-102 明天发货/);
  assert.match(text, /\[user\] 另外提醒我周四给客户回电/);
  assert.ok(!text.includes('内部推理不应出现在摘要输入'), 'assistant.reasoning 不应被序列化');
  assert.ok(!text.includes('这段 reasoning 必须跳过'), 'role=reasoning 应跳过');
});

test('estimateChars/estimateTokens/shouldCompact', () => {
  assert.equal(estimateChars(MESSAGES), MESSAGES[0].content.length + MESSAGES[1].content.length + MESSAGES[3].content.length);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abc'), 1);
  assert.equal(estimateTokens('abcd'), 2);
  assert.equal(estimateTokens(300), 100);

  const small = [{ role: 'user', content: 'hi' }];
  assert.equal(shouldCompact(small, { triggerChars: 100 }), false);
  assert.equal(shouldCompact(small, { triggerChars: 2 }), true);
});

/* ------------------------------------------------------------------ */
/* summarizeMessages                                                   */
/* ------------------------------------------------------------------ */

test('summarizeMessages：单条 user、reasoningEffort=none、跳过 reasoning、返回字段与 usage', async () => {
  const client = fakeClient();
  const result = await summarizeMessages(client, MESSAGES, { model: 'gpt-6-luna' });
  assert.equal(client.calls.length, 1);
  const params = client.calls[0];
  assert.equal(params.model, 'gpt-6-luna');
  assert.equal(params.reasoningEffort, 'none');
  assert.equal(params.messages.length, 1, '只发一条 user 消息');
  assert.equal(params.messages[0].role, 'user');
  assert.match(params.messages[0].content, /Conversation to summarize:/);
  assert.match(params.messages[0].content, /订单 A-102/);
  assert.ok(!params.messages[0].content.includes('这段 reasoning 必须跳过'));

  assert.equal(result.ok, true);
  assert.equal(result.text, '  - 订单 A-102 明天发货\n- 周四回电客户  '.trim());
  assert.equal(result.summary, result.text);
  assert.equal(result.model, 'gpt-6-luna');
  assert.equal(result.coveredMessageCount, 3, '只统计可序列化消息');
  assert.equal(result.previousSummaryUsed, false);
  assert.ok(result.inputChars > 0 && result.outputChars > 0);
  assert.equal(result.usage.inputChars, result.inputChars);
  assert.equal(result.usage.outputChars, result.outputChars);
  assert.equal(result.finishReason, 'stop');
});

test('summarizeMessages：previousSummary 出现在 prompt 且 previousSummaryUsed=true（增量）', async () => {
  const client = fakeClient({ text: '- 更新后的摘要' });
  const result = await summarizeMessages(client, MESSAGES, { previousSummary: '旧摘要：订单 A-102 待发货' });
  const content = client.calls[0].messages[0].content;
  assert.match(content, /Existing summary/i);
  assert.match(content, /旧摘要：订单 A-102 待发货/);
  assert.equal(result.previousSummaryUsed, true);
  assert.equal(result.text, '- 更新后的摘要');
});

test('summarizeMessages：空 messages / 非法 client → DuckError invalid_request（不可重试）', async () => {
  for (const call of [
    () => summarizeMessages(fakeClient(), [])
  ]) {
    await assert.rejects(call, (error) => {
      assert.ok(error instanceof DuckError);
      assert.equal(error.type, 'invalid_request');
      assert.equal(error.retriable, false);
      return true;
    });
  }
  await assert.rejects(
    () => summarizeMessages(null, MESSAGES),
    (error) => error instanceof DuckError && error.type === 'invalid_request'
  );
});

test('summarizeMessages：失败映射（DuckError 原样 / 普通 Error → summary_failed / 空摘要 → empty_summary）', async () => {
  const original = new DuckError('429 from upstream', { status: 429, type: 'rate_limit', retriable: true });
  await assert.rejects(
    () => summarizeMessages(fakeClient({ error: original }), MESSAGES),
    (error) => error === original
  );
  await assert.rejects(
    () => summarizeMessages(fakeClient({ error: new Error('boom') }), MESSAGES),
    (error) => {
      assert.ok(error instanceof DuckError);
      assert.equal(error.type, 'summary_failed');
      assert.equal(error.status, 502);
      assert.equal(error.retriable, true);
      return true;
    }
  );
  await assert.rejects(
    () => summarizeMessages(fakeClient({ empty: true }), MESSAGES),
    (error) => error instanceof DuckError && error.type === 'empty_summary' && error.retriable === true
  );
});

test('summarizeMessages：超长输入按完整消息分块，不再静默截断；maxSummaryChars 硬截断；signal 透传', async () => {
  // 多块长文本：早期与尾部内容必须都进入摘要请求，且按顺序滚动合并。
  const longMessages = [
    { role: 'user', content: `起点标记-A ${'x'.repeat(800)}` },
    { role: 'assistant', content: `回复标记-B ${'y'.repeat(800)}` },
    { role: 'user', content: `中段标记-C ${'z'.repeat(800)}` },
    { role: 'assistant', content: `尾部标记-D ${'w'.repeat(800)}` }
  ];
  const chunkClient = fakeClient({ text: '- 分块摘要' });
  const chunkResult = await summarizeMessages(chunkClient, longMessages, { inputCharsLimit: 3000 });
  assert.ok(chunkClient.calls.length > 1, `应分多块请求（实际 ${chunkClient.calls.length}）`);
  assert.ok(chunkResult.chunks > 1, 'chunks 应记录分块数');
  const joined = chunkClient.calls.map((call) => call.messages[0].content).join('\n');
  for (const marker of ['起点标记-A', '回复标记-B', '中段标记-C', '尾部标记-D']) {
    assert.ok(joined.includes(marker), `${marker} 必须出现在摘要输入中`);
  }
  assert.ok(
    !joined.includes('earlier conversation truncated'),
    '不得再出现静默截断标记'
  );
  // 第二块起应将上一轮摘要作为 previousSummary 合并输入。
  assert.match(chunkClient.calls[1].messages[0].content, /Existing summary/, '后续块应带上滚动摘要');

  // 单条消息本身超预算：明确报错，不截断。
  await assert.rejects(
    () => summarizeMessages(fakeClient({ text: '- 摘要' }), [{ role: 'user', content: 'q'.repeat(50000) }], {
      inputCharsLimit: 1000
    }),
    (error) => {
      assert.ok(error instanceof DuckError);
      assert.equal(error.code, 'summary_input_too_large');
      assert.equal(error.status, 413);
      return true;
    }
  );

  const controller = new AbortController();
  const signalClient = fakeClient({ text: 'y'.repeat(5000) });
  const result = await summarizeMessages(signalClient, MESSAGES, { maxSummaryChars: 200, signal: controller.signal });
  assert.equal(signalClient.calls[0].signal, controller.signal, 'signal 应透传');
  assert.ok(result.text.length <= 200, `maxSummaryChars 应硬截断（实际 ${result.text.length}）`);
  assert.equal(result.outputChars, result.text.length);
});

test('summarizeMessages：分块时每一块的真实请求长度都不得超过 inputCharsLimit', async () => {
  // 旧实现只按 content.length + 12 估算，会真实超出 limit（审查实测 1247 > 1200）。
  for (const limit of [1200, 2000, 3000]) {
    const messages = [];
    for (let index = 0; index < 8; index += 1) {
      messages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `第 ${index} 段 ${'内容'.repeat(120)}` });
    }
    const client = fakeClient({ text: '- 滚动摘要' });
    const summarized = await summarizeMessages(client, messages, { inputCharsLimit: limit, maxSummaryChars: 400 });
    assert.ok(client.calls.length >= 1);
    for (const call of client.calls) {
      const length = call.messages[0].content.length;
      assert.ok(length <= limit, `最终请求长度 ${length} 超过 limit ${limit}`);
    }
    // 所有消息都必须进入某个块（不静默截尾）。
    const joined = client.calls.map((call) => call.messages[0].content).join('\n');
    for (let index = 0; index < messages.length; index += 1) {
      assert.ok(joined.includes(`第 ${index} 段`), `第 ${index} 段必须被摘要`);
    }
    assert.ok(summarized.chunks >= 1);
  }
});

test('summarizeMessages：既有摘要过大无法与正文同时装入 → 413，不静默截短既有摘要', async () => {
  const client = fakeClient({ text: '- 新摘要' });
  await assert.rejects(
    () => summarizeMessages(client, [
      { role: 'user', content: 'a'.repeat(400) },
      { role: 'assistant', content: 'b'.repeat(400) },
      { role: 'user', content: 'c'.repeat(400) }
    ], {
      inputCharsLimit: 1200,
      maxSummaryChars: 400,
      previousSummary: 'P'.repeat(1000)
    }),
    (error) => {
      assert.ok(error instanceof DuckError);
      assert.equal(error.code, 'summary_input_too_large');
      assert.equal(error.status, 413);
      assert.equal(client.calls.length, 0, '不得发出超限请求');
      return true;
    }
  );
});

/** 最小 PNG（1x1，真实可解码，供 PDF 嵌入校验使用）。 */
const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

/* ------------------------------------------------------------------ */
/* 含图摘要（v2.71）                                                    */
/* ------------------------------------------------------------------ */

test('含图历史：跳过原生摘要，经 PDF 携带完整图文与 previousSummary 合并', async () => {
  const calls = [];
  const nativeCalls = [];
  const pdfCalls = [];
  const client = {
    defaultModel: 'gpt-5.4-mini',
    async chat(params) {
      calls.push(params);
      return { cleanContent: '- 含图摘要', model: 'gpt-5.4-mini' };
    },
    async summarizeNative(params) {
      nativeCalls.push(params);
      return { text: '不应调用', version: 1 };
    }
  };
  const messages = [
    { role: 'user', content: '看这张图', images: [{ b64: PNG_1X1_B64, format: 'png' }] },
    { role: 'assistant', content: '收到图片' },
    { role: 'user', content: '只有图没有文字', images: [{ b64: PNG_1X1_B64, format: 'png' }] }
  ];
  const result = await summarizeMessages(client, messages, {
    previousSummary: '旧摘要：用户在做发票核对',
    renderHistoryPdf: async ({ messages: pdfMessages }) => {
      pdfCalls.push(pdfMessages);
      return {
        files: [{ b64: 'JVBERi0xLjQ=', mimeType: 'application/pdf', filename: 'conversation-context.pdf' }],
        contextPdf: { filename: 'conversation-context.pdf', pages: 2, bytes: 8, imageCount: 2 }
      };
    }
  });
  assert.equal(nativeCalls.length, 0, '含图历史不得调用原生摘要');
  assert.equal(pdfCalls.length, 1, '应渲染一次完整历史 PDF');
  assert.equal(pdfCalls[0].length, 3, 'image-only 消息也必须进入 PDF 输入');
  assert.ok(
    pdfCalls[0].some((message) => Array.isArray(message.images) && message.images.length > 0),
    'PDF 输入必须保留原始图片'
  );
  assert.equal(calls.length, 1, '应走一次聊天摘要');
  const sent = calls[0].messages[0];
  assert.ok(Array.isArray(sent.files) && sent.files[0].mimeType === 'application/pdf', '必须附带 PDF file part');
  assert.match(sent.content, /Existing summary/, '含图摘要必须合并既有摘要');
  assert.match(sent.content, /what each image actually shows/i, '指令必须要求描述图片视觉内容');
  assert.equal(result.native, false);
  assert.equal(result.fallbackReason, 'multimodal_history');
  assert.equal(result.imageCount, 2);
  assert.equal(result.text, '- 含图摘要');
});

test('含图历史：缺少 PDF 渲染器或渲染失败时明确报错，不降级成纯文本摘要', async () => {
  const client = {
    defaultModel: 'gpt-5.4-mini',
    async chat() {
      throw new Error('不应发送无图摘要请求');
    }
  };
  const messages = [{ role: 'user', content: '图片', images: [{ b64: PNG_1X1_B64, format: 'png' }] }];
  await assert.rejects(
    () => summarizeMessages(client, messages),
    (error) => error instanceof DuckError && error.code === 'summary_image_renderer_unavailable'
  );
  await assert.rejects(
    () =>
      summarizeMessages(client, messages, {
        renderHistoryPdf: async () => ({ files: [], contextPdf: null })
      }),
    (error) => error instanceof DuckError && error.code === 'summary_image_incomplete'
  );
});

/* ------------------------------------------------------------------ */
/* 模型上下文能力                                                       */
/* ------------------------------------------------------------------ */

test('normalizeModelEntry / catalog：contextWindowChars/maxInputChars/maxOutputTokens/capabilities 齐全；别名与未知模型', () => {
  const catalog = createModelCatalogStore();
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/upstream-models.json', import.meta.url), 'utf8'));
  catalog.setSnapshot(fixture, { source: 'upstream', persist: false });
  const ctx = { config: {}, modelCatalog: catalog };
  const luna = normalizeModelEntry(catalog.findModel('gpt-6-luna'), { modelCatalog: catalog });
  assert.ok(luna);
  assert.equal(luna.id, 'gpt-6-luna');
  assert.equal(luna.tier, 'free');
  assert.equal(luna.paid, false);
  assert.equal(luna.contextWindowChars, 20000);
  assert.equal(luna.maxInputChars, 19500);
  assert.equal(luna.inputCharLimit, 16000);
  assert.equal(luna.maxOutputTokens, 4096);
  assert.equal(typeof luna.maxOutputTokensEstimated, 'boolean');
  assert.deepEqual(luna.reasoningEfforts, ['none', 'low']);
  assert.equal(luna.capabilities.webSearch, true);
  assert.equal(luna.capabilities.imageGeneration, true);
  assert.equal(luna.capabilities.contextWindowChars, 20000);

  const aliasTarget = catalog.findModel('gpt-6', { 'gpt-6': 'gpt-6-luna' });
  assert.ok(aliasTarget);
  assert.equal(aliasTarget.model, 'gpt-6-luna', '别名应解析到同一模型');

  assert.equal(catalog.findModel('no-such-model'), null);
});

test('getCatalog / getCatalogState：每个模型带 context 字段与 capabilities；付费模型标记 paid', () => {
  const catalog = createModelCatalogStore();
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/upstream-models.json', import.meta.url), 'utf8'));
  catalog.setSnapshot(fixture, { source: 'upstream', persist: false });
  const ctx = { config: {}, modelCatalog: catalog };
  const items = getCatalog(ctx);
  assert.ok(items.length > 0);
  for (const model of items) {
    assert.equal(typeof model.contextWindowChars, 'number');
    assert.equal(typeof model.maxInputChars, 'number');
    assert.equal(typeof model.maxOutputTokens, 'number');
    assert.equal(typeof model.maxOutputTokensEstimated, 'boolean');
    assert.ok(model.capabilities && typeof model.capabilities === 'object');
    assert.equal(typeof model.capabilities.webSearch, 'boolean');
    assert.equal(typeof model.capabilities.imageGeneration, 'boolean');
  }
  const paid = items.find((model) => model.paid === true);
  assert.ok(paid, '应存在付费模型且 paid=true');
  assert.ok(['plus', 'pro'].includes(paid.tier));
  const state = getCatalogState(ctx);
  assert.equal(state.source, 'upstream');
  assert.equal(state.newChatDefault.modelId, 'gpt-6-luna');
  assert.equal(state.attachmentLimits.free.files.maxPagesPerFile, 15);
});

/* ------------------------------------------------------------------ */
/* 原生 summarize（duck.ai /duckchat/v1/summarize 优先）                 */
/* ------------------------------------------------------------------ */

test('summarizeMessages：client.summarizeNative 存在时优先原生，不调用 chat；previousSummary 传 {text,version}', async () => {
  const calls = [];
  const nativeCalls = [];
  const client = {
    defaultModel: 'gpt-5.4-mini',
    async chat() {
      calls.push('chat');
      throw new Error('should not call chat');
    },
    async summarizeNative(params) {
      nativeCalls.push(params);
      return { text: '- 原生摘要', version: 2, coveredPairCount: 5, fixedCostWindowUsage: { inputChars: 1200, outputChars: 20 } };
    }
  };
  const result = await summarizeMessages(client, MESSAGES, {
    previousSummary: { text: '旧摘要', version: 1 }
  });
  assert.equal(calls.length, 0, '原生成功不应调用 chat');
  assert.equal(nativeCalls.length, 1);
  assert.deepEqual(nativeCalls[0].previousSummary, { text: '旧摘要', version: 1 });
  assert.equal(result.native, true);
  assert.equal(result.fallbackReason, null);
  assert.equal(result.text, '- 原生摘要');
  assert.equal(result.summaryVersion, 2);
  assert.equal(result.coveredPairCount, 5);
  assert.deepEqual(result.fixedCostWindowUsage, { inputChars: 1200, outputChars: 20 });
  assert.equal(result.previousSummaryVersion, 1);
});

test('summarizeMessages：原生失败（非 418/429）→ 回退 chat，native:false + fallbackReason', async () => {
  const client = {
    defaultModel: 'gpt-5.4-mini',
    async summarizeNative() {
      throw new Error('native summarize failed');
    },
    async chat() {
      return { cleanContent: '- 回退摘要', model: 'gpt-6-luna', finishReason: 'stop' };
    }
  };
  const result = await summarizeMessages(client, MESSAGES);
  assert.equal(result.native, false);
  assert.equal(typeof result.fallbackReason, 'string');
  assert.equal(result.text, '- 回退摘要');
});

test('summarizeMessages：原生 418/429 不回退（chat 不调用，原样抛出）', async () => {
  for (const status of [418, 429]) {
    const calls = [];
    const error = new DuckError('rate limited', { status: 502, type: 'rate_limit', retriable: true });
    error.transportStatus = status;
    const client = {
      defaultModel: 'gpt-5.4-mini',
      async summarizeNative() {
        throw error;
      },
      async chat() {
        calls.push('chat');
        return { cleanContent: '不应调用' };
      }
    };
    await assert.rejects(
      () => summarizeMessages(client, MESSAGES),
      (thrown) => thrown === error
    );
    assert.equal(calls.length, 0, status + ' 不应回退 chat');
  }
});

test('summarizeMessages（v2.72 自学习）：无内置白名单，原生返回 404 ERR_MODEL_UNAVAILABLE 后回退 chat 并记入 catalog', async () => {
  const calls = [];
  const catalog = createModelCatalogStore();
  const client = {
    defaultModel: 'gpt-6-luna',
    modelCatalog: catalog,
    async summarizeNative() {
      calls.push('native');
      throw new DuckError('model unavailable', {
        status: 404,
        type: 'ERR_MODEL_UNAVAILABLE',
        code: 'ERR_MODEL_UNAVAILABLE',
        transportStatus: 404,
        retriable: false
      });
    },
    async chat() {
      calls.push('chat');
      return { cleanContent: '- 回退摘要', model: 'gpt-6-luna', finishReason: 'stop' };
    }
  };
  const first = await summarizeMessages(client, MESSAGES);
  assert.deepEqual(calls, ['native', 'chat'], '首次乐观尝试原生，遇 404 回退 chat');
  assert.equal(first.native, false);
  assert.equal(first.fallbackReason, 'ERR_MODEL_UNAVAILABLE');
  assert.equal(first.text, '- 回退摘要');
  assert.equal(catalog.isNativeSummarizeUnsupported('gpt-6-luna'), true, '自学习应拉黑原生 summarize');

  // 第二次调用同一模型：跳过原生，直接走 chat
  const second = await summarizeMessages(client, MESSAGES);
  assert.deepEqual(calls, ['native', 'chat', 'chat'], '二次调用应跳过原生直接走 chat');
  assert.equal(second.native, false);
  assert.equal(second.fallbackReason, 'compaction_unsupported_model');
});
