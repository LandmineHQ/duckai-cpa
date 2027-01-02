/**
 * 图片工坊（ChatGPT Images 风格）提示词引擎、二进制磁盘存储 + 缩略图 + SQLite 元数据画廊 Admin API 测试（v2.73）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';

import { composeImagePrompt } from '../src/openai/image-prompt.js';
import { createImageThumbnail } from '../src/duck/image-convert.js';
import { openDatabase } from '../src/db.js';
import { withServer, adminRequest, ADMIN_TOKEN } from './helpers/test-server.js';
import { MockDuckClient, PNG_1X1_B64 } from './helpers/mock-duck.js';

/** 生成一张真实的 gradient PNG，用于验证缩略图缩放与二进制文件存储。 */
function makeGradientPng(width = 640, height = 480) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = Math.floor((x / width) * 255);
      png.data[idx + 1] = Math.floor((y / height) * 255);
      png.data[idx + 2] = ((x + y) * 3) & 255;
      png.data[idx + 3] = 255;
    }
  }
  const buffer = PNG.sync.write(png);
  return { buffer, b64: buffer.toString('base64') };
}

test('composeImagePrompt：正确组装风格/画幅/光影，auto 且无选项时保持原句', () => {
  assert.equal(composeImagePrompt({ prompt: '一只橘猫' }), '一只橘猫');
  const rich = composeImagePrompt({
    prompt: '霓虹雨夜街角',
    style: 'cyberpunk',
    aspectRatio: '16:9',
    mood: 'neon-night',
    negativePrompt: '模糊, 水印'
  });
  assert.match(rich, /Cyberpunk/);
  assert.match(rich, /16:9/);
  assert.match(rich, /nocturnal lighting/);
  assert.match(rich, /Avoid: 模糊, 水印/);
});

test('createImageThumbnail：大图生成 <=480px JPEG 缩略图，小图或不支持格式返回 null', () => {
  const big = makeGradientPng(640, 480);
  const thumb = createImageThumbnail(big.buffer, { maxDimension: 320, quality: 80 });
  assert.ok(thumb, '大图应生成缩略图');
  assert.equal(thumb.format, 'jpeg');
  assert.equal(thumb.mimeType, 'image/jpeg');
  assert.equal(thumb.width, 320);
  assert.equal(thumb.height, 240);
  // JPEG 魔数 FF D8 FF
  assert.equal(thumb.buffer[0], 0xff);
  assert.equal(thumb.buffer[1], 0xd8);
  assert.equal(thumb.buffer[2], 0xff);
  assert.ok(thumb.buffer.length < big.buffer.length, '缩略图体积应小于原图 PNG');

  // 1x1 极小 PNG 不必再转更大 JPEG
  assert.equal(createImageThumbnail(Buffer.from(PNG_1X1_B64, 'base64')), null);
  // 非 PNG/JPEG 格式返回 null
  assert.equal(createImageThumbnail(Buffer.from('RIFF0000WEBPVP8 ', 'latin1')), null);
});

test('images admin API（v2.73）：列表仅元数据无 base64、磁盘二进制 + 缩略图、ETag 304、签名鉴权、parentId 微调与清理', async () => {
  const big = makeGradientPng(640, 480);
  const duck = new MockDuckClient();
  duck.enqueueChat({
    images: [
      {
        b64: big.b64,
        format: 'png',
        id: 'up_img_1',
        moderationToken: 'mod_1',
        width: 640,
        height: 480,
        modelDisplayName: 'GPT Image'
      }
    ]
  });
  duck.enqueueChat({
    images: [{ b64: PNG_1X1_B64, format: 'png', id: 'up_img_2', width: 1, height: 1 }]
  });

  await withServer({ duck }, async ({ baseUrl, dataDir }) => {
    const presetsRes = await adminRequest(baseUrl, '/admin/api/images/presets');
    assert.equal(presetsRes.status, 200);
    assert.ok(presetsRes.json.styles.length >= 10);
    assert.ok(presetsRes.json.aspectRatios.length >= 5);
    assert.ok(presetsRes.json.models.some((m) => m.id === 'gpt-6-luna'));

    // 首次生成（不带非法字段，返回元数据 + URL，绝不含 b64/dataUrl）
    const gen1 = await adminRequest(baseUrl, '/admin/api/images/generate', {
      method: 'POST',
      body: {
        prompt: '太空柴犬',
        style: '3d-render',
        aspectRatio: '16:9',
        mood: 'golden-hour',
        model: 'gpt-6-luna'
      }
    });
    assert.equal(gen1.status, 200, gen1.text);
    assert.equal(gen1.json.items.length, 1);
    const created = gen1.json.items[0];
    const createdId = created.id;
    assert.equal(created.b64, undefined, 'generate 响应不得内嵌 b64');
    assert.equal(created.dataUrl, undefined, 'generate 响应不得内嵌 dataUrl');
    assert.match(created.imageUrl, /^\/admin\/api\/images\/content\/gal_[a-f0-9]+\?sig=/);
    assert.match(created.thumbUrl, /variant=thumb/);
    assert.match(created.downloadUrl, /download=1/);
    assert.equal(created.sizeBytes, big.buffer.length);
    assert.equal(created.hasThumb, true);
    assert.ok(created.thumbBytes > 0 && created.thumbBytes < big.buffer.length);

    const call1 = duck.calls.chat[0].params;
    assert.equal(call1.imageGeneration, true);
    assert.equal(call1.style, undefined);
    assert.equal(call1.aspectRatio, undefined);
    assert.match(call1.messages[0].content, /16:9/);

    // 校验 SQLite b64 已为空字符串，磁盘 orig 与 thumb 文件真实存在
    const db = (await openDatabase({ dataDir })).db;
    const dbRow = db.prepare('SELECT b64, file_path, thumb_path, size_bytes, thumb_bytes, sha256 FROM image_gallery WHERE id = ?').get(createdId);
    assert.equal(dbRow.b64, '', 'SQLite 中不再保存 base64 正文');
    assert.match(dbRow.file_path, /^orig\/gal_[a-f0-9]+\.png$/);
    assert.match(dbRow.thumb_path, /^thumb\/gal_[a-f0-9]+\.jpg$/);
    const origDiskPath = path.join(dataDir, 'images', dbRow.file_path);
    const thumbDiskPath = path.join(dataDir, 'images', dbRow.thumb_path);
    const origBytes = await fs.readFile(origDiskPath);
    const thumbBytes = await fs.readFile(thumbDiskPath);
    assert.deepEqual(origBytes, big.buffer, '磁盘原图应与原始 PNG 字节完全一致');
    assert.equal(thumbBytes[0], 0xff);
    assert.equal(thumbBytes[1], 0xd8);

    // 二进制端点：缩略图（无需 Bearer，凭 sig 即可访问）+ ETag 304
    const thumbRes = await fetch(`${baseUrl}${created.thumbUrl}`);
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(thumbRes.headers.get('x-content-type-options'), 'nosniff');
    const thumbEtag = thumbRes.headers.get('etag');
    assert.ok(thumbEtag, '缩略图响应应带 ETag');
    assert.deepEqual(Buffer.from(await thumbRes.arrayBuffer()), thumbBytes);

    const notMod = await fetch(`${baseUrl}${created.thumbUrl}`, { headers: { 'if-none-match': thumbEtag } });
    assert.equal(notMod.status, 304, '命中 If-None-Match 应返回 304');

    // 原图与下载端点
    const origRes = await fetch(`${baseUrl}${created.imageUrl}`);
    assert.equal(origRes.status, 200);
    assert.equal(origRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await origRes.arrayBuffer()), big.buffer);

    const dlRes = await fetch(`${baseUrl}${created.downloadUrl}`);
    assert.equal(dlRes.status, 200);
    assert.match(String(dlRes.headers.get('content-disposition')), /attachment; filename="duckai-gal_/);

    // 鉴权边界：篡改 sig → 403；无凭证 → 401；Bearer adminToken 直访 → 200
    const badSig = await fetch(`${baseUrl}/admin/api/images/content/${createdId}?sig=1.deadbeef`);
    assert.equal(badSig.status, 403);
    const badSigJson = await badSig.json();
    assert.equal(badSigJson.error.code, 'invalid_image_token');

    const noAuth = await fetch(`${baseUrl}/admin/api/images/content/${createdId}`);
    assert.equal(noAuth.status, 401);

    const bearerOk = await fetch(`${baseUrl}/admin/api/images/content/${createdId}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` }
    });
    assert.equal(bearerOk.status, 200);

    // 基于画廊作品继续微调（parentId → 从磁盘读取原图并回放 kind:'generated' + b64）
    const gen2 = await adminRequest(baseUrl, '/admin/api/images/generate', {
      method: 'POST',
      body: {
        prompt: '给它戴上一顶小皇冠',
        style: 'cyberpunk',
        parentId: createdId,
        model: 'gpt-6-luna'
      }
    });
    assert.equal(gen2.status, 200, gen2.text);
    const created2Id = gen2.json.items[0].id;
    const call2Messages = duck.calls.chat[1].params.messages;
    assert.equal(call2Messages.length, 3);
    assert.equal(call2Messages[1].role, 'assistant');
    assert.equal(call2Messages[1].images[0].kind, 'generated');
    assert.equal(call2Messages[1].images[0].id, 'up_img_1');
    assert.equal(call2Messages[1].images[0].b64, big.b64, 'parentId 回放必须还原完整原图 b64');

    // 画廊列表：严禁包含 b64/dataUrl；连续刷新签名 URL 稳定可缓存；支持分页与过滤
    const list1 = await adminRequest(baseUrl, '/admin/api/images/gallery?limit=1&offset=0');
    assert.equal(list1.status, 200);
    assert.equal(list1.json.items.length, 1);
    assert.equal(list1.json.total, 2);
    assert.equal(list1.json.hasMore, true);
    assert.equal(list1.json.items[0].b64, undefined);
    assert.equal(list1.json.items[0].dataUrl, undefined);
    assert.equal(list1.text.includes('data:image/'), false, '列表响应不得包含 data:image/ 内联数据');

    const list1Again = await adminRequest(baseUrl, '/admin/api/images/gallery?limit=1&offset=0');
    assert.equal(list1Again.json.items[0].thumbUrl, list1.json.items[0].thumbUrl, '桶化签名 URL 刷新应稳定，利于浏览器缓存');

    const page2 = await adminRequest(baseUrl, '/admin/api/images/gallery?limit=1&offset=1');
    assert.equal(page2.json.items.length, 1);
    assert.equal(page2.json.hasMore, false);
    assert.notEqual(page2.json.items[0].id, list1.json.items[0].id);

    const filtered = await adminRequest(baseUrl, '/admin/api/images/gallery?style=cyberpunk&q=%E7%9A%87%E5%86%A0');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.items.length, 1);
    assert.equal(filtered.json.items[0].id, created2Id);

    // 单条详情也不含 b64/dataUrl
    const detail = await adminRequest(baseUrl, `/admin/api/images/gallery/${createdId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.item.b64, undefined);
    assert.equal(detail.json.item.dataUrl, undefined);
    assert.equal(detail.json.item.id, createdId);

    // 删除同步清理 SQLite 与磁盘 orig + thumb 文件
    const del = await adminRequest(baseUrl, `/admin/api/images/gallery/${createdId}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);
    await assert.rejects(fs.access(origDiskPath), { code: 'ENOENT' });
    await assert.rejects(fs.access(thumbDiskPath), { code: 'ENOENT' });

    const listAfter = await adminRequest(baseUrl, '/admin/api/images/gallery');
    assert.equal(listAfter.json.items.length, 1);

    // 批量删除同样清理磁盘
    const bulkDel = await adminRequest(baseUrl, '/admin/api/images/gallery/bulk-delete', {
      method: 'POST',
      body: { ids: [created2Id] }
    });
    assert.equal(bulkDel.status, 200);
    assert.equal(bulkDel.json.deleted, 1);
    const emptyList = await adminRequest(baseUrl, '/admin/api/images/gallery');
    assert.equal(emptyList.json.items.length, 0);
  });
});

test('images gallery 历史数据兼容：旧版 SQLite b64 自动落盘迁移 + 缩略图懒生成 + 清空 b64 列', async () => {
  const big = makeGradientPng(600, 600);
  await withServer({ duck: new MockDuckClient() }, async ({ baseUrl, dataDir, server }) => {
    const db = (await openDatabase({ dataDir })).db;
    const now = Date.now();
    // 模拟旧版写入（只有 b64，没有 file_path/thumb_path/size_bytes/sha256）
    const insertLegacy = db.prepare(
      `INSERT INTO image_gallery(
        id, prompt, composed_prompt, style, aspect_ratio, mood, negative_prompt,
        model, format, mime_type, width, height, b64, created_at
      ) VALUES(?, ?, ?, 'auto', '1:1', 'none', '', 'gpt-6-luna', 'png', 'image/png', 600, 600, ?, ?)`
    );
    insertLegacy.run('gal_legacy_ondemand', '旧版按需迁移图', '旧版按需迁移图', big.b64, now);

    // 1) 列表接口直接只查元数据，不返回 b64
    const list = await adminRequest(baseUrl, '/admin/api/images/gallery');
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 1);
    assert.equal(list.text.includes('data:image/'), false);
    const onDemandItem = list.json.items.find((x) => x.id === 'gal_legacy_ondemand');
    assert.ok(onDemandItem);

    // 2) 访问第一张旧图的缩略图 URL → 即时迁移原图落盘、清空 b64、懒生成缩略图并返回 JPEG
    const thumbRes = await fetch(`${baseUrl}${onDemandItem.thumbUrl}`);
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/jpeg');
    const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
    assert.equal(thumbBuf[0], 0xff);
    assert.equal(thumbBuf[1], 0xd8);

    const row1 = db.prepare('SELECT b64, file_path, thumb_path, size_bytes FROM image_gallery WHERE id = ?').get('gal_legacy_ondemand');
    assert.equal(row1.b64, '', '按需迁移后应清空旧 b64 列');
    assert.equal(row1.size_bytes, big.buffer.length);
    assert.match(row1.file_path, /^orig\/gal_legacy_ondemand\.png$/);
    assert.match(row1.thumb_path, /^thumb\/gal_legacy_ondemand\.jpg$/);

    // 3) 插入第二条旧记录后显式触发批量迁移（含 VACUUM），验证原图落盘并清空 b64
    insertLegacy.run('gal_legacy_batch', '旧版批量迁移图', '旧版批量迁移图', big.b64, now - 1000);
    assert.ok(server.imageGallery && typeof server.imageGallery.migrateLegacyRows === 'function');
    const migrated = await server.imageGallery.migrateLegacyRows({ batchSize: 1, vacuum: true });
    assert.equal(migrated.migrated, 1, '应批量迁移剩余的 1 条旧记录');
    assert.equal(migrated.failed, 0);
    const row2 = db.prepare('SELECT b64, file_path, size_bytes FROM image_gallery WHERE id = ?').get('gal_legacy_batch');
    assert.equal(row2.b64, '', '批量迁移后应清空旧 b64 列');
    assert.equal(row2.size_bytes, big.buffer.length);
    const disk2 = await fs.readFile(path.join(dataDir, 'images', row2.file_path));
    assert.deepEqual(disk2, big.buffer);
  });
});

test('图片工坊访问时懒清理：原图 ENOENT 自动删库、清残留缩略图与缓存；仅删缩略图时自动重建', async () => {
  const big = makeGradientPng(640, 480);
  const duck = new MockDuckClient();
  for (let i = 1; i <= 3; i += 1) {
    duck.enqueueChat({
      images: [
        {
          b64: big.b64,
          format: 'png',
          width: 640,
          height: 480,
          id: `upstream_prune_${i}`,
          modelDisplayName: 'GPT Image'
        }
      ]
    });
  }

  await withServer({ duck }, async ({ baseUrl, dataDir }) => {
    const genOne = async (prompt) => {
      const res = await adminRequest(baseUrl, '/admin/api/images/generate', {
        method: 'POST',
        body: { prompt, model: 'gpt-6-luna' }
      });
      assert.equal(res.status, 200, res.text);
      return res.json.items[0];
    };

    const itemOrigReq = await genOne('原图请求触发懒清理');
    const itemThumbReq = await genOne('缩略图请求触发懒清理');
    const itemThumbOnly = await genOne('仅删缩略图自动重建');

    const { db } = await openDatabase({ dataDir });

    // 1) 手动删除 itemOrigReq 的原图，保留缩略图 → 请求原图 URL 返回 404，同时清理 DB、残留缩略图与 image_hashes 缓存
    const origPath1 = path.join(dataDir, 'images', 'orig', `${itemOrigReq.id}.png`);
    const thumbPath1 = path.join(dataDir, 'images', 'thumb', `${itemOrigReq.id}.jpg`);
    assert.ok((await fs.stat(origPath1)).size > 0);
    assert.ok((await fs.stat(thumbPath1)).size > 0);
    assert.ok(db.prepare('SELECT id FROM image_hashes WHERE id = ?').get(itemOrigReq.id), '应已写入 image_hashes 缓存');

    await fs.unlink(origPath1);
    const res1 = await fetch(`${baseUrl}${itemOrigReq.imageUrl}`);
    assert.equal(res1.status, 404);
    assert.equal(db.prepare('SELECT id FROM image_gallery WHERE id = ?').get(itemOrigReq.id), undefined, 'DB 记录应已懒清理');
    assert.equal(db.prepare('SELECT id FROM image_hashes WHERE id = ?').get(itemOrigReq.id), undefined, 'image_hashes 缓存应同步清理');
    await assert.rejects(() => fs.stat(thumbPath1), { code: 'ENOENT' });

    // 2) 手动删除 itemThumbReq 的原图，保留缩略图 → 请求缩略图 URL 也应发现原图 ENOENT，返回 404 并清理 DB 与残留缩略图
    const origPath2 = path.join(dataDir, 'images', 'orig', `${itemThumbReq.id}.png`);
    const thumbPath2 = path.join(dataDir, 'images', 'thumb', `${itemThumbReq.id}.jpg`);
    await fs.unlink(origPath2);
    const res2 = await fetch(`${baseUrl}${itemThumbReq.thumbUrl}`);
    assert.equal(res2.status, 404);
    assert.equal(db.prepare('SELECT id FROM image_gallery WHERE id = ?').get(itemThumbReq.id), undefined, '缩略图访问时也应懒清理缺失原图的记录');
    await assert.rejects(() => fs.stat(thumbPath2), { code: 'ENOENT' });

    // 3) 仅删除 itemThumbOnly 的缩略图，保留原图 → 请求缩略图返回 200 并重建缩略图文件，DB 保留
    const thumbPath3 = path.join(dataDir, 'images', 'thumb', `${itemThumbOnly.id}.jpg`);
    await fs.unlink(thumbPath3);
    const res3 = await fetch(`${baseUrl}${itemThumbOnly.thumbUrl}`);
    assert.equal(res3.status, 200);
    assert.equal(res3.headers.get('content-type'), 'image/jpeg');
    assert.ok((await fs.stat(thumbPath3)).size > 0, '缺失缩略图应从原图自动重建');
    assert.ok(db.prepare('SELECT id FROM image_gallery WHERE id = ?').get(itemThumbOnly.id));

    // 画廊列表现在应只剩 1 张完好图片
    const list = await adminRequest(baseUrl, '/admin/api/images/gallery');
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 1);
    assert.deepEqual(list.json.items.map((x) => x.id), [itemThumbOnly.id]);
  });
});
