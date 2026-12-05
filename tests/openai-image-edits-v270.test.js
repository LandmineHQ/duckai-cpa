/**
 * v2.70：OpenAI Images Edits + 图片缓存 / 编辑会话链 / 签名 URL / SSE 预览。
 *
 * 覆盖用户要求的核心行为：
 *   1. multipart 与 JSON 两种请求形态；
 *   2. 同一张图第二次编辑 → 精确 sha256 命中缓存 → 复用编辑会话链（含 generated-image 回放）；
 *   3. 未命中缓存（新图）→ 新会话，图片作为 user 上传参考图；
 *   4. dHash 近似命中（重编码后仍能识别）；
 *   5. `gallery_image_id` 显式引用；
 *   6. `stream:true` 的 partial/completed 事件；
 *   7. mask 降级标注、background:transparent 拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import { withServer, makeConfig, v1Request, collectSSE } from './helpers/test-server.js';
import { MockDuckClient, PNG_1X1_B64 } from './helpers/mock-duck.js';
import { sha256ImageB64, computeImageDHash, dhammingDistance } from '../src/openai/image-cache.js';
import { parseMultipart } from '../src/app/http/multipart.js';

/** 构造一个真实可解码的纯色 PNG，用于 dHash / 参考图路径。 */
function makePng(width, height, rgb = [200, 120, 60]) {
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc ^= byte;
      for (let i = 0; i < 8; i += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
    return Buffer.concat([length, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 3;
      raw[offset] = rgb[0];
      raw[offset + 1] = rgb[1];
      raw[offset + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]).toString('base64');
}

/** 构造左右渐变 PNG：dHash 不再退化（横向梯度决定了每一位），用于验证 perceptual 命中。 */
function makeGradientPng(width = 16, height = 16) {
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc ^= byte;
      for (let i = 0; i < 8; i += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
    return Buffer.concat([length, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 3;
      const value = Math.round((x / Math.max(1, width - 1)) * 255);
      raw[offset] = value;
      raw[offset + 1] = value;
      raw[offset + 2] = value;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]).toString('base64');
}

/** 组装 multipart body。 */
function buildMultipart(fields, files) {
  const boundary = `----duckai-test-${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields || {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  }
  for (const file of files || []) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename || 'image.png'}"\r\nContent-Type: ${file.contentType || 'image/png'}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(file.buffer);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function postMultipart(baseUrl, pathName, multipart) {
  const response = await fetch(`${baseUrl}${pathName}`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer sk-duck-test-0123456789abcdef',
      'content-type': multipart.contentType
    },
    body: multipart.body
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

test('multipart 解析：字段、重复文件、结束边界', () => {
  const png = Buffer.from(PNG_1X1_B64, 'base64');
  const { body, contentType } = buildMultipart(
    { prompt: '改成水彩', model: 'gpt-6-luna' },
    [
      { field: 'image', buffer: png, filename: 'a.png' },
      { field: 'image', buffer: png, filename: 'b.png' },
      { field: 'mask', buffer: png, filename: 'mask.png' }
    ]
  );
  const parsed = parseMultipart(body, contentType);
  assert.equal(parsed.fields.prompt, '改成水彩');
  assert.equal(parsed.fields.model, 'gpt-6-luna');
  assert.equal(parsed.files.length, 3);
  assert.equal(parsed.files.filter((file) => file.field === 'image').length, 2);
  assert.equal(parsed.files[0].filename, 'a.png');
  assert.deepEqual(parsed.files[0].buffer, png);
});

test('dHash：同图距离 0；纯色差异图距离可计算', () => {
  const png = makePng(8, 8);
  const a = computeImageDHash(png);
  assert.ok(typeof a === 'string' && a.length === 64);
  assert.equal(dhammingDistance(a, a), 0);
  assert.equal(sha256ImageB64('abc').length, 64);
});

test('edits（multipart）：未命中缓存 → 新会话，图片作为 user 参考图发送', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const png = Buffer.from(makePng(8, 8), 'base64');
    const res = await postMultipart(
      baseUrl,
      '/v1/images/edits',
      buildMultipart({ prompt: '改成水彩风格', model: 'gpt-6-luna' }, [{ field: 'image', buffer: png }])
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.data.length, 1);
    assert.ok(res.json.data[0].b64_json);
    assert.ok(res.json.edit_session.root_image_id);

    const call = duck.calls.imageGeneration.at(-1).params;
    const messages = call.messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'user');
    assert.match(messages[0].content, /改成水彩风格/);
    assert.ok(Array.isArray(messages[0].images) && messages[0].images.length === 1);
  });
});

test('edits（JSON）：再接第二张新图不会复用前一张的会话链', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const img1 = makePng(8, 8, [10, 20, 30]);
    const img2 = makePng(8, 8, [240, 240, 240]);
    const first = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '加一顶帽子', model: 'gpt-6-luna', image: `data:image/png;base64,${img1}` }
    });
    assert.equal(first.status, 200, first.text);

    const second = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '换成夜景', model: 'gpt-6-luna', image: `data:image/png;base64,${img2}` }
    });
    assert.equal(second.status, 200, second.text);

    const call = duck.calls.imageGeneration.at(-1).params;
    assert.equal(call.messages.length, 1, '新图必须新开会话（单条 user 消息）');
    assert.match(call.messages[0].content, /换成夜景/);
  });
});

test('edits：同一张图二次编辑命中 sha256 缓存 → 复用会话链（generated-image 回放）', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const png = makePng(8, 8, [30, 160, 220]);

    const first = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '加一顶红帽子', model: 'gpt-6-luna', image: `data:image/png;base64,${png}` }
    });
    assert.equal(first.status, 200, first.text);

    // 第二次拿同一张「原图」再编辑：应当命中缓存，复用上一轮的编辑会话
    const second = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '把帽子改成蓝色', model: 'gpt-6-luna', image: `data:image/png;base64,${png}` }
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.edit_session.match, 'exact');
    assert.equal(second.json.edit_session.reused, true);

    const messages = duck.calls.imageGeneration.at(-1).params.messages;
    assert.ok(messages.length >= 3, `复用的链应含历史，实际 ${messages.length} 条`);
    assert.equal(messages[0].role, 'user');
    assert.match(messages[0].content, /加一顶红帽子/);
    const assistant = messages.find((message) => message.role === 'assistant');
    assert.ok(assistant, '应回放 assistant 生成图');
    assert.equal(assistant.images[0].kind, 'generated');
    assert.match(messages.at(-1).content, /把帽子改成蓝色/);
  });
});

test('edits：像素一致但字节不同（重编码）的渐变图走 dHash perceptual 命中', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    // 渐变图：dHash 的 64 位由横向梯度决定，不会像纯色图那样退化。
    const original = makeGradientPng(16, 16);
    const first = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '调成暖色', model: 'gpt-6-luna', image: `data:image/png;base64,${original}` }
    });
    assert.equal(first.status, 200, first.text);

    // 同一画面但字节不同：插入一个 tEXt 辅助块（像素完全不变，sha256 改变）。
    const gradientWithChunk = (() => {
      const base = Buffer.from(makeGradientPng(16, 16), 'base64');
      const idatIndex = base.indexOf(Buffer.from('IDAT', 'ascii'));
      const textChunk = (() => {
        const crc32 = (buf) => {
          let crc = 0xffffffff;
          for (const byte of buf) {
            crc ^= byte;
            for (let i = 0; i < 8; i += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
          }
          return (crc ^ 0xffffffff) >>> 0;
        };
        const data = Buffer.from('Software\0duckai-test', 'latin1');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const type = Buffer.from('tEXt', 'ascii');
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
        return Buffer.concat([length, type, data, crc]);
      })();
      // IDAT 的起始位置是 chunk 类型字段，长度字段在其前 4 字节
      const insertAt = idatIndex - 4;
      return Buffer.concat([base.subarray(0, insertAt), textChunk, base.subarray(insertAt)]).toString('base64');
    })();
    assert.notEqual(sha256ImageB64(gradientWithChunk), sha256ImageB64(original), '重编码后 sha256 必须不同');
    assert.equal(computeImageDHash(gradientWithChunk), computeImageDHash(original), '重编码后 dHash 必须相同');

    const second = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '再加一点光晕', model: 'gpt-6-luna', image: `data:image/png;base64,${gradientWithChunk}` }
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.edit_session.match, 'perceptual');
    assert.equal(second.json.edit_session.distance, 0);
    assert.equal(second.json.edit_session.reused, true);
  });
});

test('edits：不同颜色的纯色图不会被 dHash 误命中（颜色签名约束）', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const red = makePng(8, 8, [220, 30, 30]);
    const blue = makePng(8, 8, [30, 30, 220]);
    // 纯色图 dHash 退化：两者汉明距离≈0，必须靠颜色签名拒绝误命中。
    assert.ok(dhammingDistance(computeImageDHash(red), computeImageDHash(blue)) <= 4);

    const first = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '加边框', model: 'gpt-6-luna', image: `data:image/png;base64,${red}` }
    });
    assert.equal(first.status, 200, first.text);

    const second = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '换背景', model: 'gpt-6-luna', image: `data:image/png;base64,${blue}` }
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.edit_session.match, 'miss', '不同颜色的纯色图不得命中');
    const messages = duck.calls.imageGeneration.at(-1).params.messages;
    assert.equal(messages.length, 1, '颜色不同必须新开会话');
  });
});

test('edits：gallery_image_id 显式引用画廊作品', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const gen = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '一只橘猫', model: 'gpt-6-luna' }
    });
    assert.equal(gen.status, 200, gen.text);
    const galleryId = gen.json.data[0].id;
    assert.ok(galleryId);

    const edit = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '给它戴围巾', model: 'gpt-6-luna', gallery_image_id: galleryId }
    });
    assert.equal(edit.status, 200, edit.text);
    assert.equal(edit.json.edit_session.match, 'gallery_image_id');
    const messages = duck.calls.imageGeneration.at(-1).params.messages;
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].images[0].kind, 'generated');
  });
});

test('edits：gallery_image_id 不存在 → 404', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: 'x', gallery_image_id: 'gal_missing' }
    });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'image_not_found');
  });
});

test('edits：缺少 image → 400 image_required；mask 接受但标注降级', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const missing = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: 'x', model: 'gpt-6-luna' }
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.code, 'image_required');

    const png = makePng(8, 8);
    const withMask = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: {
        prompt: '只改天空',
        model: 'gpt-6-luna',
        image: `data:image/png;base64,${png}`,
        mask: `data:image/png;base64,${png}`
      }
    });
    assert.equal(withMask.status, 200, withMask.text);
    assert.equal(withMask.json.mask_applied, false);
  });
});

test('edits：multipart mask 字段也能被接受并降级', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const png = Buffer.from(makePng(8, 8), 'base64');
    const res = await postMultipart(
      baseUrl,
      '/v1/images/edits',
      buildMultipart({ prompt: '只改左侧', model: 'gpt-6-luna' }, [
        { field: 'image', buffer: png },
        { field: 'mask', buffer: png, filename: 'mask.png' }
      ])
    );
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.mask_applied, false);
  });
});

test('generations：size / quality 注入提示词且不污染上游字段', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '雪山日出', model: 'gpt-6-luna', size: '1536x1024', quality: 'high' }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.size_requested, '1536x1024');
    // 1536x1024 是 3:2（1.5），不是 16:9。
    assert.equal(res.json.aspect_ratio, '3:2');

    const params = duck.calls.imageGeneration.at(-1).params;
    const serialized = JSON.stringify(params);
    assert.equal(params.size, undefined, '上游不能收到非标 size 字段');
    assert.equal(params.quality, undefined);
    assert.match(serialized, /3:2/);
    assert.match(serialized, /fine detail/);
  });
});

test('generations：output_format=png 时返回真实 PNG 字节', async () => {
  const duck = new MockDuckClient();
  const jpeg =
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
    'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
  duck.imageBehavior = { images: [{ b64: jpeg, format: 'jpeg', width: 1024, height: 1024 }] };
  await withServer({ duck }, async ({ baseUrl }) => {
    const res = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '一只猫', output_format: 'png' }
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.data[0].format, 'png');
    assert.ok(res.json.data[0].b64_json.startsWith('iVBORw0KGgo'), 'PNG magic bytes');
  });
});

test('stream:true：先发 partial 再发 completed 事件', async () => {
  const duck = new MockDuckClient();
  duck.imageBehavior = {
    images: [{ b64: PNG_1X1_B64, format: 'png', width: 8, height: 8 }],
    partialImages: [{ b64: PNG_1X1_B64, format: 'png' }]
  };
  await withServer({ duck }, async ({ baseUrl }) => {
    const { response, events } = await collectSSE(baseUrl, '/v1/images/generations', {
      body: { prompt: '一只鸭子', stream: true }
    });
    assert.equal(response.status, 200);
    const partial = events.find((event) => event.event === 'image_generation.partial_image');
    assert.ok(partial, '应收到 partial_image 事件');
    assert.equal(partial.json.partial_image_index, 0);
    const completed = events.find((event) => event.event === 'image_generation.completed');
    assert.ok(completed, '应收到 completed 事件');
    assert.equal(completed.json.data.length, 1);
  });
});

test('stream:true（edits）：事件名为 image_edit.*', async () => {
  const duck = new MockDuckClient();
  duck.imageBehavior = { images: [{ b64: PNG_1X1_B64, format: 'png' }] };
  await withServer({ duck }, async ({ baseUrl }) => {
    const png = makePng(8, 8);
    const { response, events } = await collectSSE(baseUrl, '/v1/images/edits', {
      body: { prompt: '改色', model: 'gpt-6-luna', image: `data:image/png;base64,${png}`, stream: true }
    });
    assert.equal(response.status, 200);
    const completed = events.find((event) => event.event === 'image_edit.completed');
    assert.ok(completed, '应收到 image_edit.completed');
  });
});

test('stream:true 的参数类错误仍返回 HTTP 4xx，而不是 200 + error 帧', async () => {
  const duck = new MockDuckClient();
  await withServer({ duck }, async ({ baseUrl }) => {
    // gallery_image_id 不存在：必须 404，不能先提交 200 SSE 再发 error 事件。
    const missing = await v1Request(baseUrl, '/v1/images/edits', {
      method: 'POST',
      body: { prompt: '改色', model: 'gpt-6-luna', gallery_image_id: 'img_does_not_exist', stream: true }
    });
    assert.equal(missing.status, 404, missing.text.slice(0, 200));
    assert.equal(missing.json.error.code, 'image_not_found');

    // size 非法同样在提交前失败。
    const badSize = await v1Request(baseUrl, '/v1/images/generations', {
      method: 'POST',
      body: { prompt: '一只猫', size: '512x512', stream: true }
    });
    assert.equal(badSize.status, 400, badSize.text.slice(0, 200));
    assert.equal(badSize.json.error.code, 'invalid_size');
  });
});
