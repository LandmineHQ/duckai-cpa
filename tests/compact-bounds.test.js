/**
 * v2.71 压缩边界回归（审查后补强）：
 *  - 未达新压缩阈值时不得丢掉「未覆盖但不属最近 N 条」的历史；
 *  - 重试截断到已覆盖前缀时必须让旧摘要失效，不能 clamp 后假装全覆盖；
 *  - coveredMessageCount 大于当前消息数时不得 no-op 死锁；
 *  - 累计 pair 不能导致每轮重复摘要；
 *  - 严格图片/PDF 错误在自动压缩路径上不得被“回退裁剪”吞掉；
 *  - 编辑摘要文本保留 contextPdf 元数据。
 *
 * 全部离线：使用 tests/helpers 的 MockDuckClient / withServer。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { withServer, adminRequest, makeConfig, readSSEResponse } from './helpers/test-server.js';
import { MockDuckClient } from './helpers/mock-duck.js';
import { planCompactionSplit } from '../src/openai/compact.js';
import { summarizeMessages as protocolSummarize } from '../src/duck/compact.js';

/** 让摘要请求真实经过 src/duck/compact.js（含 strictImages PDF 渲染），chat 仍为内存 mock。 */
class ProtocolSummarizingDuck extends MockDuckClient {
  async summarizeMessages(request = {}) {
    this.calls.summarize.push({ request, at: Date.now() });
    return protocolSummarize(this, request.messages, request);
  }
}

function adminHeaders(env) {
  return { authorization: `Bearer ${env.adminToken}`, 'content-type': 'application/json' };
}

function compactConfig(overrides = {}) {
  return makeConfig({
    context: {
      compact: {
        enabled: true,
        triggerChars: 1000000,
        keepRecentMessages: 2,
        maxSummaryChars: 400,
        model: null,
        ...overrides
      }
    }
  });
}

async function createSession(env, model = 'gpt-6-luna', title = 'bounds') {
  const res = await adminRequest(env.baseUrl, '/admin/api/test/sessions', {
    method: 'POST',
    body: { title, model }
  });
  assert.equal(res.status, 201, res.text);
  return res.json.session;
}

async function sendMessage(env, sessionId, content, images) {
  const res = await fetch(`${env.baseUrl}/admin/api/test/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: adminHeaders(env),
    body: JSON.stringify({ content, ...(images ? { images } : {}) })
  });
  const events = await readSSEResponse(res).catch(() => []);
  return { status: res.status, events };
}

async function compact(env, sessionId) {
  return adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(sessionId)}/compact`, {
    method: 'POST',
    body: {}
  });
}

async function getSession(env, sessionId) {
  const res = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(sessionId)}`);
  assert.equal(res.status, 200, res.text);
  return res.json.session;
}

/** 最近一次 chat 请求的 serialized messages（用于断言哪些历史真的被发送）。 */
function lastChatText(env) {
  const calls = env.duck.calls.chat;
  return JSON.stringify(calls[calls.length - 1]?.params?.messages ?? calls[calls.length - 1]?.messages ?? []);
}

/* ------------------------------------------------------------------ */
/* planCompactionSplit 纯函数                                          */
/* ------------------------------------------------------------------ */

test('planCompactionSplit：covered 超出当前长度 → 摘要失效、从 0 重建，不产生空 uncovered', () => {
  const conversation = [
    { id: 'm1', role: 'user', content: 'a' },
    { id: 'm2', role: 'assistant', content: 'b' },
    { id: 'm3', role: 'user', content: 'c' },
    { id: 'm4', role: 'assistant', content: 'd' }
  ];
  const summary = { text: '旧摘要', coveredMessageCount: 99, anchorMessageId: 'm9' };
  const plan = planCompactionSplit(conversation, { keepRecentMessages: 2, summary });
  assert.equal(plan.summaryUsable, false);
  assert.equal(plan.coveredOffset, 0);
  assert.equal(plan.uncovered.length, 4, '不得把现存消息当成已覆盖');
  assert.equal(plan.history.length, 2, '仍能规划出可压缩前缀');
  assert.equal(plan.compactable, true);
});

test('planCompactionSplit：锚点丢失 → 摘要失效，不靠计数 clamp', () => {
  const conversation = [
    { id: 'm1', role: 'user', content: 'a' },
    { id: 'm2', role: 'assistant', content: 'b' },
    { id: 'm3', role: 'user', content: 'c' },
    { id: 'm4', role: 'assistant', content: 'd' },
    { id: 'm5', role: 'user', content: 'e' },
    { id: 'm6', role: 'assistant', content: 'f' }
  ];
  const summary = { text: '旧摘要', coveredMessageCount: 2, anchorMessageId: 'gone' };
  const plan = planCompactionSplit(conversation, { keepRecentMessages: 2, summary });
  assert.equal(plan.summaryUsable, false);
  assert.equal(plan.coveredOffset, 0);
  assert.equal(plan.uncovered.length, 6);
});

test('planCompactionSplit：带真实锚点时按锚点定位，未覆盖热区完整保留', () => {
  const conversation = [
    { id: 'm1', role: 'user', content: 'a' },
    { id: 'm2', role: 'assistant', content: 'b' },
    { id: 'm3', role: 'user', content: 'c' },
    { id: 'm4', role: 'assistant', content: 'd' },
    { id: 'm5', role: 'user', content: 'e' },
    { id: 'm6', role: 'assistant', content: 'f' }
  ];
  const summary = { text: '旧摘要', coveredMessageCount: 2, anchorMessageId: 'm2' };
  const plan = planCompactionSplit(conversation, { keepRecentMessages: 2, summary });
  assert.equal(plan.summaryUsable, true);
  assert.equal(plan.coveredOffset, 2);
  assert.deepEqual(
    plan.uncovered.map((message) => message.id),
    ['m3', 'm4', 'm5', 'm6'],
    'uncovered 必须是全部未覆盖消息，不能只剩 recent'
  );
  assert.equal(plan.history.length, 2);
  assert.deepEqual(plan.recent.map((message) => message.id), ['m5', 'm6']);
});

/* ------------------------------------------------------------------ */
/* HTTP：未达阈值不丢 uncovered                                        */
/* ------------------------------------------------------------------ */

test('手动压缩后新增少量消息（未达阈值）：下一轮必须发送全部 uncovered，不得丢中间历史', async () => {
  await withServer({ config: compactConfig() }, async (env) => {
    const session = await createSession(env);
    // 4 轮 = 8 条；手动压缩覆盖前 6 条，保留 2 条。
    for (let round = 1; round <= 4; round += 1) {
      const result = await sendMessage(env, session.id, `第 ${round} 轮：订单 A-102 与回电安排。`);
      assert.equal(result.status, 200);
    }
    const first = await compact(env, session.id);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.summary.coveredMessageCount, 6);

    // 再发 1 轮（2 条），仍未达下一次压缩阈值（fallback 需要 4 pairs）。
    const next = await sendMessage(env, session.id, '第 5 轮：新增追问，未达压缩阈值。');
    assert.equal(next.status, 200);
    const sent = lastChatText(env);
    assert.ok(sent.includes('[对话摘要]'), '应携带已有摘要');
    // 8 条 → 覆盖前 6 条（第 1-3 轮），保留第 4 轮；未覆盖热区 = 第 4 轮 + 第 5 轮。
    assert.ok(sent.includes('第 4 轮'), '不得丢掉未覆盖的保留消息（第 4 轮）');
    assert.ok(sent.includes('第 5 轮'), '当前问题必须发送');
    // 已覆盖前缀不得重发。
    assert.equal(sent.includes('第 1 轮'), false, '已压缩前缀不得重发');
    assert.equal(sent.includes('第 3 轮'), false, '已压缩前缀不得重发');
  });
});

test('连续多轮未达阈值：不重复摘要，且每轮都发送完整未覆盖热区', async () => {
  await withServer({ config: compactConfig() }, async (env) => {
    const session = await createSession(env);
    for (let round = 1; round <= 4; round += 1) {
      await sendMessage(env, session.id, `第 ${round} 轮：建立历史。`);
    }
    const first = await compact(env, session.id);
    assert.equal(first.status, 200, first.text);
    const summariesAfterFirst = env.duck.calls.summarize.length;

    for (let round = 5; round <= 7; round += 1) {
      await sendMessage(env, session.id, `第 ${round} 轮：短追问。`);
      const sent = lastChatText(env);
      // 覆盖前 6 条（第 1-3 轮），第 4 轮是未覆盖热区起点，必须每轮随历史一起发送。
      assert.ok(sent.includes('第 4 轮'), `第 ${round} 轮仍应发送未覆盖的第 4 轮`);
      assert.equal(sent.includes('第 1 轮'), false, `第 ${round} 轮不得重发已压缩前缀`);
    }
    assert.equal(
      env.duck.calls.summarize.length,
      summariesAfterFirst,
      '未达阈值不应重复调用摘要（累计 pair 不得导致每轮摘要）'
    );
  });
});

/* ------------------------------------------------------------------ */
/* 重试截断后旧摘要必须失效                                            */
/* ------------------------------------------------------------------ */

test('重试截断到已覆盖前缀：旧摘要失效，不得因 covered 大于当前长度而 no-op 死锁', async () => {
  await withServer({ config: compactConfig() }, async (env) => {
    const session = await createSession(env);
    for (let round = 1; round <= 5; round += 1) {
      await sendMessage(env, session.id, `第 ${round} 轮：订单 A-102。`);
    }
    const beforeRetry = await getSession(env, session.id);
    const compacted = await compact(env, session.id);
    assert.equal(compacted.status, 200, compacted.text);
    assert.equal(compacted.json.summary.coveredMessageCount, 8);

    // 重试第 1 轮的回答：截断到消息 2，覆盖边界（8）必然失效。
    const target = beforeRetry.messages.find((message) => message.role === 'assistant');
    const retry = await fetch(
      `${env.baseUrl}/admin/api/test/sessions/${encodeURIComponent(session.id)}/messages/${encodeURIComponent(target.id)}/retry`,
      { method: 'POST', headers: adminHeaders(env), body: '{}' }
    );
    await readSSEResponse(retry).catch(() => []);
    assert.equal(retry.status, 200, `重试应成功（实际 ${retry.status}）`);

    const afterRetry = await getSession(env, session.id);
    assert.equal(afterRetry.summary ?? null, null, '截断到已覆盖前缀后旧摘要必须清除');

    // 重试后只有 2 条消息，本就无历史可压缩；继续对话以越过 keepRecentMessages。
    for (let round = 0; round < 3; round += 1) {
      await sendMessage(env, session.id, `重试后第 ${round + 1} 轮：继续。`);
    }

    // 修复前：旧摘要 covered=8 被 clamp 到当前长度 → uncovered=[] → nothing_to_compact 永久卡死。
    const again = await compact(env, session.id);
    assert.equal(again.status, 200, again.text);
    assert.notEqual(again.json.skipped, true, '不得再返回 nothing_to_compact');
    assert.ok(again.json.summary?.text, '必须能重新生成摘要');
    assert.ok(again.json.summary.coveredMessageCount > 0, '重建后的覆盖边界应基于真实消息');
  });
});

/* ------------------------------------------------------------------ */
/* 严格图片错误不得被自动路径吞掉                                      */
/* ------------------------------------------------------------------ */

test('自动压缩遇到图片无法嵌入 PDF → 显式 502，不得静默继续裁剪', async () => {
  const duck = new ProtocolSummarizingDuck();
  // 注意：normalizeConfig 会把 triggerChars 提升到最小值 1000，内容必须真实超过它。
  await withServer({ config: compactConfig({ triggerChars: 1000 }), duck }, async (env) => {
    const session = await createSession(env, 'gpt-5.4-mini', 'auto strict image');
    const webp = { b64: Buffer.from('RIFF0000WEBPVP8 ', 'latin1').toString('base64'), format: 'webp' };
    const first = await sendMessage(
      env,
      session.id,
      '第 1 轮：带一张 WebP 图片。' + '背景与约束说明，需要保留关键数字与待办。'.repeat(60),
      [webp]
    );
    assert.equal(first.status, 200, '首轮尚无历史可压缩');
    const res = await fetch(`${env.baseUrl}/admin/api/test/sessions/${encodeURIComponent(session.id)}/messages`, {
      method: 'POST',
      headers: adminHeaders(env),
      body: JSON.stringify({ content: '第 2 轮：继续。' + '补充说明与上下文。'.repeat(120) })
    });
    const text = await res.text();
    assert.ok(env.duck.calls.summarize.length >= 1, '前提：自动压缩确实被触发');
    assert.equal(res.status, 502, `应显式 502（实际 ${res.status}）：${text.slice(0, 300)}`);
    const payload = JSON.parse(text);
    assert.equal(payload.error.code, 'summary_image_incomplete');
    const stored = await getSession(env, session.id);
    assert.equal(stored.summary ?? null, null, '失败不得落库摘要');
  });
});

/* ------------------------------------------------------------------ */
/* PATCH 摘要保留 PDF 元数据                                           */
/* ------------------------------------------------------------------ */

test('PATCH 摘要文本：保留 contextPdf / imageCount / chunks', async () => {
  await withServer({ config: compactConfig() }, async (env) => {
    const session = await createSession(env);
    for (let round = 1; round <= 4; round += 1) {
      await sendMessage(env, session.id, `第 ${round} 轮：建立可压缩历史。`);
    }
    const contextPdf = { filename: 'conversation-context.pdf', pages: 3, bytes: 2048, imageCount: 1 };
    const first = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}/summary`, {
      method: 'PATCH',
      body: { text: '带 PDF 元数据的摘要', coveredMessageCount: 4, imageCount: 1, chunks: 2, contextPdf }
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json.summary.contextPdf, contextPdf);

    // 只改文本：白名单必须保留上一份 PDF 统计，否则 UI 与后续压缩看不到“经过 PDF”。
    const patched = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}/summary`, {
      method: 'PATCH',
      body: { text: '编辑后的摘要文本' }
    });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.summary.text, '编辑后的摘要文本');
    assert.deepEqual(patched.json.summary.contextPdf, contextPdf, 'contextPdf 不得丢失');
    assert.equal(patched.json.summary.imageCount, 1);
    assert.equal(patched.json.summary.chunks, 2);
    assert.equal(JSON.stringify(patched.json.summary).includes('JVBERi'), false, '不得落 PDF base64');
  });
});
