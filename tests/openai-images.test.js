/**
 * OpenAI 兼容层：POST /v1/images/generations。
 * 覆盖 b64_json / url=data URL 两种响应格式、n 参数、prompt 校验、上游错误映射。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { withServer, makeConfig, request, v1Request, decodeImageBase64, isPNG } from './helpers/test-server.js';
import { MockDuckClient, PNG_1X1_B64 } from './helpers/mock-duck.js';
import { DuckError } from '../src/duck/index.js';

const ADMIN = {};

test('b64_json（默认）：data[0].b64_json 可解码为 PNG，模型与 prompt 透传', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { model: 'gpt-6-luna', prompt: '画一只戴墨镜的卡通鸭子', n: 1 }
    });
    assert.equal(res.status, 200);
    assert.equal(typeof res.json.created, 'number');
    assert.ok(Array.isArray(res.json.data));
    assert.equal(res.json.data.length, 1);
    const bytes = decodeImageBase64(res.json.data[0].b64_json);
    assert.ok(isPNG(bytes), 'b64_json must decode to PNG magic bytes');
    assert.equal(duck.calls.imageGeneration.length, 1);
    const call = duck.calls.imageGeneration[0].params;
    assert.equal(call.model, 'gpt-6-luna');
    // v2.70：prompt 经 composedPrompt 注入（size/quality 翻译成指令），不再是裸 prompt 字段
    assert.equal(call.imageGeneration, true);
    assert.match(JSON.stringify(call.messages), /画一只戴墨镜的卡通鸭子/);
  });
});

test('response_format:"url" → 网关签名 URL，可直接 GET 到图片字节', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '一只鸭子', response_format: 'url' }
    });
    assert.equal(res.status, 200);
    const url = res.json.data[0].url;
    assert.match(url, /^\/v1\/images\/content\//);
    assert.equal(res.json.data[0].b64_json, undefined);

    // 签名 URL 无需 Bearer 即可读取
    const fetched = await fetch(`${baseUrl}${url}`);
    assert.equal(fetched.status, 200);
    const bytes = Buffer.from(await fetched.arrayBuffer());
    assert.ok(isPNG(bytes));

    // 篡改 token → 403
    const tampered = await fetch(`${baseUrl}${url.replace(/token=[^&]+$/, 'token=1.deadbeef')}`);
    assert.equal(tampered.status, 403);
  });
});

test('n=2：调用上游两次并返回两张图片', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '两只鸭子', n: 2 }
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.length, 2);
    assert.equal(duck.calls.imageGeneration.length, 2);
  });
});

test('请求校验：prompt 必填、n 范围、response_format、size、未知模型', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const post = (body) => v1Request(baseUrl, '/v1/images/generations', { method: 'POST', body });

    const noPrompt = await post({});
    assert.equal(noPrompt.status, 400);
    assert.equal(noPrompt.json.error.code, 'prompt_required');

    const badN = await post({ prompt: 'x', n: 0 });
    assert.equal(badN.status, 400);
    assert.equal(badN.json.error.code, 'invalid_n');

    const badFormat = await post({ prompt: 'x', response_format: 'binary' });
    assert.equal(badFormat.status, 400);
    assert.equal(badFormat.json.error.code, 'invalid_response_format');

    const badSize = await post({ prompt: 'x', size: 'huge' });
    assert.equal(badSize.status, 400);
    assert.equal(badSize.json.error.code, 'invalid_size');

    // v2.70：只接受 OpenAI 官方枚举
    for (const size of ['1024x1000', '512x512', '2048x2048']) {
      const res2 = await post({ prompt: 'x', size });
      assert.equal(res2.status, 400, `size=${size} must be rejected`);
      assert.equal(res2.json.error.code, 'invalid_size');
    }

    const badQuality = await post({ prompt: 'x', quality: 'ultra' });
    assert.equal(badQuality.status, 400);
    assert.equal(badQuality.json.error.code, 'invalid_quality');

    const transparent = await post({ prompt: 'x', background: 'transparent' });
    assert.equal(transparent.status, 400);
    assert.equal(transparent.json.error.code, 'unsupported_parameter');
    assert.equal(transparent.json.error.param, 'background');

    const unknownModel = await post({ prompt: 'x', model: 'gpt-404' });
    assert.equal(unknownModel.status, 400);
    assert.equal(unknownModel.json.error.code, 'model_not_found');

    assert.equal(duck.calls.imageGeneration.length, 0);
  });
});

test('模型不支持生图：400 model_not_supported，只列出当前配置可用的生图模型', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { model: 'tinfoil/gpt-oss-120b', prompt: 'x' }
    });
    assert.equal(res.status, 400, res.text.slice(0, 300));
    assert.equal(res.json.error.code, 'model_not_supported');
    assert.equal(res.json.error.param, 'model');
    const message = res.json.error.message;
    // 只校验「可用模型列表」这一段：消息开头本来就会回显请求的模型 id。
    const listMarker = 'Available image-generation models: ';
    const listIndex = message.indexOf(listMarker);
    assert.ok(listIndex > 0, `message must list available models: ${message}`);
    const available = message.slice(listIndex + listMarker.length).split(',').map((id) => id.trim());
    // 付费开关关闭：只提示免费生图模型
    assert.deepEqual(available, ['gpt-6-luna', 'gpt-5.4-mini', 'claude-haiku-5-5']);
    assert.equal(duck.calls.imageGeneration.length, 0);
  });
});

test('模型不支持生图（allowPaidModels=true）：提示包含付费生图模型', async () => {
  const duck = new MockDuckClient();
  const config = makeConfig({ ...ADMIN, duck: { allowPaidModels: true } });
  await withServer({ duck, config }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { model: 'mistral-small-2603', prompt: 'x' }
    });
    assert.equal(res.status, 400, res.text.slice(0, 300));
    assert.equal(res.json.error.code, 'model_not_supported');
    const message = res.json.error.message;
    const listMarker = 'Available image-generation models: ';
    const listIndex = message.indexOf(listMarker);
    assert.ok(listIndex > 0, `message must list available models: ${message}`);
    const available = message.slice(listIndex + listMarker.length).split(',').map((id) => id.trim());
    assert.deepEqual(available, [
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-5.4-mini',
      'gpt-6.2-sol',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-5-5'
    ]);
    assert.equal(duck.calls.imageGeneration.length, 0);
  });
});

test('配置关闭图片工具：400 tool_disabled', async () => {
  const duck = new MockDuckClient();
  const config = makeConfig({ ...ADMIN, tools: { imageGeneration: false } });
  await withServer({ duck, config }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: 'x' }
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'tool_disabled');
  });
});

test('上游无图片：400 no_image_returned；上游限流：429', async () => {
  const duck = new MockDuckClient();
  duck.imageBehavior = { images: [] };
  await withServer({ duck, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: 'x' }
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'no_image_returned');
  });

  const limited = new MockDuckClient();
  limited.imageBehavior = { error: new DuckError('rate limited', { status: 429, type: 'ERR_RATE_LIMIT', retriable: true }) };
  await withServer({ duck: limited, config: makeConfig({ ...ADMIN }) }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: 'x' }
    });
    assert.equal(res.status, 429);
    assert.equal(res.json.error.code, 'rate_limit_exceeded');
    assert.equal(res.json.error.type, 'rate_limit_exceeded');
  });
});
