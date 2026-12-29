/**
 * v2.71 集成测试：管理后台「压缩会话」在**含图历史**下的完整链路。
 *
 * 背景：`tests/helpers/mock-duck.js` 的 `summarizeMessages` 是短路 mock，直接返回固定摘要，
 * 不经过 `src/openai/compact.js` 的 `renderHistoryPdf`，也不读 `request.messages[].images`。
 * 因此 `tests/compact-session.test.js` 只能证明「图片被透传到摘要请求」，不能证明
 * 「图片被真实渲染进 PDF 并作为 file part 发给上游」。
 *
 * 本文件用 `MockDuckClient` 的子类把 `summarizeMessages` 转发到**真实** `src/duck/compact.js`，
 * 于是 HTTP 层（admin routes → src/openai/compact.js → src/duck/compact.js → createContextPdf）
 * 被完整覆盖，仍然完全离线（mock 的 `chat` 不会访问网络）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { withServer, makeConfig, adminRequest, readSSEResponse } from './helpers/test-server.js';
import { MockDuckClient, PNG_1X1_B64 } from './helpers/mock-duck.js';
import { summarizeMessages as protocolSummarize } from '../src/duck/compact.js';

/**
 * 让摘要请求真正走协议层：`summarizeMessages(client, messages, options)`。
 * `chat` 仍由 MockDuckClient 提供（纯内存，无网络）。
 */
class ProtocolSummarizingDuck extends MockDuckClient {
  async summarizeMessages(request = {}) {
    this.calls.summarize.push({ request, at: Date.now() });
    return protocolSummarize(this, request.messages, request);
  }
}

function compactConfig(overrides = {}) {
  return {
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
  };
}

function adminHeaders(env) {
  return { authorization: `Bearer ${env.adminToken}`, 'content-type': 'application/json' };
}

async function createSession(env, title) {
  const res = await adminRequest(env.baseUrl, '/admin/api/test/sessions', {
    method: 'POST',
    body: { title, model: 'gpt-6-luna' }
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

test('管理后台手动压缩：含图历史渲染为 conversation-context.pdf 并作为 file part 发送', async () => {
  const duck = new ProtocolSummarizingDuck();
  duck.modelCatalog.markNativeSummarizeUnsupported('gpt-6-luna', 'ERR_MODEL_UNAVAILABLE');
  await withServer({ config: makeConfig(compactConfig()), duck }, async (env) => {
    const session = await createSession(env, '含图手动压缩');

    // 5 轮消息；第 1 轮 user 带 1 张真实 PNG。keepRecentMessages=2 → 覆盖前 8 条。
    // 模型用 gpt-6-luna（不在自动压缩白名单），确保消息阶段不会提前自动压缩，
    // 图片必须留到手动压缩这一步才被处理。
    for (let round = 0; round < 5; round += 1) {
      const images =
        round === 0 ? [{ b64: PNG_1X1_B64, format: 'png', mimeType: 'image/png' }] : undefined;
      const result = await sendMessage(env, session.id, `第 ${round + 1} 轮：请分析图表走势与风险。`, images);
      assert.equal(result.status, 200, `round ${round + 1} 应成功`);
    }

    const compacted = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}/compact`, {
      method: 'POST',
      body: {}
    });
    assert.equal(compacted.status, 200, compacted.text);

    const summary = compacted.json.summary;
    assert.equal(summary.coveredMessageCount, 8, '应覆盖除最近 2 条外的全部历史');
    assert.equal(summary.imageCount, 1, '摘要必须记录覆盖到的图片数');
    assert.equal(summary.chunks, 1, '含图摘要走单次 PDF 调用，不分块');
    assert.ok(summary.contextPdf, '必须返回 contextPdf 元数据');
    assert.equal(summary.contextPdf.filename, 'conversation-context.pdf');
    assert.ok(summary.contextPdf.pages >= 1, 'PDF 至少 1 页');
    assert.ok(summary.contextPdf.bytes > 0, 'PDF 必须非空');
    assert.equal(summary.contextPdf.imageCount, 1, 'PDF 必须真实嵌入 1 张图');

    // 协议层的摘要请求确实收到了图片（未被丢弃）。
    assert.equal(duck.calls.summarize.length, 1);
    const summarizeRequest = duck.calls.summarize[0].request;
    assert.equal(summarizeRequest.messages[0].images.length, 1, '历史中的图片必须透传到摘要器');

    // 含图时不得走原生 /summarize（它只接受 {role,text}）。
    assert.equal(duck.calls.summarizeNative?.length ?? 0, 0);

    // 摘要 chat 调用必须带 PDF file part。
    const summarizeChat = duck.calls.chat.find((call) => {
      const last = call.params?.messages?.[call.params.messages.length - 1];
      return Array.isArray(last?.files) && last.files.length > 0;
    });
    assert.ok(summarizeChat, '摘要 chat 调用必须携带 PDF 附件');
    const file = summarizeChat.params.messages.at(-1).files[0];
    assert.equal(file.mimeType, 'application/pdf');
    assert.equal(file.filename, 'conversation-context.pdf');
    assert.ok(String(file.b64).length > 100, 'PDF base64 必须非空');
    // PDF 魔数：%PDF-
    assert.equal(Buffer.from(file.b64, 'base64').subarray(0, 4).toString('latin1'), '%PDF');

    // 落库的摘要不得包含 base64（只留元数据）。
    const stored = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}`);
    assert.equal(stored.status, 200, stored.text);
    const persisted = stored.json.session.summary;
    assert.equal(persisted.imageCount, 1);
    assert.equal(persisted.contextPdf.imageCount, 1);
    assert.equal(JSON.stringify(persisted).includes('JVBERi'), false, '落库摘要不得包含 PDF base64');
  });
});

test('管理后台手动压缩：图片无法嵌入 PDF → 502 summary_image_incomplete，且不覆盖既有摘要', async () => {
  const duck = new ProtocolSummarizingDuck();
  duck.modelCatalog.markNativeSummarizeUnsupported('gpt-6-luna', 'ERR_MODEL_UNAVAILABLE');
  await withServer({ config: makeConfig(compactConfig()), duck }, async (env) => {
    const session = await createSession(env, '坏图手动压缩');

    // 同上：gpt-6-luna 不触发自动压缩，保证手动压缩时才处理图片。
    // WebP：上游/存储都接受，但 pdf-lib 无法嵌入（strictImages 必须报错，而不是静默跳过）。
    // 消息接口不校验图片格式，normalizeMessageImages 会保留 format='webp'。
    const webp = { b64: Buffer.from('RIFF0000WEBPVP8 ', 'latin1').toString('base64'), format: 'webp' };
    for (let round = 0; round < 5; round += 1) {
      const images = round === 0 ? [webp] : undefined;
      const result = await sendMessage(env, session.id, `第 ${round + 1} 轮：含不支持格式的图片。`, images);
      assert.equal(result.status, 200, `round ${round + 1} 应成功`);
    }

    const compacted = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}/compact`, {
      method: 'POST',
      body: {}
    });
    assert.equal(compacted.status, 502, compacted.text);
    assert.equal(compacted.json.error.code, 'summary_image_incomplete');

    // 失败不得写入/替换摘要。
    const stored = await adminRequest(env.baseUrl, `/admin/api/test/sessions/${encodeURIComponent(session.id)}`);
    assert.equal(stored.status, 200, stored.text);
    assert.equal(stored.json.session.summary, null, '压缩失败不得落库摘要');

    // 也不得退化成「无图摘要」：不应有任何成功的摘要 chat 调用带 files 之外的结果写入。
    assert.equal(duck.calls.summarize.length, 1);
  });
});
