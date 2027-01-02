/**
 * HTTP server composition root for duckai-cpa v2 (pure node:http).
 *
 * Phase 1（v2.64）：HTTP 核心已拆分到 src/app/http/*，本文件保留 createServer 组合根：
 *   - 依赖装配（queue/sessions/identity/proxy/history...）
 *   - 路由 dispatch（业务 handler 不变）
 *   - 请求日志 / graceful shutdown / 对外导出
 * 路径、鉴权、状态码、错误码、SSE 事件顺序、响应头与请求体限制保持 v2.63 行为不变。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { toOpenAIError } from '../openai/errors.js';
import { createModelCatalogStore } from '../duck/models.js';
import { createUpstreamQueue } from '../upstream/queue.js';
import { createSessionsStore } from '../admin/sessions.js';
import { createImageGalleryStore } from '../admin/image-gallery.js';
import { createImageCacheStore, createImageUrlSigner } from '../openai/image-cache.js';
import { PROJECT_ROOT } from '../config.js';
import { createNullLogger } from '../logger.js';
import { readRequestBody } from '../app/http/body.js';
import { applyCaptureCors, applyCors } from '../app/http/cors.js';
import { writeMalformedUrlResponse } from '../app/http/errors.js';
import { createRouter } from '../app/http/router.js';
import { createRequestContextFactory } from '../app/http/context.js';
import { createAppRoutes } from '../app/routes/index.js';

const SERVICE_NAME = 'duckai-cpa';

/* ------------------------------------------------------------------ */
/* Package metadata                                                    */
/* ------------------------------------------------------------------ */

let cachedPackageMeta = null;

export function getPackageMeta() {
  if (cachedPackageMeta) return cachedPackageMeta;
  try {
    cachedPackageMeta = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  } catch {
    cachedPackageMeta = { name: SERVICE_NAME, version: '0.1.0' };
  }
  return cachedPackageMeta;
}

export function getServiceVersion() {
  const envVersion = typeof process.env.DUCKAI_CPA_VERSION === 'string' ? process.env.DUCKAI_CPA_VERSION.trim() : '';
  if (envVersion) return envVersion.slice(0, 100);
  return getPackageMeta().version || '0.1.0';
}

/* ------------------------------------------------------------------ */
/* createServer                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {{
 *   config: Record<string, any>,
 *   store: Record<string, any>,
 *   duck: Record<string, any>,
 *   logger?: Record<string, any>,
 *   webDir?: string,
 *   version?: string,
 *   queue?: ReturnType<typeof createUpstreamQueue>,
 *   sessions?: ReturnType<typeof createSessionsStore>,
 *   identity?: Record<string, any>|null,
 *   proxy?: Record<string, any>|null,
 *   identities?: Record<string, any>|null,
 *   pairing?: Record<string, any>|null,
 *   syncDevices?: Record<string, any>|null,
 *   chatSummaries?: Record<string, any>|null
 * }} options
 * @returns {import('node:http').Server & { closeGracefully: Function }}
 */
export function createRequestHandler(options = {}) {
  const server = createServer(options);
  const handler = server.listeners('request')[0];
  return {
    handler,
    server,
    queue: server.queue,
    sessions: server.sessions,
    serviceInfo: server.serviceInfo,
    getUpstreamHealth: server.getUpstreamHealth,
    close: server.closeGracefully
  };
}

/* ------------------------------------------------------------------ */
/* createServer                                                        */
/* ------------------------------------------------------------------ */

export function createServer(options = {}) {
  const { config, store, duck } = options;
  if (!config) throw new Error('createServer: config is required');
  if (!store) throw new Error('createServer: store is required');

  const logger = options.logger || createNullLogger();
  const version = options.version || getServiceVersion();
  const webDir = options.webDir || path.join(PROJECT_ROOT, 'web');
  const queue = options.queue || createUpstreamQueue({ config, logger });
  const sessions = options.sessions || createSessionsStore({ dataDir: store.dataDir, config, logger });
  // v2.70：图片缓存（哈希索引 / 编辑会话链 / 签名 URL）。
  let imageCache = options.imageCache || null;
  let imageSigner = options.imageSigner || null;
  if (store.dataDir) {
    if (!imageCache) {
      try {
        imageCache = createImageCacheStore({ dataDir: store.dataDir, logger });
      } catch {
        imageCache = null;
      }
    }
    if (!imageSigner) {
      try {
        imageSigner = createImageUrlSigner({ dataDir: store.dataDir, logger });
      } catch {
        imageSigner = null;
      }
    }
  }
  let imageGallery = options.imageGallery || null;
  if (!imageGallery && store.dataDir) {
    try {
      imageGallery = createImageGalleryStore({
        dataDir: store.dataDir,
        logger,
        onPruned: async (id) => {
          if (imageCache) await imageCache.removeImage(id);
        }
      });
      void imageGallery.init?.().catch(() => {});
    } catch {
      imageGallery = null;
    }
  }

  /**
   * v2.32：额度耗尽时计算「何时恢复」。
   *  - 优先用上游 limit 帧附带的 [FIXED_COST_WINDOW_USAGE] windows[].resetAt（isBlocked 优先，其次最近的未来 resetAt）；
   *  - 没有窗口信息时用 config.pool.quotaCooldownMinutes 兜底。
   */
  function resolveQuotaCooldownUntil(error, fallbackMs) {
    const nowMs = Date.now();
    const candidates = [];
    const usage = error && error.fixedCostWindowUsage;
    const windows = usage && Array.isArray(usage.windows) ? usage.windows : [];
    for (const window of windows) {
      if (!window || typeof window.resetAt !== 'string') continue;
      const at = Date.parse(window.resetAt);
      if (!Number.isFinite(at) || at <= nowMs) continue;
      candidates.push({ at, blocked: window.isBlocked === true, id: window.id || null });
    }
    if (candidates.length) {
      const blocked = candidates.filter((item) => item.blocked);
      const pool = blocked.length ? blocked : candidates;
      pool.sort((a, b) => a.at - b.at);
      return { until: pool[0].at, source: 'window_reset', windowId: pool[0].id };
    }
    return { until: nowMs + fallbackMs, source: 'fallback' };
  }

  /** 上游额度类错误 → 给当前身份打冷却标记（临时禁用）。 */
  async function markIdentityCooldownFromError(ctx, error) {
    try {
      const identityId = ctx.identityRoute && ctx.identityRoute.identityId;
      if (!identityId || !identities || typeof identities.markCooldown !== 'function') return;
      const mapped = toOpenAIError(error);
      const quotaCodes = new Set(['user_limit_exceeded', 'upstream_subscription_required']);
      const upstreamType = String(error?.upstreamType || '');
      const isQuota =
        quotaCodes.has(mapped.code) ||
        upstreamType === 'ERR_USER_LIMIT' ||
        upstreamType === 'ERR_ACCOUNT_LIMIT';
      if (!isQuota) return;
      const fallbackMs = (() => {
        const minutes = Number(ctx.config?.pool?.quotaCooldownMinutes);
        return (Number.isFinite(minutes) && minutes > 0 ? Math.min(10080, Math.floor(minutes)) : 1440) * 60 * 1000;
      })();
      const resolved = resolveQuotaCooldownUntil(error, fallbackMs);
      const scope = error?.limitScope || (upstreamType === 'ERR_ACCOUNT_LIMIT' ? 'account' : 'entity');
      await identities.markCooldown(identityId, {
        until: resolved.until,
        reason: 'quota_exhausted',
        scope,
        windows: error?.fixedCostWindowUsage?.windows || null
      });
      ctx.log.identityCooldown = {
        identityId,
        until: resolved.until,
        source: resolved.source,
        scope
      };
      logger.warn?.('identity marked cooling down', {
        identityId,
        until: new Date(resolved.until).toISOString(),
        source: resolved.source,
        scope
      });
    } catch (markError) {
      logger.warn?.('failed to mark identity cooldown', { error: markError.message });
    }
  }

  // v2.2: explicit identityStore injection (see docs/IDENTITY-SYNC.md).
  const identity = options.identity || null;
  // v2.3: explicit ProxyManager injection (docs/PROXY.md).
  const proxy = options.proxy || null;
  // v2.4: identity pool (docs/IDENTITY-POOL.md).
  const identities = options.identities || options.identityPool || null;
  // v2.5: pairing host service (docs/PAIRING-IMPL.md).
  const pairing = options.pairing || null;
  // v2.8: DuckDuckGo Sync server-device registration service.
  const syncDevices = options.syncDevices || null;
  // v2.11: /v1 X-Session-Id compaction summary store.
  const chatSummaries = options.chatSummaries || null;
  // v2.15: first-class subscriptions (one subscription can back many identities).
  const subscriptions = options.subscriptions || null;
  // v2.31：会话历史（SQLite）
  const history = options.history || null;
  const serviceStartedAt = Date.now();

  /**
   * v2.4 sessionKey extraction: X-Session-Id header wins, then body
   * session_id / conversation_id (also accepts common metadata nesting).
   */
  function extractSessionKey(req, body) {
    const header = req.headers['x-session-id'];
    if (typeof header === 'string' && header.trim()) return header.trim().slice(0, 512);
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      for (const field of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
        const value = body[field];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
      }
      for (const field of ['metadata', 'extra_body']) {
        const nested = body[field];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          const value = nested.session_id ?? nested.sessionId ?? nested.conversation_id;
          if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
        }
      }
    }
    return null;
  }

  // v2.54：会话级稳定标识（用于历史/PDF，不影响身份绑定）。Codex 等客户端可能只发 prompt_cache_key。
  function extractConversationKey(req, body) {
    for (const name of ['x-session-id', 'x-conversation-id', 'x-conversation']) {
      const value = req.headers[name];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      for (const field of ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'prompt_cache_key']) {
        const value = body[field];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
      }
      for (const field of ['metadata', 'extra_body']) {
        const nested = body[field];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          const value = nested.session_id ?? nested.sessionId ?? nested.conversation_id ?? nested.prompt_cache_key;
          if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
        }
      }
    }
    return null;
  }

  // Upstream health is cached briefly so /healthz and the admin overview do not
  // stampede the challenge endpoint.
  const healthCache = { at: 0, value: null };
  async function getUpstreamHealth({ maxAgeMs = 2000 } = {}) {
    const now = Date.now();
    if (healthCache.value && now - healthCache.at < maxAgeMs) return healthCache.value;
    const started = Date.now();
    let upstream;
    try {
      const result = typeof duck?.health === 'function' ? await duck.health() : null;
      upstream = {
        ok: result?.ok !== false,
        ...(result?.version ? { version: result.version } : {}),
        challengeOk: result?.challengeOk === true,
        ...(result?.upstreamStatus !== undefined ? { upstreamStatus: result.upstreamStatus } : {}),
        ...(typeof result?.rateLimited === 'boolean' ? { rateLimited: result.rateLimited } : {}),
        ...(result?.retryAt ? { retryAt: result.retryAt } : {}),
        ...(result?.initDone !== undefined ? { initDone: result.initDone } : {}),
        ...(result?.durableStream && typeof result.durableStream === 'object'
          ? { durableStream: result.durableStream }
          : {}),
        ...(result?.identity && typeof result.identity === 'object' ? { identity: result.identity } : {}),
        ...(result?.stats && typeof result.stats === 'object' ? { health: result.stats } : {})
      };
    } catch (error) {
      upstream = { ok: false, challengeOk: false, error: error?.message || 'health check failed' };
    }
    upstream.latencyMs = Date.now() - started;
    healthCache.at = Date.now();
    healthCache.value = upstream;
    return upstream;
  }

  // v2.72：动态模型目录。优先使用注入的 modelCatalog 或 duck.modelCatalog；
  // 否则为测试/嵌入式 DuckClient 包装一个内存目录（有数据则注入，空数组保持空目录不硬编码兜底）。
  let modelCatalog = options.modelCatalog || duck?.modelCatalog || null;
  if (!modelCatalog) {
    modelCatalog = createModelCatalogStore({ logger });
    if (typeof duck?.getModelCatalog === 'function') {
      try {
        const injectedModels = duck.getModelCatalog();
        if (Array.isArray(injectedModels) && injectedModels.length > 0) {
          const injectedState = typeof duck.getModelCatalogState === 'function' ? duck.getModelCatalogState() : {};
          modelCatalog.setSnapshot(
            {
              models: injectedModels,
              attachmentLimits: injectedState?.attachmentLimits || {},
              newChatDefault: injectedState?.newChatDefault || null
            },
            {
              source: injectedState?.source || 'injected',
              etag: injectedState?.etag || null,
              fetchedAt: injectedState?.fetchedAt || Date.now(),
              persist: false
            }
          );
        }
      } catch {
        // 保持空目录，由 503 model_catalog_unavailable 明确暴露。
      }
    }
  }

  async function refreshModelCatalog(refreshOptions = {}) {
    let result = null;
    try {
      if (typeof duck?.refreshModelCatalog === 'function') {
        result = await duck.refreshModelCatalog(refreshOptions);
      }
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    if (duck && duck.modelCatalog === modelCatalog) {
      return result || { ok: true, snapshot: modelCatalog.getSnapshot() };
    }
    if (result && result.ok === false) {
      modelCatalog.recordFetchFailure(result.error || 'model catalog refresh failed');
      return result;
    }
    try {
      if (typeof duck?.getModelCatalog === 'function') {
        const liveModels = duck.getModelCatalog();
        const liveState = typeof duck.getModelCatalogState === 'function' ? duck.getModelCatalogState() : {};
        if (Array.isArray(liveModels) && liveModels.length > 0) {
          modelCatalog.setSnapshot(
            {
              models: liveModels,
              attachmentLimits: liveState?.attachmentLimits || {},
              newChatDefault: liveState?.newChatDefault || null
            },
            {
              source: liveState?.source || 'upstream',
              etag: liveState?.etag || null,
              fetchedAt: liveState?.fetchedAt || Date.now(),
              persist: false
            }
          );
          modelCatalog.clearSummarizeUnsupported?.();
          return { ok: true, snapshot: modelCatalog.getSnapshot() };
        }
      }
    } catch {
      // 保留现有态
    }
    if (result && result.error) modelCatalog.recordFetchFailure(result.error);
    return result || { ok: false, error: 'model catalog refresh unavailable', snapshot: modelCatalog.getSnapshot() };
  }

  const baseContext = {
    config,
    store,
    duck,
    modelCatalog,
    refreshModelCatalog,
    queue,
    sessions,
    imageGallery,
    imageCache,
    imageSigner,
    reconFetch: options.reconFetch || null,
    reconOutDir: options.reconOutDir || null,
    identity,
    proxy,
    identities,
    pairing,
    syncDevices,
    chatSummaries,
    subscriptions,
    logger,
    version,
    webDir,
    serviceStartedAt,
    getUpstreamHealth
  };

  const createRequestContext = createRequestContextFactory({
    baseContext,
    config,
    store,
    duck,
    modelCatalog,
    refreshModelCatalog,
    queue,
    identities,
    history,
    responsesStore: options.responsesStore || null,
    proxy,
    logger,
    markIdentityCooldownFromError
  });

  /* ---------------------------- routing ------------------------------ */

  const routeDeps = {
    config,
    version,
    serviceStartedAt,
    getUpstreamHealth,
    identities,
    queue,
    serviceName: SERVICE_NAME
  };
  const router = createRouter(createAppRoutes({ config, webDir, serviceName: SERVICE_NAME }));

  async function dispatch(ctx) {
    const { pathname, method } = ctx;

    if (method === 'OPTIONS') {
      // v2.26：duck.ai 页面跨域 POST 到本机（capture）需要专用 CORS + Private Network Access
      if (pathname === '/admin/api/subscriptions/capture') {
        applyCaptureCors(ctx.res, ctx.req);
      } else {
        applyCors(ctx.res, config);
      }
      ctx.head(204);
      return;
    }

    applyCors(ctx.res, config);

    const matched = await router.dispatch(ctx, routeDeps);
    if (!matched) ctx.text(404, 'Not found', 'text/plain; charset=utf-8');
  }
  /* --------------------------- http server --------------------------- */

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      writeMalformedUrlResponse(res);
      return;
    }

    const ctx = createRequestContext(req, res, url.pathname, url);

    let finished = false;
    const finalize = () => {
      if (finished) return;
      finished = true;
      ctx.preHeaderKeepalive?.stop?.();
      ctx.jsonKeepalive?.stop?.();
      if (!ctx.log.record) return;
      const status =
        ctx.clientDisconnected && !res.writableEnded
          ? 499
          : Number.isInteger(ctx.log.status)
            ? ctx.log.status
            : res.statusCode;
      if (status === 499 && !ctx.log.error) ctx.log.error = 'Request aborted by client';
      const latencyMs = Date.now() - ctx.requestStartedAt;
      try {
        if (ctx.log.kind === 'upstream') {
          store.recordUpstream?.({
            source: 'v1',
            endpoint: ctx.log.endpoint,
            model: ctx.log.model,
            status,
            latencyMs,
            queueWaitMs: ctx.log.queueWaitMs,
            stream: ctx.log.stream,
            error: ctx.log.error,
            errorDetail: ctx.log.errorDetail,
            promptChars: ctx.log.promptChars,
            tokens: ctx.log.tokens ?? null,
            identityId: ctx.log.identityId ?? null,
            identityLabel: ctx.log.identityLabel ?? null,
            sessionKey: ctx.log.sessionKey ?? ctx.sessionKey ?? null,
            requestId: ctx.requestId || null,
            clientTools: ctx.log.clientTools ?? null,
            protocolInjected: Boolean(ctx.log.protocolInjected),
            upstreamMessageCount: ctx.log.upstreamMessageCount ?? null,
            conversationChain: ctx.log.conversationChain ?? null
          });
        } else if (ctx.log.kind === 'admin') {
          store.recordAdmin?.({
            endpoint: ctx.log.endpoint,
            method: ctx.method,
            status,
            latencyMs,
            error: ctx.log.error
          });
        }
      } catch (error) {
        logger.warn?.('failed to record request log', { error: error.message });
      }
    };
    res.on('finish', finalize);
    res.on('close', finalize);

    (async () => {
      try {
        if (['POST', 'PUT', 'PATCH'].includes(ctx.method)) {
          const parsed = await readRequestBody(req, { pathname: ctx.pathname });
          ctx.body = parsed.body;
          ctx.multipart = parsed.multipart;
        }
        ctx.sessionKey = extractSessionKey(req, ctx.body);
        ctx.conversationKey = extractConversationKey(req, ctx.body);
        await dispatch(ctx);
        if (!ctx.sent && !res.headersSent) {
          ctx.head(204);
        }
      } catch (error) {
        const normalized = toOpenAIError(error);
        if (normalized.status !== 499) {
          logger.debug?.(`request failed: ${ctx.method} ${ctx.pathname}`, {
            status: normalized.status,
            message: normalized.message,
            code: normalized.code
          });
          // v2.31：500 时把栈打到 warn 日志，便于定位（此前只有 debug 一行 message）
          if (normalized.status >= 500) {
            logger.warn?.(`request 500: ${ctx.method} ${ctx.pathname}`, {
              message: normalized.message,
              stack: error && error.stack ? String(error.stack).split('\n').slice(0, 8).join(' | ') : null
            });
          }
        }
        ctx.sendError(error);
      }
    })();
  });

  server.on('clientError', (error, socket) => {
    if (socket.writable && !socket.destroyed) {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch {
        socket.destroy();
      }
    } else {
      socket.destroy();
    }
    logger.debug?.('client error', { error: error?.message });
  });

  /** Graceful shutdown: stop accepting, close queue, flush sessions/store. */
  server.closeGracefully = async ({ timeoutMs = 5000 } = {}) => {
    try {
      queue.close?.();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          server.closeAllConnections?.();
        } catch {
          // ignore
        }
        done();
      }, timeoutMs);
      timer.unref?.();
      try {
        server.close(() => done());
      } catch {
        done();
      }
      try {
        server.closeIdleConnections?.();
      } catch {
        // ignore
      }
    });
    try {
      await sessions.flush?.();
    } catch (error) {
      logger.warn?.('sessions flush failed during shutdown', { error: error.message });
    }
    try {
      await store.flush?.();
    } catch (error) {
      logger.warn?.('store flush failed during shutdown', { error: error.message });
    }
  };

  // Keep Node HTTP idle connection window safely above common 60s CDN/reverse-proxy pools.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.serviceInfo = { name: SERVICE_NAME, version, startedAt: serviceStartedAt };
  server.getUpstreamHealth = getUpstreamHealth;
  server.queue = queue;
  server.sessions = sessions;
  server.imageGallery = imageGallery;
  server.identity = identity;
  server.proxy = proxy;
  server.identities = identities;
  server.pairing = pairing;
  server.syncDevices = syncDevices;
  return server;
}
