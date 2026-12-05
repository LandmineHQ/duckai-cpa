/**
 * v2.66 对抗式回归：裸标题不算交付、compact 保留工具集、限流重试重装配、
 * stored toolset 哈希一致性、prefix-reuse 历史 chips、history 完整协议。
 *
 * 断言约定：
 *   - 交付只按 `message.files` 的 file part 计数，或按**完整协议**文本精确计数；
 *   - 不对 JSON 做 `includes('client-tools.pdf')` 之类的模糊匹配（指令文本也会命中）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { withServer, v1Request, adminRequest, makeConfig, collectSSE } from './helpers/test-server.js';
import { MockDuckClient } from './helpers/mock-duck.js';
import { assembleContextMessages } from '../src/app/session/context-assembly.js';
import { hashToolset, resolveEffectiveToolset, normalizeRequestedTools } from '../src/openai/tool-registry.js';
import { buildToolProtocol } from '../src/openai/tool-protocol.js';
import { createResponseStore } from '../src/openai/responses-store.js';
import { createHistoryStore } from '../src/history.js';
import { diffSession } from '../src/openai/authoritative-session.js';
import { OpenAIError } from '../src/openai/errors.js';

const READ_TOOL = {
  type: 'function',
  function: {
    name: 'read_file',
    description: '读取项目文件',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  }
};

const TOOLS = [{ name: 'read_file', description: '读取项目文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
const PROTOCOL = buildToolProtocol(TOOLS);
const LITERAL_TITLE = '请解释 [工具调用协议] 这个标题在文档里的含义';

function userTexts(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => message && message.role === 'user')
    .map((message) => (typeof message.content === 'string' ? message.content : ''));
}

function filesOf(messages, filename) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (total, message) =>
      total + (Array.isArray(message?.files) ? message.files.filter((file) => file && file.filename === filename).length : 0),
    0
  );
}

function countInline(messages, tools = TOOLS) {
  const protocol = buildToolProtocol(tools);
  return userTexts(messages).filter((text) => text.includes(protocol)).length;
}

function assertExactlyOneDelivery(messages, tools = TOOLS) {
  const pdf = filesOf(messages, 'client-tools.pdf');
  const inline = countInline(messages, tools);
  assert.ok((pdf === 1 && inline === 0) || (pdf === 0 && inline === 1), `工具交付必须恰好一次（pdf=${pdf} inline=${inline}）`);
  return pdf === 1 ? 'pdf' : 'inline';
}

function assertNoToolDelivery(messages, tools = TOOLS) {
  assert.equal(filesOf(messages, 'client-tools.pdf'), 0, '不应有 client-tools.pdf');
  assert.equal(countInline(messages, tools), 0, '不应有完整工具协议');
}

function assertSystemFirst(messages) {
  const firstUser = messages.findIndex((message) => message && message.role === 'user');
  if (firstUser < 0) return;
  for (let index = firstUser; index < messages.length; index += 1) {
    assert.notEqual(messages[index].role, 'system', `system 不得出现在第一条 user 之后（index=${index}）`);
  }
}

function limitError() {
  const error = new OpenAIError('input limit reached', {
    status: 413,
    type: 'invalid_request_error',
    code: 'input_limit_reached'
  });
  return error;
}

async function tempDir(prefix) {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/* ------------------------------------------------------------------ */
/* 1. 裸标题不是工具交付                                                */
/* ------------------------------------------------------------------ */

test('裸 [工具调用协议] 标题：chat 无工具 / tools:[] / 带工具均 200，不误判 500', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['ok-1'] });
  duck.enqueueChat({ textDeltas: ['ok-2'] });
  duck.enqueueChat({ textDeltas: ['ok-3'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const noTools = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: LITERAL_TITLE }] }
    });
    assert.equal(noTools.status, 200, noTools.text);
    assertNoToolDelivery(duck.calls.chat.at(-1).params.messages);

    const emptyTools = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: LITERAL_TITLE }], tools: [] }
    });
    assert.equal(emptyTools.status, 200, emptyTools.text);
    assertNoToolDelivery(duck.calls.chat.at(-1).params.messages);

    const withTools = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: LITERAL_TITLE }], tools: [READ_TOOL] }
    });
    assert.equal(withTools.status, 200, withTools.text);
    assert.equal(assertExactlyOneDelivery(duck.calls.chat.at(-1).params.messages), 'pdf');
  });
});

test('裸标题：responses 无工具 / 带工具均 200，工具恰一份 PDF', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['r1'] });
  duck.enqueueChat({ textDeltas: ['r2'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const noTools = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: LITERAL_TITLE }
    });
    assert.equal(noTools.status, 200, noTools.text);
    assertNoToolDelivery(duck.calls.chat.at(-1).params.messages);

    const withTools = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: LITERAL_TITLE, tools: [READ_TOOL] }
    });
    assert.equal(withTools.status, 200, withTools.text);
    assert.equal(assertExactlyOneDelivery(duck.calls.chat.at(-1).params.messages), 'pdf');
  });
});

test('裸标题 + tools PDF 失败：回退完整 inline 恰一次，不报双交付', async () => {
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages: [{ role: 'user', content: LITERAL_TITLE }],
    conversation: [{ role: 'user', content: LITERAL_TITLE }],
    historyMessages: [{ role: 'user', content: LITERAL_TITLE }],
    clientTools: TOOLS,
    toolsHash: hashToolset(TOOLS),
    pdfSpillConfig: { enabled: false },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true,
    toolsPdfFactory: async () => {
      throw new Error('pdf unavailable');
    }
  });
  assert.equal(assembled.delivery, 'inline');
  assert.equal(countInline(assembled.duckMessages), 1);
});

/* ------------------------------------------------------------------ */
/* 2. /v1/compact 保留 toolsHash，后续省略 tools 仍继承                 */
/* ------------------------------------------------------------------ */

test('chat：带工具 → /v1/compact → 同 session delta 省略 tools 仍恰一份交付', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['A1'] });
  duck.enqueueChat({ textDeltas: ['A2'] });
  const dataDir = await tempDir('qa-v266-compact-');
  const config = makeConfig();

  try {
    await withServer({ duck, dataDir, config }, async ({ baseUrl }) => {
      const first = await v1Request(baseUrl, '/v1/chat/completions', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-tools' },
        body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q1' }], tools: [READ_TOOL] }
      });
      assert.equal(first.status, 200, first.text);
      const beforeState = await createResponseStore({ dataDir, config, logger: null }).then((store) =>
        store.getConversation('sess-compact-tools')
      );
      const beforeToolsHash = beforeState?.toolsHash;
      assert.ok(beforeToolsHash, '首轮应持久化 toolsHash');

      const compact = await v1Request(baseUrl, '/v1/compact', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-tools' },
        body: {
          model: 'gpt-6-luna',
          messages: [
            { role: 'user', content: 'Q1' },
            { role: 'assistant', content: 'A1' },
            { role: 'user', content: 'Q2' },
            { role: 'assistant', content: 'A2' },
            { role: 'user', content: 'Q3' }
          ],
          keep_recent_messages: 2
        }
      });
      assert.equal(compact.status, 200, compact.text);

      const afterState = await createResponseStore({ dataDir, config, logger: null }).then((store) =>
        store.getConversation('sess-compact-tools')
      );
      assert.equal(afterState?.toolsHash, beforeToolsHash, 'compact 不得清空既有 toolsHash');

      const next = await v1Request(baseUrl, '/v1/chat/completions', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-tools' },
        body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q4' }] }
      });
      assert.equal(next.status, 200, next.text);
      assert.equal(assertExactlyOneDelivery(duck.calls.chat.at(-1).params.messages), 'pdf');
    });
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('responses：带工具 → /v1/compact → 同 session 省略 tools 仍恰一份交付', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['R1'] });
  duck.enqueueChat({ textDeltas: ['R2'] });
  const dataDir = await tempDir('qa-v266-compact-resp-');

  try {
    await withServer({ duck, dataDir }, async ({ baseUrl }) => {
      const first = await v1Request(baseUrl, '/v1/responses', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-resp' },
        body: { model: 'gpt-6-luna', input: 'Q1', tools: [READ_TOOL] }
      });
      assert.equal(first.status, 200, first.text);

      const compact = await v1Request(baseUrl, '/v1/compact', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-resp' },
        body: {
          model: 'gpt-6-luna',
          messages: [
            { role: 'user', content: 'Q1' },
            { role: 'assistant', content: 'A1' },
            { role: 'user', content: 'Q2' },
            { role: 'assistant', content: 'A2' },
            { role: 'user', content: 'Q3' }
          ],
          keep_recent_messages: 2
        }
      });
      assert.equal(compact.status, 200, compact.text);

      const next = await v1Request(baseUrl, '/v1/responses', {
        method: 'POST',
        headers: { 'x-session-id': 'sess-compact-resp' },
        body: { model: 'gpt-6-luna', input: 'Q4' }
      });
      assert.equal(next.status, 200, next.text);
      assert.equal(assertExactlyOneDelivery(duck.calls.chat.at(-1).params.messages), 'pdf');
    });
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* 3. context-limit 重试必须重新装配                                    */
/* ------------------------------------------------------------------ */

async function runRetryCase({ pathName, body, stream = false, sessionId, longHistory = false }) {
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['retry-ok'] });
  if (longHistory) duck.enqueueChat({ textDeltas: ['next-ok'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const headers = sessionId ? { 'x-session-id': sessionId } : {};
    const payload = stream ? { ...body, stream: true } : body;
    const res = stream
      ? await collectSSE(baseUrl, pathName, { headers, body: payload })
      : await v1Request(baseUrl, pathName, { method: 'POST', headers, body: payload });
    if (stream) {
      assert.equal(res.response.status, 200);
    } else {
      assert.equal(res.status, 200, res.text);
    }
    assert.equal(duck.calls.chat.length, 2, `限流后应恰好重试一次（实际 ${duck.calls.chat.length}）`);
    const retryMessages = duck.calls.chat[1].params.messages;
    assert.equal(assertExactlyOneDelivery(retryMessages), 'pdf');
    assertSystemFirst(retryMessages);
    if (longHistory) {
      assert.equal(filesOf(retryMessages, 'conversation-context.pdf'), 1, '长上下文重试仍必须带 context PDF');
    }
    return { duck, baseUrl, retryMessages };
  });
}

test('chat 非流式：input_limit 重试重新装配工具与上下文', async () => {
  const history = [];
  for (let index = 0; index < 6; index += 1) {
    history.push({ role: 'user', content: `长问题 ${index} ${'甲'.repeat(400)}` });
    history.push({ role: 'assistant', content: `长回答 ${index} ${'乙'.repeat(400)}` });
  }
  history.push({ role: 'user', content: '当前问题' });
  const config = makeConfig({ context: { maxInputChars: 3000, maxMessages: 40, onLimit: 'trim' } });
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['retry-ok'] });

  await withServer({ duck, config }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: history, tools: [READ_TOOL] }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(duck.calls.chat.length, 2);
    const retryMessages = duck.calls.chat[1].params.messages;
    assert.equal(assertExactlyOneDelivery(retryMessages), 'pdf');
    assertSystemFirst(retryMessages);
  });
});

test('chat 流式：input_limit 重试重新装配工具', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['retry-ok'] });
  await withServer({ duck }, async ({ baseUrl }) => {
    const { response } = await collectSSE(baseUrl, '/v1/chat/completions', {
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q1' }], tools: [READ_TOOL], stream: true }
    });
    assert.equal(response.status, 200);
    assert.equal(duck.calls.chat.length, 2);
    assert.equal(assertExactlyOneDelivery(duck.calls.chat[1].params.messages), 'pdf');
  });
});

test('responses 非流式：input_limit 重试重新装配工具', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['retry-ok'] });
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: 'Q1', tools: [READ_TOOL] }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(duck.calls.chat.length, 2);
    const retryMessages = duck.calls.chat[1].params.messages;
    assert.equal(assertExactlyOneDelivery(retryMessages), 'pdf');
    assertSystemFirst(retryMessages);
  });
});

test('responses 流式：input_limit 重试重新装配工具', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['retry-ok'] });
  await withServer({ duck }, async ({ baseUrl }) => {
    const { response } = await collectSSE(baseUrl, '/v1/responses', {
      body: { model: 'gpt-6-luna', input: 'Q1', tools: [READ_TOOL], stream: true }
    });
    assert.equal(response.status, 200);
    assert.equal(duck.calls.chat.length, 2);
    assert.equal(assertExactlyOneDelivery(duck.calls.chat[1].params.messages), 'pdf');
  });
});

test('chat 重试后下一轮：canonical 完整、可复用且不 409', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ error: limitError() });
  duck.enqueueChat({ textDeltas: ['A1'] });
  duck.enqueueChat({ textDeltas: ['A2'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const first = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-retry-next' },
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q1' }], tools: [READ_TOOL] }
    });
    assert.equal(first.status, 200, first.text);

    const second = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-retry-next' },
      body: {
        model: 'gpt-6-luna',
        messages: [
          { role: 'user', content: 'Q1' },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: 'Q2' }
        ]
      }
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(assertExactlyOneDelivery(duck.calls.chat.at(-1).params.messages), 'pdf');
    assert.match(userTexts(duck.calls.chat.at(-1).params.messages).join('\n'), /Q1/);
    assert.match(userTexts(duck.calls.chat.at(-1).params.messages).join('\n'), /Q2/);
  });
});

/* ------------------------------------------------------------------ */
/* 4. stored toolset 哈希/定义一致性                                    */
/* ------------------------------------------------------------------ */

test('stored toolset：record hash 错配 / 内容 hash 错配 / 非法定义均 409', async () => {
  const tools = TOOLS;
  const toolsHash = hashToolset(tools);
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: undefined,
        toolsProvided: false,
        previousToolsHash: toolsHash,
        lookupToolset: async () => ({ toolsHash: 't1-deadbeef', tools, pdfB64: null })
      }),
    (error) => error.status === 409 && error.code === 'session_tools_unavailable'
  );
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: undefined,
        toolsProvided: false,
        previousToolsHash: toolsHash,
        lookupToolset: async () => ({
          toolsHash,
          tools: [{ name: 'other_tool', description: 'other', parameters: { type: 'object', properties: {} } }],
          pdfB64: null
        })
      }),
    (error) => error.status === 409 && error.code === 'session_tools_unavailable'
  );
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: undefined,
        toolsProvided: false,
        previousToolsHash: hashToolset([{ name: 'dup', description: '', parameters: {} }, { name: 'dup', description: '', parameters: {} }]),
        lookupToolset: async () => ({
          toolsHash: hashToolset([{ name: 'dup', description: '', parameters: {} }, { name: 'dup', description: '', parameters: {} }]),
          tools: [{ name: 'dup', description: '', parameters: {} }, { name: 'dup', description: '', parameters: {} }],
          pdfB64: null
        })
      }),
    (error) => error.status === 409 && error.code === 'session_tools_unavailable'
  );
});

test('stored toolset：record 内容合法且 hash 一致时可恢复', async () => {
  const tools = TOOLS;
  const toolsHash = hashToolset(tools);
  const resolved = await resolveEffectiveToolset({
    rawTools: undefined,
    toolsProvided: false,
    previousToolsHash: toolsHash,
    lookupToolset: async () => ({ toolsHash, tools, pdfB64: null })
  });
  assert.equal(resolved.source, 'inherited');
  assert.equal(resolved.toolsHash, toolsHash);
  assert.equal(resolved.tools.length, 1);
  assert.equal(resolved.tools[0].name, 'read_file');
});

test('handler：stored 定义 hash 错配 → 409 且零上游调用', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['should not happen'] });
  await withServer({ duck }, async ({ baseUrl, dataDir, config }) => {
    const store = await createResponseStore({ dataDir, config, logger: null });
    const toolsHash = hashToolset(TOOLS);
    await store.saveConversation({
      sessionKey: 'sess-store-mismatch',
      model: 'gpt-6-luna',
      mode: 'chat',
      systemPrompt: 'sys',
      canonical: [{ role: 'user', content: 'Q1' }],
      upstream: [{ role: 'user', content: 'Q1' }],
      toolsHash,
      epoch: 0
    });
    // 故意把记录写坏：hash 保留但定义换成另一套
    await store.saveToolset({
      toolsHash,
      tools: [{ name: 'other_tool', description: 'other', parameters: { type: 'object', properties: {} } }],
      protocolText: 'corrupted'
    });

    const res = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-store-mismatch' },
      body: {
        model: 'gpt-6-luna',
        messages: [
          { role: 'user', content: 'Q1' },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: 'Q2' }
        ]
      }
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(JSON.parse(res.text).error.code, 'session_tools_unavailable');
    assert.equal(duck.calls.chat.length, 0, '损坏工具集不得发上游');
  });
});

/* ------------------------------------------------------------------ */
/* 5. prefix-reuse 保留历史 PDF chips                                   */
/* ------------------------------------------------------------------ */

test('prefix-reuse：历史仍显示 client-tools.pdf / conversation-context.pdf chips', async () => {
  const big = 'C'.repeat(22000);
  const history = [
    { role: 'user', content: big },
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'Q2' }
  ];
  const first = await assembleContextMessages({
    kind: 'chat',
    duckMessages: [
      { role: 'user', content: big },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2' }
    ],
    conversation: history,
    historyMessages: history,
    clientTools: TOOLS,
    toolsHash: hashToolset(TOOLS),
    pdfSpillConfig: { enabled: true, inputCharLimit: 20000, maxPages: 15, toolsMaxPages: 1 },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true
  });
  assert.equal(first.delivery, 'pdf');
  assert.equal(filesOf(first.duckMessages, 'client-tools.pdf'), 1);
  assert.equal(filesOf(first.duckMessages, 'conversation-context.pdf'), 1);

  // 下一轮：旧上游快照已含两份 PDF，走 preserveExistingDelivery（prefix-reuse）。
  const nextHistory = [...history, { role: 'assistant', content: 'A2' }, { role: 'user', content: 'Q3' }];
  const second = await assembleContextMessages({
    kind: 'chat',
    duckMessages: [...first.duckMessages, { role: 'assistant', content: 'A2' }, { role: 'user', content: 'Q3' }],
    conversation: nextHistory,
    historyMessages: nextHistory,
    clientTools: TOOLS,
    toolsHash: hashToolset(TOOLS),
    pdfSpillConfig: { enabled: true, inputCharLimit: 20000, maxPages: 15, toolsMaxPages: 1 },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true,
    preserveExistingDelivery: true,
    conversationChain: 'prefix-reuse'
  });
  assert.equal(second.delivery, 'pdf');
  const firstUser = second.displayMessages.find((message) => message.role === 'user');
  assert.ok(Array.isArray(firstUser?.files) && firstUser.files.length === 2, '两条 PDF chip 都要保留');
  assert.deepEqual(firstUser.files.map((file) => file.filename).sort(), [
    'client-tools.pdf',
    'conversation-context.pdf'
  ]);
  assert.ok(!JSON.stringify(second.displayMessages).includes('JVBERi'), '历史不得含 PDF base64');
  assert.ok(second.injection.contextPdf, 'context 元数据不应丢失');
  assert.equal(second.injection.contextPdf.reused, true);
  assert.equal(second.injection.contextPdfReused, true);
  // firstUserContent = 实际发给上游的首条 user 文本；context PDF 溢出后是 hot user，
  // 原始 big 已移入 conversation-context.pdf，不应再出现在热输入里。
  const firstUpstreamUser = first.duckMessages.find((message) => message.role === 'user');
  assert.equal(first.injection.firstUserContent, firstUpstreamUser.content);
  assert.ok(firstUpstreamUser.content.includes('Q2'), '首轮热输入应是最后一条 user');
  const secondUpstreamUser = second.duckMessages.find((message) => message.role === 'user');
  assert.equal(second.injection.firstUserContent, secondUpstreamUser.content);
  assert.ok(secondUpstreamUser.content.includes('Q2'), 'prefix-reuse 应保持同一热输入');
  assert.ok(!secondUpstreamUser.content.includes(big.slice(0, 32)), '旧长文本应只在 context PDF 内');
});

/* ------------------------------------------------------------------ */
/* 6. history 保留完整 inline 协议                                      */
/* ------------------------------------------------------------------ */

test('history：>30k 合法 inline 协议完整保留，firstUserContent 不截断', async () => {
  const dataDir = await tempDir('qa-v266-history-full-');
  const config = makeConfig();
  try {
    const history = await createHistoryStore({ dataDir, config, logger: null });
    const decoder = Buffer.from('x'.repeat(48)).toString('base64');
    const bigSchema = { type: 'object', properties: {} };
    for (let index = 0; index < 40; index += 1) {
      bigSchema.properties[`field_${index}`] = { type: 'string', description: decoder.repeat(22) };
    }
    const protocol = buildToolProtocol([{ name: 'big_tool', description: 'big', parameters: bigSchema }]);
    assert.ok(protocol.length > 30000, `协议需超过旧 30k 上限，实际 ${protocol.length}`);
    assert.ok(protocol.length < 1024 * 1024);

    history.record({
      sessionKey: 'sess-history-full',
      model: 'gpt-6-luna',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok' }
      ],
      injection: {
        injected: true,
        clientTools: ['big_tool'],
        protocolText: protocol,
        firstUserContent: `hi\n\n${protocol}`,
        protocolKind: 'text-fallback',
        upstreamMessageCount: 2,
        chain: 'stateless'
      }
    });
    const list = history.list();
    const item = list.groups.flatMap((group) => group.items).find((entry) => entry.sessionKey === 'sess-history-full');
    assert.ok(item);
    const detail = history.get(item.id);
    assert.equal(detail.injection.protocolText.length, protocol.length, '协议必须逐字完整');
    assert.equal(detail.injection.protocolText, protocol);
    assert.ok(detail.injection.firstUserContent.endsWith(protocol.slice(-64)));
    // 前端现有类型只支持 client-tools-pdf / text，不为新枚举强制重建前端。
    assert.equal(detail.injection.protocolKind, 'text');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* 7. Responses 多 system：第三轮仍 prefix-reuse（审查候选则验证）       */
/* ------------------------------------------------------------------ */

test('responses 多 system：第三轮省略 system 仍 prefix-reuse 且 epoch 不额外递增', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['A1'] });
  duck.enqueueChat({ textDeltas: ['A2'] });
  duck.enqueueChat({ textDeltas: ['A3'] });
  await withServer({ duck }, async ({ baseUrl, dataDir, config }) => {
    const store = await createResponseStore({ dataDir, config, logger: null });
    const first = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-multi-system' },
      body: {
        model: 'gpt-6-luna',
        input: [
          { role: 'system', content: 'first system' },
          { role: 'user', content: 'Q1' }
        ]
      }
    });
    assert.equal(first.status, 200, first.text);
    const firstId = JSON.parse(first.text).id;
    const state1 = await store.getConversation('sess-multi-system');
    assert.equal(state1?.epoch ?? 0, 0);

    const second = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-multi-system' },
      body: {
        model: 'gpt-6-luna',
        previous_response_id: firstId,
        input: [
          { role: 'system', content: 'second system' },
          { role: 'user', content: 'Q2' }
        ]
      }
    });
    assert.equal(second.status, 200, second.text);
    const secondPayload = JSON.parse(second.text);
    const secondId = secondPayload.id;
    assert.equal(secondPayload.output_text, 'A2');
    const state2 = await store.getConversation('sess-multi-system');
    assert.equal(
      state2?.epoch ?? 0,
      (state1?.epoch ?? 0) + 1,
      '新增 system 必须让 epoch 递增一次'
    );
    assert.equal(state2?.systemPrompt, 'first system\n\nsecond system');
    const secondRecord = await store.get(secondId);
    assert.equal(secondRecord?.systemPrompt, state2?.systemPrompt, 'response 记录应保存合并后的 system');

    const third = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-multi-system' },
      body: { model: 'gpt-6-luna', previous_response_id: secondId, input: 'Q3' }
    });
    assert.equal(third.status, 200, third.text);
    assert.equal(JSON.parse(third.text).output_text, 'A3');
    const state3 = await store.getConversation('sess-multi-system');
    assert.equal(
      state3?.epoch ?? 0,
      state2?.epoch ?? 0,
      `省略 system 不应被判定为 system 变化（epoch ${state2?.epoch} → ${state3?.epoch}）`
    );
    assert.equal(state3?.systemPrompt, state2?.systemPrompt, '省略 system 应沿用会话前缀');
    const thirdUsers = (state3?.canonical || [])
      .filter((message) => message.role === 'user')
      .map((message) => message.content);
    assert.deepEqual(thirdUsers, ['Q1', 'Q2', 'Q3'], '缺省 epoch 不得触发隐式 fork 清空 canonical');

    // 上游真实请求：第三轮必须包含两段 system 与完整历史，而不是只剩 Q3。
    const turn2 = duck.calls.chat[1].params.messages;
    const turn3 = duck.calls.chat[2].params.messages;
    assert.deepEqual(turn3.slice(0, turn2.length), turn2, '第三轮应复用第二轮上游前缀');
    const turn3Text = JSON.stringify(turn3);
    for (const expected of ['first system', 'second system', 'Q1', 'Q2', 'Q3']) {
      assert.ok(turn3Text.includes(expected), `第三轮上游应包含 ${expected}`);
    }
  });
});

test('diffSession：缺省 epoch 不是显式 0，显式 0 才触发 fork', () => {
  const state = {
    epoch: 1,
    canonical: [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' }
    ],
    client: [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' }
    ]
  };
  for (const requestedEpoch of [null, undefined, '']) {
    const diff = diffSession({ state, incoming: [{ role: 'user', content: 'Q2' }], requestedEpoch });
    assert.notEqual(diff.mode, 'fork', `缺省 epoch (${String(requestedEpoch)}) 不得 fork`);
    assert.deepEqual(
      diff.canonical.map((message) => message.content),
      ['Q1', 'A1', 'Q2'],
      '缺省 epoch 应 append 到 canonical'
    );
    assert.equal(diff.epoch, 1);
  }
  for (const requestedEpoch of [0, '0']) {
    const diff = diffSession({ state, incoming: [{ role: 'user', content: 'Q2' }], requestedEpoch });
    assert.equal(diff.mode, 'fork', `显式 epoch ${String(requestedEpoch)} 应保留 fork 语义`);
    assert.deepEqual(diff.canonical.map((message) => message.content), ['Q2']);
  }
});
