/**
 * 图片工坊画廊持久层（v2.73：SQLite 元数据 + 本地磁盘二进制文件存储）。
 *
 * - 元数据保存在 `data/duckai.db` 的 `image_gallery` 表（兼容 node:sqlite 与 bun:sqlite）；
 * - 原图二进制保存在 `<dataDir>/images/orig/<id>.<ext>`，缩略图保存在 `<dataDir>/images/thumb/<id>.jpg`；
 * - 列表与默认 `get()` 仅查询元数据列，绝不读取/返回 base64；
 * - 旧版存在 `image_gallery.b64` 中的历史记录会在后台分批迁移落盘并清空 `b64` 列（访问时也可按需即时迁移）。
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from '../db.js';
import { detectImageFormat, imageMimeType } from '../duck/image-format.js';
import { createImageThumbnail, imagePixelSize } from '../duck/image-convert.js';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const META_COLUMNS = [
  'id',
  'prompt',
  'composed_prompt',
  'style',
  'aspect_ratio',
  'mood',
  'negative_prompt',
  'model',
  'model_display_name',
  'identity_id',
  'identity_label',
  'format',
  'mime_type',
  'width',
  'height',
  'file_path',
  'thumb_path',
  'size_bytes',
  'thumb_bytes',
  'sha256',
  'upstream_image_id',
  'moderation_token',
  'parent_id',
  'latency_ms',
  'created_at'
].join(', ');

function formatToExtension(format) {
  const normalized = String(format || '').toLowerCase();
  if (normalized === 'jpeg' || normalized === 'jpg') return 'jpg';
  if (normalized === 'png') return 'png';
  if (normalized === 'webp') return 'webp';
  if (normalized === 'gif') return 'gif';
  if (normalized === 'avif') return 'avif';
  return 'png';
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function resolveWithin(baseDir, relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return null;
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length || segments.some((seg) => seg === '.' || seg === '..')) return null;
  const baseResolved = path.resolve(baseDir);
  const full = path.resolve(baseResolved, ...segments);
  if (full !== baseResolved && !full.startsWith(`${baseResolved}${path.sep}`)) return null;
  return full;
}

async function writeFileAtomic(filePath, buffer) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  await fsp.writeFile(tmpPath, buffer);
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (error) {
    // Windows 下目标文件已存在时 rename 可能抛 EEXIST/EPERM
    if (error && (error.code === 'EEXIST' || error.code === 'EPERM')) {
      await fsp.unlink(filePath).catch(() => {});
      await fsp.rename(tmpPath, filePath);
      return;
    }
    await fsp.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      // ignore disk cleanup errors so deletion stays idempotent
    }
  }
}

function rowToMeta(row) {
  if (!row) return null;
  const format = row.format || 'jpeg';
  const mimeType = row.mime_type || imageMimeType(format);
  return {
    id: row.id,
    prompt: row.prompt,
    composedPrompt: row.composed_prompt,
    style: row.style || 'auto',
    aspectRatio: row.aspect_ratio || '1:1',
    mood: row.mood || 'none',
    negativePrompt: row.negative_prompt || '',
    model: row.model,
    modelDisplayName: row.model_display_name || null,
    identityId: row.identity_id || null,
    identityLabel: row.identity_label || null,
    format,
    mimeType,
    width: Number.isFinite(row.width) ? row.width : null,
    height: Number.isFinite(row.height) ? row.height : null,
    sizeBytes: Number.isFinite(row.size_bytes) ? row.size_bytes : null,
    thumbBytes: Number.isFinite(row.thumb_bytes) ? row.thumb_bytes : null,
    hasThumb: Boolean(row.thumb_path),
    sha256: row.sha256 || null,
    upstreamImageId: row.upstream_image_id || null,
    moderationToken: row.moderation_token || null,
    parentId: row.parent_id || null,
    latencyMs: Number.isFinite(row.latency_ms) ? row.latency_ms : null,
    createdAt: row.created_at
  };
}

export function createImageGalleryStore({ dataDir, logger = null, onPruned = null } = {}) {
  if (!dataDir) throw new Error('createImageGalleryStore: dataDir is required');
  const imagesDir = path.join(dataDir, 'images');
  const origDir = path.join(imagesDir, 'orig');
  const thumbDir = path.join(imagesDir, 'thumb');

  let dbPromise = null;
  let migrationPromise = null;
  let migrationScheduled = false;
  /** 单飞缩略图懒生成，避免并发请求同一张旧图重复解码。 */
  const inFlightThumbs = new Map();

  async function pruneMissingRow(db, row) {
    if (!row || !row.id) return false;
    const id = String(row.id);
    const result = db.prepare('DELETE FROM image_gallery WHERE id = ?').run(id);
    if (row.thumb_path) {
      await safeUnlink(resolveWithin(imagesDir, row.thumb_path));
    }
    if (SAFE_ID_RE.test(id)) {
      await safeUnlink(resolveWithin(imagesDir, `thumb/${id}.jpg`));
    }
    if ((result.changes || 0) > 0) {
      logger?.info?.('[image-gallery] pruned missing image record on ENOENT', {
        id,
        filePath: row.file_path || null
      });
      if (typeof onPruned === 'function') {
        try {
          await onPruned(id);
        } catch {
          // 缓存清理失败不影响主流程
        }
      }
      return true;
    }
    return false;
  }

  async function getDb() {
    if (!dbPromise) {
      dbPromise = openDatabase({ dataDir, logger }).catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  }

  async function migrateRowToDisk(db, row) {
    if (!row || !row.id || !SAFE_ID_RE.test(String(row.id))) return false;
    const rawB64 = typeof row.b64 === 'string' ? row.b64 : typeof row.legacy_b64 === 'string' ? row.legacy_b64 : '';
    if (!rawB64) return false;
    const buffer = Buffer.from(rawB64, 'base64');
    if (!buffer.length) return false;

    const format = detectImageFormat(rawB64, row.format || 'png');
    const mimeType = row.mime_type || imageMimeType(format);
    const ext = formatToExtension(format);
    const relOrigPath = `orig/${row.id}.${ext}`;
    const absOrigPath = resolveWithin(imagesDir, relOrigPath);
    if (!absOrigPath) return false;

    await writeFileAtomic(absOrigPath, buffer);
    const hash = sha256Hex(buffer);
    let width = Number(row.width);
    let height = Number(row.height);
    if (!(Number.isFinite(width) && width > 0) || !(Number.isFinite(height) && height > 0)) {
      const size = imagePixelSize(buffer);
      width = size?.width || null;
      height = size?.height || null;
    }

    db.prepare(
      `UPDATE image_gallery
         SET format = ?, mime_type = ?, width = COALESCE(width, ?), height = COALESCE(height, ?),
             file_path = ?, size_bytes = ?, sha256 = ?, b64 = ''
       WHERE id = ?`
    ).run(format, mimeType, width, height, relOrigPath, buffer.length, hash, row.id);
    return true;
  }

  async function migrateLegacyRows({ batchSize = 10, vacuum = true } = {}) {
    if (migrationPromise) return migrationPromise;
    migrationPromise = (async () => {
      const db = (await getDb()).db;
      const safeBatch = Math.max(1, Math.min(100, Math.trunc(Number(batchSize) || 10)));
      let migrated = 0;
      let failed = 0;
      const failedIds = new Set();

      while (true) {
        const rows = db
          .prepare(
            `SELECT id, format, mime_type, width, height, b64
               FROM image_gallery
              WHERE b64 IS NOT NULL AND b64 != ''
              LIMIT ?`
          )
          .all(safeBatch);
        const actionable = rows.filter((row) => !failedIds.has(row.id));
        if (!actionable.length) break;

        let batchProgressed = 0;
        for (const row of actionable) {
          try {
            const ok = await migrateRowToDisk(db, row);
            if (ok) {
              migrated += 1;
              batchProgressed += 1;
            } else {
              failed += 1;
              failedIds.add(row.id);
            }
          } catch (error) {
            failed += 1;
            failedIds.add(row.id);
            logger?.warn?.('[image-gallery] failed to migrate legacy row', {
              id: row.id,
              error: error?.message || String(error)
            });
          }
        }
        if (batchProgressed === 0) break;
        await new Promise((resolve) => setImmediate(resolve));
      }

      if (migrated > 0) {
        logger?.info?.('[image-gallery] migrated legacy base64 rows to disk files', { migrated, failed });
        if (vacuum) {
          try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
            db.exec('VACUUM');
          } catch (error) {
            logger?.warn?.('[image-gallery] post-migration VACUUM skipped', {
              error: error?.message || String(error)
            });
          }
        }
      }
      return { migrated, failed };
    })();

    try {
      return await migrationPromise;
    } finally {
      migrationPromise = null;
    }
  }

  function scheduleLegacyMigration() {
    if (migrationScheduled) return;
    migrationScheduled = true;
    setImmediate(() => {
      void migrateLegacyRows({ batchSize: 10, vacuum: true }).catch(() => {});
    });
  }

  async function ensureThumbForRow(db, row, origBuffer) {
    const id = row.id;
    if (inFlightThumbs.has(id)) return inFlightThumbs.get(id);
    const task = (async () => {
      let thumb = null;
      try {
        thumb = createImageThumbnail(origBuffer);
      } catch {
        thumb = null;
      }
      if (!thumb || !thumb.buffer?.length) {
        // 用空字符串标记“已检查，复用原图”，与 NULL“未检查”区分，避免重复解码。
        try {
          db.prepare("UPDATE image_gallery SET thumb_path = '', thumb_bytes = NULL WHERE id = ?").run(id);
        } catch {
          // ignore
        }
        return null;
      }
      const relThumbPath = `thumb/${id}.jpg`;
      const absThumbPath = resolveWithin(imagesDir, relThumbPath);
      if (!absThumbPath) return null;
      await writeFileAtomic(absThumbPath, thumb.buffer);
      try {
        db.prepare('UPDATE image_gallery SET thumb_path = ?, thumb_bytes = ? WHERE id = ?').run(
          relThumbPath,
          thumb.buffer.length,
          id
        );
      } catch {
        // ignore
      }
      return {
        buffer: thumb.buffer,
        format: thumb.format,
        mimeType: thumb.mimeType,
        sizeBytes: thumb.buffer.length,
        relThumbPath
      };
    })();
    inFlightThumbs.set(id, task);
    try {
      return await task;
    } finally {
      if (inFlightThumbs.get(id) === task) inFlightThumbs.delete(id);
    }
  }

  async function readBinary(id, { variant = 'orig' } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId || !SAFE_ID_RE.test(cleanId)) return null;
    const db = (await getDb()).db;
    let row = db
      .prepare(
        `SELECT ${META_COLUMNS},
                CASE WHEN b64 IS NOT NULL AND b64 != '' THEN b64 ELSE NULL END AS legacy_b64
           FROM image_gallery
          WHERE id = ?`
      )
      .get(cleanId);
    if (!row) return null;

    if (row.legacy_b64) {
      await migrateRowToDisk(db, row);
      row = db.prepare(`SELECT ${META_COLUMNS} FROM image_gallery WHERE id = ?`).get(cleanId);
      if (!row) return null;
    }

    const absOrig = resolveWithin(imagesDir, row.file_path);
    if (!absOrig) return null;

    const wantThumb = variant === 'thumb';
    const hashTag = (row.sha256 || cleanId).slice(0, 16);

    if (wantThumb && typeof row.thumb_path === 'string' && row.thumb_path.length > 0) {
      // 原图已被手动删除（ENOENT）时，即使残留缩略图仍在磁盘，也顺带清理数据库记录与残留缩略图。
      try {
        await fsp.access(absOrig);
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          await pruneMissingRow(db, row);
          return null;
        }
      }
      const absThumb = resolveWithin(imagesDir, row.thumb_path);
      if (absThumb) {
        try {
          const buffer = await fsp.readFile(absThumb);
          return {
            buffer,
            format: 'jpeg',
            mimeType: 'image/jpeg',
            sizeBytes: buffer.length,
            etag: `"thumb-${hashTag}"`,
            variant: 'thumb',
            item: rowToMeta(row)
          };
        } catch {
          // 缩略图文件缺失时继续读原图并重建
        }
      }
    }

    let origBuffer;
    try {
      origBuffer = await fsp.readFile(absOrig);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        await pruneMissingRow(db, row);
      }
      return null;
    }

    const actualHashTag = (row.sha256 || sha256Hex(origBuffer)).slice(0, 16);
    if (wantThumb && row.thumb_path !== '') {
      const generated = await ensureThumbForRow(db, row, origBuffer);
      if (generated) {
        const refreshed = {
          ...row,
          thumb_path: generated.relThumbPath,
          thumb_bytes: generated.sizeBytes
        };
        return {
          buffer: generated.buffer,
          format: generated.format,
          mimeType: generated.mimeType,
          sizeBytes: generated.sizeBytes,
          etag: `"thumb-${actualHashTag}"`,
          variant: 'thumb',
          item: rowToMeta(refreshed)
        };
      }
    }

    const format = row.format || 'png';
    const mimeType = row.mime_type || imageMimeType(format);
    return {
      buffer: origBuffer,
      format,
      mimeType,
      sizeBytes: origBuffer.length,
      etag: `"orig-${actualHashTag}"`,
      variant: 'orig',
      item: rowToMeta(row)
    };
  }

  return {
    imagesDir,
    origDir,
    thumbDir,

    async init() {
      await getDb();
      await fsp.mkdir(origDir, { recursive: true });
      await fsp.mkdir(thumbDir, { recursive: true });
      scheduleLegacyMigration();
      return this;
    },

    migrateLegacyRows,
    readBinary,

    async save(entry) {
      const db = (await getDb()).db;
      const rawBuffer = Buffer.isBuffer(entry.buffer)
        ? entry.buffer
        : entry.b64
          ? Buffer.from(String(entry.b64), 'base64')
          : null;
      if (!rawBuffer || !rawBuffer.length) {
        throw new Error('image_gallery.save requires non-empty b64 or buffer');
      }

      const b64Hint = typeof entry.b64 === 'string' && entry.b64 ? entry.b64 : rawBuffer.subarray(0, 64).toString('base64');
      const format = detectImageFormat(b64Hint, entry.format || 'png');
      const mimeType = imageMimeType(format);
      let width = Number(entry.width);
      let height = Number(entry.height);
      if (!(Number.isFinite(width) && width > 0) || !(Number.isFinite(height) && height > 0)) {
        const size = imagePixelSize(rawBuffer);
        width = size?.width || null;
        height = size?.height || null;
      }

      const id = entry.id || `gal_${crypto.randomBytes(8).toString('hex')}`;
      if (!SAFE_ID_RE.test(String(id))) {
        throw new Error(`image_gallery.save invalid id: ${id}`);
      }
      const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now();
      const ext = formatToExtension(format);
      const relOrigPath = `orig/${id}.${ext}`;
      const absOrigPath = resolveWithin(imagesDir, relOrigPath);
      await writeFileAtomic(absOrigPath, rawBuffer);

      let relThumbPath = '';
      let thumbBytes = null;
      try {
        const thumb = createImageThumbnail(rawBuffer);
        if (thumb && thumb.buffer?.length) {
          relThumbPath = `thumb/${id}.jpg`;
          const absThumbPath = resolveWithin(imagesDir, relThumbPath);
          await writeFileAtomic(absThumbPath, thumb.buffer);
          thumbBytes = thumb.buffer.length;
        }
      } catch (error) {
        logger?.warn?.('[image-gallery] thumbnail generation failed; falling back to original', {
          id,
          error: error?.message || String(error)
        });
      }

      const hash = sha256Hex(rawBuffer);
      db.prepare(
        `INSERT INTO image_gallery(
          id, prompt, composed_prompt, style, aspect_ratio, mood, negative_prompt,
          model, model_display_name, identity_id, identity_label,
          format, mime_type, width, height, b64,
          file_path, thumb_path, size_bytes, thumb_bytes, sha256,
          upstream_image_id, moderation_token, parent_id, latency_ms, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        String(entry.prompt || ''),
        String(entry.composedPrompt || entry.prompt || ''),
        entry.style || 'auto',
        entry.aspectRatio || '1:1',
        entry.mood || 'none',
        entry.negativePrompt || null,
        String(entry.model || ''),
        entry.modelDisplayName || null,
        entry.identityId || null,
        entry.identityLabel || null,
        format,
        mimeType,
        width,
        height,
        '',
        relOrigPath,
        relThumbPath,
        rawBuffer.length,
        thumbBytes,
        hash,
        entry.upstreamImageId || null,
        entry.moderationToken || null,
        entry.parentId || null,
        Number.isFinite(entry.latencyMs) ? Math.round(entry.latencyMs) : null,
        createdAt
      );
      return this.get(id);
    },

    async list({ limit = 24, offset = 0, style = null, model = null, q = null } = {}) {
      const db = (await getDb()).db;
      scheduleLegacyMigration();
      const where = [];
      const params = [];
      if (style && style !== 'all') {
        where.push('style = ?');
        params.push(String(style));
      }
      if (model && model !== 'all') {
        where.push('model = ?');
        params.push(String(model));
      }
      if (q && String(q).trim()) {
        where.push('(prompt LIKE ? OR composed_prompt LIKE ?)');
        const pat = `%${String(q).trim()}%`;
        params.push(pat, pat);
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM image_gallery ${clause}`).get(...params);
      const total = Number(totalRow?.cnt || 0);
      const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 24)));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const rows = db
        .prepare(`SELECT ${META_COLUMNS} FROM image_gallery ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, safeLimit, safeOffset);
      const items = rows.map((row) => rowToMeta(row));
      return {
        items,
        total,
        limit: safeLimit,
        offset: safeOffset,
        hasMore: safeOffset + items.length < total
      };
    },

    async get(id, { includeB64 = false } = {}) {
      const cleanId = String(id || '').trim();
      if (!cleanId) return null;
      if (includeB64) {
        const binary = await readBinary(cleanId, { variant: 'orig' });
        if (!binary) return null;
        const b64 = binary.buffer.toString('base64');
        return {
          ...binary.item,
          b64,
          dataUrl: `data:${binary.mimeType};base64,${b64}`
        };
      }
      const db = (await getDb()).db;
      const row = db.prepare(`SELECT ${META_COLUMNS} FROM image_gallery WHERE id = ?`).get(cleanId);
      return rowToMeta(row);
    },

    async remove(id) {
      const cleanId = String(id || '').trim();
      if (!cleanId) return false;
      const db = (await getDb()).db;
      const existing = db
        .prepare('SELECT file_path, thumb_path FROM image_gallery WHERE id = ?')
        .get(cleanId);
      const result = db.prepare('DELETE FROM image_gallery WHERE id = ?').run(cleanId);
      if ((result.changes || 0) <= 0) return false;
      if (existing?.file_path) await safeUnlink(resolveWithin(imagesDir, existing.file_path));
      if (existing?.thumb_path) await safeUnlink(resolveWithin(imagesDir, existing.thumb_path));
      return true;
    },

    async bulkRemove(ids = []) {
      const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
      if (!list.length) return { deleted: 0 };
      const db = (await getDb()).db;
      const placeholders = list.map(() => '?').join(',');
      const existingRows = db
        .prepare(`SELECT file_path, thumb_path FROM image_gallery WHERE id IN (${placeholders})`)
        .all(...list);
      const result = db.prepare(`DELETE FROM image_gallery WHERE id IN (${placeholders})`).run(...list);
      for (const row of existingRows) {
        if (row?.file_path) await safeUnlink(resolveWithin(imagesDir, row.file_path));
        if (row?.thumb_path) await safeUnlink(resolveWithin(imagesDir, row.thumb_path));
      }
      return { deleted: Number(result.changes || 0) };
    },

    async stats() {
      const db = (await getDb()).db;
      const total = db.prepare('SELECT COUNT(*) AS cnt FROM image_gallery').get()?.cnt || 0;
      const byStyle = db
        .prepare("SELECT COALESCE(style, 'auto') AS style, COUNT(*) AS cnt FROM image_gallery GROUP BY style")
        .all();
      return { total: Number(total), byStyle };
    }
  };
}

export default { createImageGalleryStore };
