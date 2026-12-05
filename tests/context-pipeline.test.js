/**
 * v2.66：客户端工具 + 长上下文记忆统一流水线回归测试。
 *
 * 重点验证“工具不会静默丢失”：
 *   - 完整协议不截断；超限明确 413 且不打上游；
 *   - tools PDF 失败/超页 → 完整 inline 恰一份；
 *   - 无 user → 仅 upstream 的 carrier，历史不伪造；
 *   - 同名不同内容替换、同内容幂等；
 *   - 省略 tools 继承、`tools:[]` 清空、非空定义丢失 409；
 *   - toolset 重启后可恢复，prune 不删活跃引用；
 *   - 上游 file part 只含 duck.ai 合法字段。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { withServer, v1Request, collectSSE, adminRequest, makeConfig } from './helpers/test-server.js';
import { MockDuckClient } from './helpers/mock-duck.js';
import { assembleContextMessages } from '../src/app/session/context-assembly.js';
import {
  canReuseUpstreamPrefix,
  inspectToolDelivery,
  planContextMemory
} from '../src/app/session/context-planning.js';
import {
  emptyToolsetHash,
  hashToolset,
  resolveEffectiveToolset
} from '../src/openai/tool-registry.js';
import { buildToolProtocol, MAX_PROTOCOL_CHARS, TOOL_PROTOCOL_LIMITS } from '../src/openai/tool-protocol.js';import { PdfCapacityError } from '../src/openai/context-pdf.js';
import { openDatabase } from '../src/db.js';
import {
  attachManagedPdfFile,
  inspectManagedDelivery,
  hashArtifact,
  hashConversationPrefix
} from '../src/openai/context-spill.js';
import { createResponseStore } from '../src/openai/responses-store.js';
import { buildUpstreamMessages } from '../src/duck/index.js';
import { createHistoryStore } from '../src/history.js';

const READ_TOOL = {
  type: 'function',
  function: {
    name: 'read_file',
    description: '读取项目文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径' } },
      required: ['path']
    }
  }
};

const WRITE_TOOL = {
  type: 'function',
  function: {
    name: 'write_file',
    description: '写入项目文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content']
    }
  }
};

function canonicalTools(tools) {
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters
  }));
}

function pdfFile(filename, b64) {
  return {
    mimeType: 'application/pdf',
    filename,
    b64,
    pages: 1,
    bytes: Buffer.from(b64, 'base64').length
  };
}

/** 统计上游快照里的 tools PDF file part（不把指令文本里的文件名当成附件）。 */
function countToolsFiles(messages) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (total, message) =>
      total +
      (Array.isArray(message?.files) ? message.files : []).filter(
        (file) => file && (file.artifactKind === 'client-tools' || file.filename === 'client-tools.pdf')
      ).length,
    0
  );
}

/** 统计上游快照里的 context PDF file part。 */
function countContextFiles(messages) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (total, message) =>
      total +
      (Array.isArray(message?.files) ? message.files : []).filter(
        (file) => file && (file.artifactKind === 'context' || file.filename === 'conversation-context.pdf')
      ).length,
    0
  );
}

function userTexts(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => message && message.role === 'user')
    .map((message) => (typeof message.content === 'string' ? message.content : ''));
}

/** 完整 inline 协议出现次数（裸标题不算）。 */
function countInlineProtocol(messages, tools = canonicalTools([READ_TOOL])) {
  const protocol = buildToolProtocol(tools);
  return userTexts(messages).filter((text) => text.includes(protocol)).length;
}

/** 断言有工具时恰一种交付；返回 'pdf' | 'inline'。 */
function assertExactlyOneToolDelivery(messages, tools = canonicalTools([READ_TOOL])) {
  const pdf = countToolsFiles(messages);
  const inline = countInlineProtocol(messages, tools);
  assert.ok(
    (pdf === 1 && inline === 0) || (pdf === 0 && inline === 1),
    `必须恰好一种工具交付（pdf=${pdf}, inline=${inline}）`
  );
  return pdf === 1 ? 'pdf' : 'inline';
}

/** 断言上游消息里 system 全部在第一条 user 之前。 */
function assertSystemBeforeUsers(messages) {
  const firstUser = messages.findIndex((message) => message && message.role === 'user');
  const systemIndexes = messages
    .map((message, index) => (message && message.role === 'system' ? index : -1))
    .filter((index) => index >= 0);
  if (firstUser < 0 || !systemIndexes.length) return;
  assert.ok(
    Math.max(...systemIndexes) < firstUser,
    `system 必须位于第一条 user 之前（system=${systemIndexes.join(',')}, firstUser=${firstUser}）`
  );
}

/** 极简 upstream 装配：避免测试依赖 handler 的完整前置流程。 */
function duckMessagesFor(conversation, systemPrompt = '') {
  const list = [];
  if (systemPrompt) list.push({ role: 'system', content: systemPrompt });
  list.push(...conversation.map((message) => ({ ...message })));
  return list;
}

test('上游 file part：只含 duck.ai 合法字段，内部 artifact 元数据不外泄', async () => {
  const duckMessages = duckMessagesFor([{ role: 'user', content: '读取文件' }]);
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages,
    conversation: [{ role: 'user', content: '读取文件' }],
    historyMessages: duckMessages,
    clientTools: canonicalTools([READ_TOOL]),
    toolsHash: hashToolset(canonicalTools([READ_TOOL])),
    pdfSpillConfig: { enabled: false },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true
  });
  assert.equal(assembled.delivery, 'pdf');
  const upstream = buildUpstreamMessages(assembled.duckMessages);
  const filePart = upstream
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((part) => part && part.type === 'file');
  assert.ok(filePart, '应存在 file part');
  assert.deepEqual(Object.keys(filePart).sort(), ['content', 'encoding', 'filename', 'mimeType', 'type']);
  assert.equal(filePart.encoding, 'base64');
  assert.equal(filePart.mimeType, 'application/pdf');
  assert.equal(filePart.filename, 'client-tools.pdf');
});

test('tools PDF 失败：完整 inline 恰好一次，且上下文 PDF 独立成功', async () => {
  const big = 'A'.repeat(25000);
  const conversation = [
    { role: 'user', content: big },
    { role: 'assistant', content: 'old' },
    { role: 'user', content: '当前问题' }
  ];
  const tools = canonicalTools([READ_TOOL, WRITE_TOOL]);
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages: duckMessagesFor(conversation),
    conversation,
    historyMessages: conversation,
    clientTools: tools,
    toolsHash: hashToolset(tools),
    pdfSpillConfig: { enabled: true, inputCharLimit: 20000 },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true,
    toolsPdfFactory: async () => {
      throw new Error('font missing');
    }
  });
  assert.equal(assembled.delivery, 'inline');
  const protocol = buildToolProtocol(tools);
  const userTexts = assembled.duckMessages
    .filter((message) => message.role === 'user')
    .map((message) => String(message.content || ''));
  const occurrences = userTexts.join('\n').split(protocol).length - 1;
  assert.equal(occurrences, 1, '完整协议应恰好出现一次');
  assert.ok(userTexts.join('\n').includes('write_file'), '末尾工具也必须存在');
  const contextPdf = assembled.memoryManifest.contextPdf;
  assert.ok(contextPdf, '上下文 PDF 不应被工具失败连带撤销');
  assert.ok(assembled.logPatch.contextPdf);
  assert.equal(assembled.logPatch.toolsPdf, undefined, '日志不得虚报 tools PDF');
});

test('上下文 PDF 失败：工具 PDF 仍独立交付', async () => {
  const big = 'B'.repeat(25000);
  const conversation = [
    { role: 'user', content: big },
    { role: 'assistant', content: 'old' },
    { role: 'user', content: '当前问题' }
  ];
  const tools = canonicalTools([READ_TOOL]);
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages: duckMessagesFor(conversation),
    conversation,
    historyMessages: conversation,
    clientTools: tools,
    toolsHash: hashToolset(tools),
    pdfSpillConfig: { enabled: true, inputCharLimit: 20000 },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true,
    contextPdfFactory: async () => {
      throw new Error('pdf renderer unavailable');
    }
  });
  assert.equal(assembled.delivery, 'pdf');
  assert.equal(assembled.memoryManifest.contextPdf, null);
  assert.ok(assembled.logPatch.toolsPdf, '工具 PDF 应真实交付');
  const file = assembled.duckMessages
    .flatMap((message) => (Array.isArray(message.files) ? message.files : []))
    .find((entry) => entry.filename === 'client-tools.pdf');
  assert.ok(file);
});

test('无 user：仅 upstream carrier 交付工具，历史不伪造用户消息', async () => {
  const messages = [{ role: 'assistant', content: '（上一轮仅有图片输出）' }];
  const tools = canonicalTools([READ_TOOL]);
  const assembled = await assembleContextMessages({
    kind: 'responses',
    duckMessages: messages,
    conversation: messages,
    historyMessages: messages,
    clientTools: tools,
    toolsHash: hashToolset(tools),
    pdfSpillConfig: { enabled: false },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true
  });
  assert.equal(assembled.memoryManifest.carrierCreated, true);
  assert.equal(assembled.delivery, 'pdf');
  const carrier = assembled.duckMessages.find((message) => message.role === 'user');
  assert.ok(carrier, 'upstream 必须有 carrier');
  assert.ok(Array.isArray(carrier.files) && carrier.files.length === 1);
  assert.equal(assembled.displayMessages, messages, '历史不应出现 carrier');
  assert.ok(!JSON.stringify(assembled.displayMessages).includes('本会话暂无用户文本输入'));
});

test('工具协议：大 schema 不截断，超限 413 而不是部分工具', () => {
  const bigSchema = {
    type: 'object',
    properties: Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`field_${index}`, { type: 'string', description: 'x'.repeat(400) }])
    )
  };
  const tools = [
    { name: 'first_tool', description: 'first', parameters: bigSchema },
    { name: 'last_tool', description: 'last', parameters: { type: 'object', properties: { q: { type: 'string' } } } }
  ];
  const protocol = buildToolProtocol(tools);
  assert.ok(protocol.includes('first_tool'));
  assert.ok(protocol.includes('last_tool'), '末尾工具不能被截断');
  assert.ok(protocol.length > 12 * 1024, '应超过旧的 12KiB 静默截断阈值');

  const huge = [
    {
      name: 'huge_tool',
      description: 'huge',
      parameters: {
        type: 'object',
        properties: {
          payload: { type: 'string', description: 'y'.repeat(MAX_PROTOCOL_CHARS + 1024) }
        }
      }
    }
  ];
  assert.throws(
    () => buildToolProtocol(huge),
    (error) => error.status === 413 && error.code === 'tools_schema_too_large'
  );
  assert.equal(TOOL_PROTOCOL_LIMITS.maxTools, 64);
});

test('非法 function 工具：明确 400，不静默丢弃', async () => {
  await assert.rejects(
    () => resolveEffectiveToolset({ rawTools: [{ type: 'function', function: { name: 'bad name!' } }] }),
    (error) => error.status === 400 && error.code === 'invalid_tools'
  );
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: [{ type: 'function', function: { name: 'ok_name', parameters: 'not-an-object' } }]
      }),
    (error) => error.status === 400 && error.code === 'invalid_tools'
  );
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: [
          { type: 'function', function: { name: 'same_name' } },
          { type: 'function', function: { name: 'same_name' } }
        ]
      }),
    (error) => error.status === 400 && error.code === 'invalid_tools',
    '重复工具名会让后一个定义静默消失'
  );
  await assert.rejects(
    () =>
      resolveEffectiveToolset({
        rawTools: [{ type: 'function', function: { name: 'long_desc', description: 'd'.repeat(2001) } }]
      }),
    (error) => error.status === 400 && error.code === 'invalid_tools',
    '超长描述不得静默截断'
  );
});

test('附件判重：同内容幂等、同名不同内容替换', () => {
  const first = pdfFile('client-tools.pdf', Buffer.from('AAAA').toString('base64'));
  const sameContent = pdfFile('client-tools.pdf', Buffer.from('AAAA').toString('base64'));
  const changed = pdfFile('client-tools.pdf', Buffer.from('BBBB').toString('base64'));

  const initial = [{ role: 'user', content: 'hi' }];
  const one = attachManagedPdfFile(initial, first, { kind: 'client-tools' });
  assert.equal(one.attached, true);
  assert.equal(one.messages[0].files.length, 1);

  const duplicate = attachManagedPdfFile(one.messages, sameContent, { kind: 'client-tools' });
  assert.equal(duplicate.messages[0].files.length, 1, '同内容不应重复追加');

  const replaced = attachManagedPdfFile(one.messages, changed, { kind: 'client-tools' });
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.messages[0].files.length, 1);
  assert.equal(hashArtifact(replaced.messages[0].files[0]), hashArtifact(changed));
});

test('前缀复用判定：交付缺失/重复/只有标题都要求重建', () => {
  const tools = canonicalTools([READ_TOOL]);
  const protocol = buildToolProtocol(tools);
  const base = {
    toolsHash: hashToolset(tools),
    systemPrompt: 'sys'
  };
  const pdfUpstream = [{ role: 'user', content: 'hi', files: [pdfFile('client-tools.pdf', Buffer.from('x').toString('base64'))] }];
  assert.equal(
    canReuseUpstreamPrefix({ ...base, previousRecord: { upstream: pdfUpstream, toolsHash: base.toolsHash, systemPrompt: 'sys' }, clientTools: tools }).reuse,
    true
  );

  const inlineUpstream = [{ role: 'user', content: `hi\n\n${protocol}` }];
  assert.equal(
    canReuseUpstreamPrefix({ ...base, previousRecord: { upstream: inlineUpstream, toolsHash: base.toolsHash, systemPrompt: 'sys' }, clientTools: tools }).reuse,
    true
  );

  const titleOnly = [{ role: 'user', content: 'hi\n\n[工具调用协议]（用户自己粘贴的标题）' }];
  assert.deepEqual(
    canReuseUpstreamPrefix({ ...base, previousRecord: { upstream: titleOnly, toolsHash: base.toolsHash, systemPrompt: 'sys' }, clientTools: tools }),
    { reuse: false, reason: 'tool_delivery_mismatch' }
  );

  const missing = [{ role: 'user', content: 'hi' }];
  assert.equal(
    canReuseUpstreamPrefix({ ...base, previousRecord: { upstream: missing, toolsHash: base.toolsHash, systemPrompt: 'sys' }, clientTools: tools }).reuse,
    false
  );
  assert.equal(inspectToolDelivery(missing, tools).ok, false);
});

test('工具集继承：省略继承、空数组清空、空集不 409', async () => {
  const tools = canonicalTools([READ_TOOL]);
  const stored = new Map([[hashToolset(tools), { toolsHash: hashToolset(tools), tools }]]);
  const lookup = async (hash) => stored.get(hash) || null;

  const inherited = await resolveEffectiveToolset({ toolsProvided: false, previousToolsHash: hashToolset(tools), lookupToolset: lookup });
  assert.equal(inherited.source, 'inherited');
  assert.equal(inherited.tools.length, 1);

  const cleared = await resolveEffectiveToolset({ rawTools: [], toolsProvided: true, previousToolsHash: hashToolset(tools), lookupToolset: lookup });
  assert.equal(cleared.tools.length, 0);
  assert.equal(cleared.toolsHash, emptyToolsetHash());

  const emptyInherited = await resolveEffectiveToolset({
    toolsProvided: false,
    previousToolsHash: emptyToolsetHash(),
    lookupToolset: async () => {
      throw new Error('should not query for empty toolset');
    }
  });
  assert.equal(emptyInherited.tools.length, 0);

  await assert.rejects(
    () => resolveEffectiveToolset({ toolsProvided: false, previousToolsHash: hashToolset(tools), lookupToolset: async () => null }),
    (error) => error.status === 409 && error.code === 'session_tools_unavailable'
  );
});

test('记忆计划：覆盖前缀匹配才复用，hot 超限则重新溢出', () => {
  const messages = [
    { role: 'user', content: 'A'.repeat(30000) },
    { role: 'assistant', content: 'old' },
    { role: 'user', content: 'Q2' }
  ];
  const covered = 2;
  const storedPdf = {
    pdfB64: 'JVBERi0x',
    coveredCount: covered,
    coveredHash: hashConversationPrefix(messages.slice(0, covered)),
    pages: 2,
    bytes: 100
  };
  const plan = planContextMemory({
    conversation: messages,
    systemPrompt: '',
    pdfSpillConfig: { inputCharLimit: 20000 },
    storedPdf,
    kind: 'chat'
  });
  assert.equal(plan.pdfReuse, true);
  assert.equal(plan.pdfHot.length, 1);

  const mismatch = planContextMemory({
    conversation: messages,
    systemPrompt: '',
    pdfSpillConfig: { inputCharLimit: 20000 },
    storedPdf: { ...storedPdf, coveredHash: 'deadbeef' },
    kind: 'chat'
  });
  assert.equal(mismatch.pdfReuse, false);
});

test('tools PDF 超页（PdfCapacityError）：回退完整 inline，且不误报 tools PDF', async () => {
  const tools = canonicalTools([READ_TOOL, WRITE_TOOL]);
  const assembled = await assembleContextMessages({
    kind: 'chat',
    duckMessages: duckMessagesFor([{ role: 'user', content: 'Q1' }]),
    conversation: [{ role: 'user', content: 'Q1' }],
    historyMessages: [{ role: 'user', content: 'Q1' }],
    clientTools: tools,
    toolsHash: hashToolset(tools),
    pdfSpillConfig: { enabled: false },
    inputCharLimit: 20000,
    scopeKey: null,
    responseStore: null,
    storedPdf: null,
    reuseStoredPdf: false,
    useClientToolsPdf: true,
    toolsPdfFactory: async () => {
      throw new PdfCapacityError('tools pdf exceeds 4 pages', { pages: 5, maxPages: 4 });
    }
  });
  assert.equal(assembled.delivery, 'inline');
  assert.equal(assembled.logPatch.toolsPdf, undefined);
  assert.equal(assembled.logPatch.protocolInjected, true);
  assert.ok(assembled.injection.protocolKind === 'text-fallback');
  const protocol = buildToolProtocol(tools);
  const occurrences = assembled.duckMessages
    .filter((message) => message.role === 'user')
    .map((message) => String(message.content || ''))
    .join('\n')
    .split(protocol).length - 1;
  assert.equal(occurrences, 1, '超页回退的完整协议只能出现一次');
});

test('默认 context PDF：持久化到 scope，历史仍是 hot 视图 + 脱敏 chip', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-v266-ctxpdf-'));
  try {
    const responseStore = await createResponseStore({ dataDir, config: {}, logger: null });
    const big = 'C'.repeat(24000);
    const conversation = [
      { role: 'user', content: big },
      { role: 'assistant', content: '旧回答' },
      { role: 'user', content: '当前问题' }
    ];
    const assembled = await assembleContextMessages({
      kind: 'chat',
      duckMessages: duckMessagesFor(conversation),
      conversation,
      historyMessages: conversation,
      clientTools: [],
      toolsHash: emptyToolsetHash(),
      pdfSpillConfig: { enabled: true, inputCharLimit: 20000 },
      inputCharLimit: 20000,
      scopeKey: 'chat:session:qa-v266-ctxpdf',
      responseStore,
      storedPdf: null,
      reuseStoredPdf: false,
      useClientToolsPdf: false
    });
    assert.ok(assembled.memoryManifest.contextPdf, '应生成 context PDF');
    const stored = await responseStore.getContextPdf('chat:session:qa-v266-ctxpdf');
    assert.ok(stored?.pdfB64, 'context PDF 应持久化');
    assert.equal(stored.coveredCount, 2);

    const upstreamFile = assembled.duckMessages
      .flatMap((message) => (Array.isArray(message.files) ? message.files : []))
      .find((file) => file.filename === 'conversation-context.pdf');
    assert.ok(upstreamFile?.b64);
    const display = assembled.displayMessages;
    assert.equal(display.at(-1).content, '当前问题');
    const chip = display
      .flatMap((message) => (Array.isArray(message.files) ? message.files : []))
      .find((file) => file.filename === 'conversation-context.pdf');
    assert.ok(chip, '历史应保留 PDF chip 元数据');
    assert.equal(chip.b64, undefined, '历史不得保存 base64');
    // chip.text 是既有契约（供历史弹窗查看 PDF 内容）；旧对话不得进入历史消息正文。
    const displayText = display.map((message) => String(message.content || '')).join('\n');
    assert.ok(!displayText.includes(big.slice(0, 100)), '旧对话正文不应进入历史 hot 视图');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('toolsets 持久化：重启后可恢复定义/协议/PDF，prune 保留活跃引用', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-v266-toolsets-'));
  try {
    const tools = canonicalTools([READ_TOOL, WRITE_TOOL]);
    const toolsHash = hashToolset(tools);
    const protocolText = buildToolProtocol(tools);
    const pdfB64 = Buffer.from('%PDF-1.4 demo').toString('base64');

    const first = await createResponseStore({ dataDir, config: {}, logger: null });
    assert.equal(first.enabled, true);
    await first.saveConversation({
      sessionKey: 'sess-toolset',
      model: 'gpt-6-luna',
      mode: 'chat',
      systemPrompt: 'sys',
      canonical: [{ role: 'user', content: 'hi' }],
      upstream: [],
      toolsHash,
      epoch: 0
    });
    await first.saveToolset({
      toolsHash,
      tools,
      protocolText,
      rendererVersion: 'toolset-v3',
      pdfB64,
      pages: 2,
      bytes: Buffer.from(pdfB64, 'base64').length,
      pdfLayout: 'universal'
    });
    assert.equal(first.prune(), 0, '活跃引用不应被清理');

    const second = await createResponseStore({ dataDir, config: {}, logger: null });
    const restored = await second.getToolset(toolsHash);
    assert.ok(restored);
    assert.deepEqual(restored.tools, tools);
    assert.equal(restored.protocolText, protocolText);
    assert.equal(restored.pdfB64, pdfB64);
    assert.equal(restored.pdfLayout, 'universal');

    const resolved = await resolveEffectiveToolset({
      toolsProvided: false,
      previousToolsHash: toolsHash,
      lookupToolset: (hash) => second.getToolset(hash)
    });
    assert.equal(resolved.source, 'inherited');
    assert.deepEqual(resolved.tools, tools);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('toolsets prune：仅删除过期且未被引用的工具集', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-v266-prune-'));
  try {
    const store = await createResponseStore({ dataDir, config: {}, logger: null });
    const tools = canonicalTools([READ_TOOL]);
    const activeHash = hashToolset(tools);
    const orphanHash = hashToolset(canonicalTools([WRITE_TOOL]));
    await store.saveConversation({
      sessionKey: 'sess-prune-active',
      model: 'gpt-6-luna',
      mode: 'chat',
      systemPrompt: 'sys',
      canonical: [{ role: 'user', content: 'hi' }],
      upstream: [],
      toolsHash: activeHash,
      epoch: 0
    });
    await store.saveToolset({ toolsHash: activeHash, tools, protocolText: buildToolProtocol(tools) });
    await store.saveToolset({
      toolsHash: orphanHash,
      tools: canonicalTools([WRITE_TOOL]),
      protocolText: buildToolProtocol(canonicalTools([WRITE_TOOL]))
    });

    // 直接改时间戳：两者都过期（>30 天），但只有活跃引用被保留。
    const db = await openDatabase({ dataDir, logger: null });
    const stale = Date.now() - 40 * 24 * 60 * 60 * 1000;
    db.db.prepare('UPDATE toolsets SET updated_at = ?').run(stale);
    store.prune();
    assert.ok(await store.getToolset(activeHash), '活跃引用必须保留');
    assert.equal(await store.getToolset(orphanHash), null, '未引用的过期工具集应被清理');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('chat 跨轮：省略 tools 仍继承工具；显式空数组清空', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['A1'] });
  duck.enqueueChat({ textDeltas: ['A2'] });
  duck.enqueueChat({ textDeltas: ['A3'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const first = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-inherit' },
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q1' }], tools: [READ_TOOL] }
    });
    assert.equal(first.status, 200, first.text);
    const firstUpstream = duck.calls.chat[0].params.messages;
    assert.equal(assertExactlyOneToolDelivery(firstUpstream), 'pdf');

    const second = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-inherit' },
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
    const secondUpstream = duck.calls.chat.at(-1).params.messages;
    assert.equal(assertExactlyOneToolDelivery(secondUpstream), 'pdf', '省略 tools 时必须继承，而不是静默变成无工具');

    const third = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-inherit' },
      body: {
        model: 'gpt-6-luna',
        messages: [
          { role: 'user', content: 'Q1' },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: 'Q2' },
          { role: 'assistant', content: 'A2' },
          { role: 'user', content: 'Q3' }
        ],
        tools: []
      }
    });
    assert.equal(third.status, 200, third.text);
    const thirdUpstream = duck.calls.chat.at(-1).params.messages;
    assert.equal(countToolsFiles(thirdUpstream), 0);
    assert.equal(countInlineProtocol(thirdUpstream), 0);
  });
});

test('工具集变更：同一 session 换工具集应递增持久化 epoch 并重建前缀', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['A1'] });
  duck.enqueueChat({ textDeltas: ['A2'] });

  await withServer({ duck }, async (env) => {
    const { baseUrl, dataDir, config } = env;
    const secondStore = await createResponseStore({ dataDir, config, logger: null });
    const first = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-epoch' },
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Q1' }], tools: [READ_TOOL] }
    });
    assert.equal(first.status, 200, first.text);
    const epoch1 = Number(first.headers.get('x-session-epoch'));
    assert.equal(epoch1, 0);
    const beforeState = await secondStore.getConversation('sess-v266-epoch');
    assert.equal(beforeState?.epoch ?? 0, 0, '首轮持久化 epoch 应为 0');

    const second = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-epoch' },
      body: {
        model: 'gpt-6-luna',
        messages: [
          { role: 'user', content: 'Q1' },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: 'Q2' }
        ],
        tools: [READ_TOOL, WRITE_TOOL]
      }
    });
    assert.equal(second.status, 200, second.text);
    // epoch 在保存阶段由 nextEpoch() 依据 toolsHash/systemPrompt 变化递增，
    // 响应头反映请求前状态，因此这里读取持久化的 conversation_state。
    const state = await secondStore.getConversation('sess-v266-epoch');
    assert.ok(state, '会话状态应持久化');
    assert.ok(state.epoch > epoch1, `工具集变化后持久化 epoch 应递增，实际 ${state.epoch}`);
    assert.equal(state.toolsHash, hashToolset(canonicalTools([READ_TOOL, WRITE_TOOL])));
    assert.equal(countToolsFiles(duck.calls.chat.at(-1).params.messages), 1, '新 epoch 只允许一份 tools PDF');
  });
});

test('旧工具集定义不可恢复：handler 返回 409 session_tools_unavailable，不静默变无工具', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['should not happen'] });

  await withServer({ duck }, async ({ baseUrl, dataDir, config }) => {
    const seed = await createResponseStore({ dataDir, config, logger: null });
    await seed.saveConversation({
      sessionKey: 'sess-v266-missing-tools',
      model: 'gpt-6-luna',
      mode: 'chat',
      systemPrompt: 'sys',
      canonical: [{ role: 'user', content: 'Q1' }],
      upstream: [{ role: 'user', content: 'Q1' }],
      toolsHash: 't1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      epoch: 0
    });

    const res = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-missing-tools' },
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
    assert.equal(duck.calls.chat.length, 0, '不得向上游发无工具请求');
  });
});

test('旧 upstream 缺工具交付：自动 rebuild 而不是发送缺工具前缀', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['A2'] });
  const tools = canonicalTools([READ_TOOL]);

  await withServer({ duck }, async ({ baseUrl, dataDir, config }) => {
    const seed = await createResponseStore({ dataDir, config, logger: null });
    const toolsHash = hashToolset(tools);
    await seed.saveConversation({
      sessionKey: 'sess-v266-rebuild',
      model: 'gpt-6-luna',
      mode: 'chat',
      systemPrompt: 'sys',
      canonical: [{ role: 'user', content: 'Q1' }],
      // 旧快照缺工具交付（历史遗留/生成失败），必须 rebuild。
      upstream: [{ role: 'user', content: 'Q1' }],
      toolsHash,
      epoch: 0
    });
    await seed.saveToolset({ toolsHash, tools, protocolText: buildToolProtocol(tools) });

    const res = await v1Request(baseUrl, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-session-id': 'sess-v266-rebuild' },
      body: {
        model: 'gpt-6-luna',
        messages: [
          { role: 'user', content: 'Q1' },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: 'Q2' }
        ]
      }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(countToolsFiles(duck.calls.chat.at(-1).params.messages), 1, 'rebuild 后必须恰好交付一份 tools PDF');
    assert.ok(
      JSON.stringify(duck.calls.chat.at(-1).params.messages).includes('Q1') &&
        JSON.stringify(duck.calls.chat.at(-1).params.messages).includes('Q2'),
      'rebuild 需要保留完整对话'
    );
  });
});

test('responses 跨轮：previous_response_id 下省略 tools 仍继承', async () => {
  const duck = new MockDuckClient();
  duck.enqueueChat({ textDeltas: ['R1'] });
  duck.enqueueChat({ textDeltas: ['R2'] });

  await withServer({ duck }, async ({ baseUrl }) => {
    const first = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: 'R1', tools: [READ_TOOL] }
    });
    assert.equal(first.status, 200, first.text);
    const responseId = JSON.parse(first.text).id;
    assert.ok(responseId);

    const second = await v1Request(baseUrl, '/v1/responses', {
      method: 'POST',
      body: { model: 'gpt-6-luna', input: 'R2', previous_response_id: responseId }
    });
    assert.equal(second.status, 200, second.text);
    const upstream = duck.calls.chat.at(-1).params.messages;
    assert.equal(assertExactlyOneToolDelivery(upstream), 'pdf', 'previous_response_id 链必须继承工具');
  });
});
