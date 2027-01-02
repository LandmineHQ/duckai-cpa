/**
 * 图片缓存与「编辑会话链」持久层（v2.70）。
 *
 * 目标（用户需求）：
 *   1. `/v1/images/generations` / `/v1/images/edits` 产出写入画廊，成为**图片缓存**；
 *   2. `/v1/images/edits` 再次拿同一张图来编辑时，先查缓存：
 *      - 命中 → 复用该图对应的**编辑会话链**（把原始提示词 + assistant generated-image + 后续编辑指令
 *        拼成 upstream messages），保住 prefix cache 与「模型记得这张图」的上下文；
 *      - 未命中 → 新开会话，把图片作为参考图上传（PNG ≤512，上游唯一接受的形态）。
 *
 * 事实约束（不要在这里假装）：duck.ai `/duckchat/v1/chat` 是**无状态消息数组**，
 * 上游没有「按图片的会话句柄」。`durableStream.conversationId` 是**每身份一个**，不能按图分支。
 * 因此「复用会话」= 复用该图片记录保存的消息前缀（`image_sessions` 表）。
 */
import crypto from 'node:crypto';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { openDatabase } from '../db.js';
import { detectImageFormat, imageMimeType } from '../duck/image-format.js';
import { imagePixelSize } from '../duck/image-convert.js';

/** 精确字节哈希（去重与画廊命中）。 */
export function sha256ImageB64(b64) {
  return crypto.createHash('sha256').update(String(b64 || '')).digest('hex');
}

/**
 * dHash（difference hash）：9×8 灰度 → 64 bit，用于容忍重编码/缩放的近似匹配。
 * 只解码 PNG/JPEG（网关自身能解码的格式）；失败返回 null。
 */
export function computeImageDHash(b64) {
  const decoded = decodeImageForHash(b64);
  if (!decoded) return null;
  const { width, height, data } = decoded;
  const cells = [];
  for (let y = 0; y < 8; y += 1) {
    const row = [];
    for (let x = 0; x < 9; x += 1) {
      const sx = Math.min(width - 1, Math.floor((x + 0.5) * (width / 9)));
      const sy = Math.min(height - 1, Math.floor((y + 0.5) * (height / 8)));
      const offset = (sy * width + sx) * 4;
      const gray = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
      row.push(gray);
    }
    cells.push(row);
  }
  let bits = '';
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) bits += cells[y][x] > cells[y][x + 1] ? '1' : '0';
  }
  return bits;
}

function decodeImageForHash(b64) {
  const buffer = Buffer.from(String(b64 || ''), 'base64');
  if (buffer.length < 16) return null;
  try {
    const format = detectImageFormat(b64, '');
    if (format === 'jpeg') {
      const raw = jpeg.decode(buffer, { useTArray: true });
      return { width: raw.width, height: raw.height, data: Buffer.from(raw.data) };
    }
    if (format === 'png') {
      const raw = PNG.sync.read(buffer);
      return { width: raw.width, height: raw.height, data: raw.data };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 颜色签名：4×4 网格平均 RGB（48 字节）。
 *
 * dHash 在纯色/低对比图上退化（整张图所有梯度同号 → 任意两张纯色图距离≈0），
 * 必须叠加颜色约束才能避免「红色纯色图命中蓝色纯色图」。
 * @returns {number[]|null}
 */
export function computeColorSignature(b64) {
  const decoded = decodeImageForHash(b64);
  if (!decoded) return null;
  const { width, height, data } = decoded;
  const signature = [];
  for (let gy = 0; gy < 4; gy += 1) {
    for (let gx = 0; gx < 4; gx += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      const x0 = Math.floor((gx * width) / 4);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / 4));
      const y0 = Math.floor((gy * height) / 4);
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / 4));
      for (let y = y0; y < Math.min(height, y1); y += 1) {
        for (let x = x0; x < Math.min(width, x1); x += 1) {
          const offset = (y * width + x) * 4;
          r += data[offset];
          g += data[offset + 1];
          b += data[offset + 2];
          count += 1;
        }
      }
      if (!count) return null;
      signature.push(r / count, g / count, b / count);
    }
  }
  return signature;
}

/** 两个颜色签名的平均绝对误差（0–255）。 */
export function colorSignatureDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return Infinity;
  let total = 0;
  for (let i = 0; i < a.length; i += 1) {
    const left = Number(a[i]);
    const right = Number(b[i]);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return Infinity;
    total += Math.abs(left - right);
  }
  return total / a.length;
}

/** 两个 dHash 的汉明距离（入参为 64 bit 二进制字符串/十六进制）。 */
export function dhammingDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return Number.POSITIVE_INFINITY;
  const toBits = (value) =>
    /^[01]+$/.test(value) && value.length === 64
      ? value
      : BigInt(`0x${value}`).toString(2).padStart(64, '0').slice(-64);
  const left = toBits(a);
  const right = toBits(b);
  let distance = 0;
  for (let i = 0; i < 64; i += 1) if (left[i] !== right[i]) distance += 1;
  return distance;
}

const DHASH_MAX_DISTANCE = 4;
/** 颜色签名平均绝对误差阈值（0–255）：超过即视为不同图片。 */
const COLOR_MAX_DISTANCE = 12;

/* ------------------------------------------------------------------ */
/* 签名 URL（`response_format:"url"`）                                 */
/* ------------------------------------------------------------------ */

const URL_TOKEN_VERSION = 'v1';

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * 生成/校验图片签名 URL 的 HMAC 密钥。
 * 密钥持久化在 SQLite `meta`（`images.urlSigningKey`），首次访问生成 32 字节随机值。
 */
export function createImageUrlSigner({ dataDir, logger = null, ttlSeconds = 3600 } = {}) {
  if (!dataDir) throw new Error('createImageUrlSigner: dataDir is required');
  let dbPromise = null;
  let cachedKey = null;

  async function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabase({ dataDir, logger }).catch((error) => {
        dbPromise = null;
        throw error;
      });
    }
    return dbPromise;
  }

  async function getKey() {
    if (cachedKey) return cachedKey;
    const handle = await getDb();
    const existing = handle.getMeta('images.urlSigningKey');
    if (existing) {
      cachedKey = Buffer.from(String(existing), 'base64');
      if (cachedKey.length >= 16) return cachedKey;
    }
    const key = crypto.randomBytes(32);
    handle.setMeta('images.urlSigningKey', key.toString('base64'));
    cachedKey = key;
    return cachedKey;
  }

  function signatureFor(key, imageId, expiresAt) {
    return base64url(
      crypto.createHmac('sha256', key).update(`${URL_TOKEN_VERSION}.${imageId}.${expiresAt}`).digest()
    );
  }

  const ttlMs = Math.max(60, Math.trunc(Number(ttlSeconds) || 3600)) * 1000;

  return {
    /**
     * 签发图片访问 token。
     * @param {string} imageId
     * @param {{ stableBucketMs?: number, ttlMs?: number }} [options]
     *   `stableBucketMs > 0` 时把过期时间对齐到时间桶边界，避免每次刷新画廊 URL 变化导致浏览器缓存失效。
     * @returns {Promise<{ token: string, expiresAt: number }>}
     */
    async sign(imageId, options = {}) {
      const key = await getKey();
      const effectiveTtl =
        Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) >= 60_000
          ? Math.trunc(Number(options.ttlMs))
          : ttlMs;
      const bucketMs =
        Number.isFinite(Number(options.stableBucketMs)) && Number(options.stableBucketMs) >= 60_000
          ? Math.trunc(Number(options.stableBucketMs))
          : 0;
      const now = Date.now();
      const expiresAt =
        bucketMs > 0
          ? Math.ceil((now + Math.max(bucketMs, Math.trunc(effectiveTtl / 2))) / bucketMs) * bucketMs
          : now + effectiveTtl;
      return { token: `${expiresAt}.${signatureFor(key, imageId, expiresAt)}`, expiresAt };
    },
    /** @returns {Promise<boolean>} */
    async verify(imageId, token) {
      const value = String(token || '');
      const dot = value.indexOf('.');
      if (dot <= 0) return false;
      const expiresAt = Number(value.slice(0, dot));
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
      const key = await getKey();
      return timingSafeEqualString(signatureFor(key, imageId, expiresAt), value.slice(dot + 1));
    },
    /** 默认 TTL（秒），供响应头/文档使用。 */
    get ttlSeconds() {
      return Math.trunc(ttlMs / 1000);
    }
  };
}

/* ------------------------------------------------------------------ */
/* 编辑会话链                                                          */
/* ------------------------------------------------------------------ */

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * 图片缓存 store：在画廊之上增加「哈希索引 + 近似匹配 + 编辑会话链 + 签名 URL」。
 */
export function createImageCacheStore({ dataDir, logger = null } = {}) {
  if (!dataDir) throw new Error('createImageCacheStore: dataDir is required');
  let dbPromise = null;

  async function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabase({ dataDir, logger }).catch((error) => {
        dbPromise = null;
        throw error;
      });
    }
    return dbPromise;
  }

  function rowToEntry(row) {
    if (!row) return null;
    return {
      id: row.id,
      sha256: row.sha256 || null,
      dhash: row.dhash || null,
      model: row.model || null,
      identityId: row.identity_id || null,
      width: Number.isFinite(row.width) ? row.width : null,
      height: Number.isFinite(row.height) ? row.height : null,
      format: row.format || 'jpeg',
      mimeType: row.mime_type || imageMimeType(row.format || 'jpeg'),
      // v2.70：参考图别名 —— 指向「这张参考图参与生成的那张产出图」，用于命中编辑会话链。
      aliasImageId: row.alias_image_id || null,
      createdAt: row.created_at
    };
  }

  function rowToSession(row) {
    if (!row) return null;
    return {
      id: row.id,
      rootImageId: row.root_image_id,
      currentImageId: row.current_image_id || row.root_image_id,
      model: row.model || null,
      identityId: row.identity_id || null,
      messages: parseJson(row.messages_json, []),
      turnCount: Number.isFinite(row.turn_count) ? row.turn_count : 0,
      totalChars: Number.isFinite(row.total_chars) ? row.total_chars : 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  return {
    async init() {
      await getDb();
      return this;
    },

    /**
     * 记录一张图片的哈希（在 gallery.save 之后调用）。
     * @param {{ id: string, b64: string, model?: string|null, identityId?: string|null, width?: number|null, height?: number|null, format?: string|null }} entry
     */
    async indexImage(entry = {}) {
      const id = String(entry.id || '');
      const b64 = String(entry.b64 || '');
      if (!id || !b64) return null;
      const db = (await getDb()).db;
      const sha256 = sha256ImageB64(b64);
      const format = detectImageFormat(b64, entry.format || 'png');
      const size = (() => {
        const width = Number(entry.width);
        const height = Number(entry.height);
        if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
          return { width, height };
        }
        return imagePixelSize(b64);
      })();
      const dhash = computeImageDHash(b64);
      const colorSignature = computeColorSignature(b64);
      db.prepare(
        `INSERT INTO image_hashes(id, sha256, dhash, color_signature, alias_image_id, model, identity_id, width, height, format, mime_type, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           sha256 = excluded.sha256, dhash = excluded.dhash, color_signature = excluded.color_signature,
           alias_image_id = COALESCE(excluded.alias_image_id, image_hashes.alias_image_id),
           model = excluded.model, identity_id = excluded.identity_id, width = excluded.width,
           height = excluded.height, format = excluded.format, mime_type = excluded.mime_type`
      ).run(
        id,
        sha256,
        dhash,
        colorSignature ? JSON.stringify(colorSignature) : null,
        entry.aliasImageId || null,
        entry.model || null,
        entry.identityId || null,
        size?.width ?? null,
        size?.height ?? null,
        format,
        imageMimeType(format),
        Date.now()
      );
      return { id, sha256, dhash };
    },

    /** v2.70：记录/更新参考图别名（参考图 → 由它生成的产出图）。 */
    async linkReference(referenceB64, { aliasImageId, model = null } = {}) {
      const b64 = String(referenceB64 || '');
      if (!b64 || !aliasImageId) return null;
      const exact = await this.findByExact(b64, { model });
      if (!exact) return null;
      const db = (await getDb()).db;
      db.prepare('UPDATE image_hashes SET alias_image_id = ? WHERE id = ?').run(String(aliasImageId), exact.id);
      return { ...exact, aliasImageId };
    },

    /**
     * 精确命中：同一字节的图片记录（优先同模型）。
     * @returns {Promise<object|null>}
     */
    async findByExact(b64, { model = null } = {}) {
      const sha256 = sha256ImageB64(b64);
      const db = (await getDb()).db;
      if (model) {
        const row = db
          .prepare('SELECT * FROM image_hashes WHERE sha256 = ? AND model = ? ORDER BY created_at DESC LIMIT 1')
          .get(sha256, String(model));
        if (row) return rowToEntry(row);
      }
      const row = db
        .prepare('SELECT * FROM image_hashes WHERE sha256 = ? ORDER BY created_at DESC LIMIT 1')
        .get(sha256);
      return rowToEntry(row);
    },

    /**
     * 近似命中：同模型画廊内 dHash 汉明距离 ≤ 4/64。
     * 只扫描最近 N 条（默认 500），避免全表解码。
     * @returns {Promise<{ entry: object, distance: number }|null>}
     */
    async findBySimilar(b64, { model = null, limit = 500, maxDistance = DHASH_MAX_DISTANCE } = {}) {
      const target = computeImageDHash(b64);
      if (!target) return null;
      const targetColor = computeColorSignature(b64);
      const db = (await getDb()).db;
      const safeLimit = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 500)));
      const rows = model
        ? db
            .prepare(
              'SELECT * FROM image_hashes WHERE model = ? AND dhash IS NOT NULL ORDER BY created_at DESC LIMIT ?'
            )
            .all(String(model), safeLimit)
        : db
            .prepare('SELECT * FROM image_hashes WHERE dhash IS NOT NULL ORDER BY created_at DESC LIMIT ?')
            .all(safeLimit);
      let best = null;
      for (const row of rows) {
        const distance = dhammingDistance(target, row.dhash);
        if (!Number.isFinite(distance) || distance > maxDistance) continue;
        // 颜色约束：dHash 对纯色/低对比图退化，必须再要求颜色接近。
        // 没有 color_signature 的历史行（迁移前写入）无法验证颜色，宁可 miss 也不误配。
        if (!targetColor) continue;
        const stored = parseJson(row.color_signature, null);
        if (!Array.isArray(stored) || colorSignatureDistance(targetColor, stored) > COLOR_MAX_DISTANCE) continue;
        if (!best || distance < best.distance) best = { entry: rowToEntry(row), distance };
        if (best.distance === 0) break;
      }
      return best;
    },

    async getImage(id) {
      if (!id) return null;
      const db = (await getDb()).db;
      return rowToEntry(db.prepare('SELECT * FROM image_hashes WHERE id = ?').get(String(id)));
    },

    /** 解析别名：参考图记录若带 alias，返回被指向的产出图记录。 */
    async resolveAlias(entry) {
      if (!entry?.aliasImageId) return entry;
      const target = await this.getImage(entry.aliasImageId);
      return target || entry;
    },

    async getSessionByRoot(rootImageId) {
      if (!rootImageId) return null;
      const db = (await getDb()).db;
      const row = db
        .prepare('SELECT * FROM image_sessions WHERE root_image_id = ? ORDER BY updated_at DESC LIMIT 1')
        .get(String(rootImageId));
      return rowToSession(row);
    },

    async getSessionByImage(imageId) {
      if (!imageId) return null;
      const db = (await getDb()).db;
      const row = db
        .prepare(
          'SELECT * FROM image_sessions WHERE current_image_id = ? OR root_image_id = ? ORDER BY updated_at DESC LIMIT 1'
        )
        .get(String(imageId), String(imageId));
      return rowToSession(row);
    },

    async getSession(id) {
      if (!id) return null;
      const db = (await getDb()).db;
      return rowToSession(db.prepare('SELECT * FROM image_sessions WHERE id = ?').get(String(id)));
    },

    /**
     * 创建编辑会话链（新会话）。messages 为「已存在的 upstream 消息数组」。
     * @param {{ rootImageId: string, currentImageId?: string|null, model?: string|null, identityId?: string|null, messages?: Array<object> }} entry
     */
    async createSession(entry = {}) {
      const rootImageId = String(entry.rootImageId || '');
      if (!rootImageId) throw new Error('createSession requires rootImageId');
      const db = (await getDb()).db;
      const id = entry.id || `isess_${crypto.randomBytes(8).toString('hex')}`;
      const messages = Array.isArray(entry.messages) ? entry.messages.slice() : [];
      const now = Date.now();
      db.prepare(
        `INSERT INTO image_sessions(id, root_image_id, current_image_id, model, identity_id, messages_json, turn_count, total_chars, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        rootImageId,
        entry.currentImageId || rootImageId,
        entry.model || null,
        entry.identityId || null,
        JSON.stringify(messages),
        Math.trunc(Number(entry.turnCount) || 0),
        messages.reduce((sum, message) => sum + JSON.stringify(message || {}).length, 0),
        now,
        now
      );
      return this.getSession(id);
    },

    /**
     * 追加一轮（user 指令 + assistant 生成的图片）到链尾。
     * 不设消息条数上限：编辑链必须保持完整前缀，截断会让上游 prefix cache 全部失效，
     * 也会静默丢掉参考图。上下文超限交给上游报 conversation_limit，由网关转成结构化错误。
     */
    async appendTurn(sessionId, { messages = [], currentImageId = null, totalChars = null } = {}) {
      const db = (await getDb()).db;
      const session = await this.getSession(sessionId);
      if (!session) return null;
      const merged = [...session.messages, ...(Array.isArray(messages) ? messages : [])];
      const chars =
        Number.isFinite(Number(totalChars)) && Number(totalChars) >= 0
          ? Math.trunc(Number(totalChars))
          : merged.reduce((sum, message) => sum + JSON.stringify(message || {}).length, 0);
      db.prepare(
        `UPDATE image_sessions SET messages_json = ?, current_image_id = ?, turn_count = turn_count + 1,
           total_chars = ?, updated_at = ? WHERE id = ?`
      ).run(
        JSON.stringify(merged),
        currentImageId || session.currentImageId || session.rootImageId,
        chars,
        Date.now(),
        String(sessionId)
      );
      return this.getSession(sessionId);
    },

    /**
     * 删除图片的缓存元数据。
     * 注意：`image_hashes.alias_image_id` 不是外键，所以除了删自己的记录，
     * 还必须清除「指向这张图」的参考图别名，否则后续编辑会命中已不存在的画廊 id。
     */
    async removeImage(id) {
      if (!id) return false;
      const db = (await getDb()).db;
      const key = String(id);
      const result = db.prepare('DELETE FROM image_hashes WHERE id = ?').run(key);
      db.prepare('UPDATE image_hashes SET alias_image_id = NULL WHERE alias_image_id = ?').run(key);
      db.prepare('DELETE FROM image_sessions WHERE root_image_id = ? OR current_image_id = ?').run(key, key);
      return (result.changes || 0) > 0;
    },

    async stats() {
      const db = (await getDb()).db;
      return {
        images: Number(db.prepare('SELECT COUNT(*) AS cnt FROM image_hashes').get()?.cnt || 0),
        sessions: Number(db.prepare('SELECT COUNT(*) AS cnt FROM image_sessions').get()?.cnt || 0)
      };
    }
  };
}

export const __test__ = { DHASH_MAX_DISTANCE };

export default { createImageCacheStore, createImageUrlSigner, sha256ImageB64, computeImageDHash, dhammingDistance };
