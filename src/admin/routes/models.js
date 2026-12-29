import {
  adminCatalogItems,
  ensureCatalogLoaded,
  getCatalogState,
  getModelToolPolicy,
  modelConfigPayload,
  validateModelOverrides,
  validateModelToolPolicy
} from '../../openai/models.js';
import { badRequest } from '../../openai/errors.js';
import { methodNotAllowed, requireMethod } from './helpers.js';

async function handleModels(ctx) {
  requireMethod(ctx, ['GET', 'HEAD']);
  await ensureCatalogLoaded(ctx);
  ctx.json(200, {
    items: adminCatalogItems(ctx.config, ctx),
    catalog: getCatalogState(ctx)
  });
}

async function handleModelsConfigReset(ctx) {
  requireMethod(ctx, ['POST'], 'POST');
  await ensureCatalogLoaded(ctx);
  if (!ctx.config.models || typeof ctx.config.models !== 'object') ctx.config.models = {};
  ctx.config.models.overrides = {};
  ctx.config.models.tools = { dropUnsupported: true, perModel: {} };
  await ctx.store.saveConfig(ctx.config);
  ctx.logger?.warn?.('model config reset to defaults');
  ctx.json(200, { ok: true, ...modelConfigPayload(ctx.config, ctx) });
}

async function handleModelsRefresh(ctx) {
  requireMethod(ctx, ['POST'], 'POST');
  const before = ctx.duck?.health ? await ctx.duck.health() : null;
  const startedAt = Date.now();
  let refreshResult = null;
  let refreshError = null;
  try {
    if (typeof ctx.refreshModelCatalog === 'function') {
      refreshResult = await ctx.refreshModelCatalog({ force: true });
    } else if (typeof ctx.duck?.refreshModelCatalog === 'function') {
      refreshResult = await ctx.duck.refreshModelCatalog({ force: true });
    }
  } catch (error) {
    refreshError = error.message;
  }
  let probe = null;
  let probeError = null;
  try {
    probe = ctx.duck?.health ? await ctx.duck.health({ probe: true }) : null;
  } catch (error) {
    probeError = error.message;
  }
  const catalogState = getCatalogState(ctx);
  const catalog = adminCatalogItems(ctx.config, ctx);
  const source = catalog.length > 0 ? catalogState.source || 'upstream' : 'empty';
  const error = refreshError || refreshResult?.error || catalogState.lastError || probeError || null;
  const noteBySource = {
    upstream: '已从上游 GET /duckchat/v1/models 实时拉取模型目录、附件限制与默认模型，并持久化到 SQLite 缓存。',
    cache: '上游刷新未生效，当前使用 SQLite 缓存的上游模型目录。',
    empty: '上游模型目录尚未拉取成功，当前目录为空（模型请求将返回 503 model_catalog_unavailable）。'
  };
  ctx.json(200, {
    ok: !error && catalog.length > 0,
    catalogSource: source,
    catalogNote: noteBySource[source] || noteBySource.empty,
    modelCount: catalog.length,
    modelsVersion: catalog.map((item) => item.id).join(','),
    fetchedAt: catalogState.fetchedAt || null,
    etag: catalogState.etag || null,
    defaultModel: catalogState.defaultModel || null,
    newChatDefault: catalogState.newChatDefault || null,
    attachmentLimits: catalogState.attachmentLimits || {},
    capabilities: probe?.capabilities ?? before?.capabilities ?? null,
    upstreamVersion: probe?.version ?? before?.version ?? null,
    challengeOk: probe?.challengeOk ?? before?.challengeOk ?? null,
    latencyMs: Date.now() - startedAt,
    probedAt: Date.now(),
    error
  });
}

async function handleModelsConfig(ctx) {
  if (ctx.method === 'GET' || ctx.method === 'HEAD') {
    await ensureCatalogLoaded(ctx);
    ctx.json(200, modelConfigPayload(ctx.config, ctx));
    return;
  }
  if (ctx.method !== 'PUT' && ctx.method !== 'POST') {
    throw methodNotAllowed(ctx, 'GET, PUT');
  }
  await ensureCatalogLoaded(ctx);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : null;
  if (!body) throw badRequest('请求体必须是 JSON 对象');
  const currentCatalog = adminCatalogItems(ctx.config, ctx);
  const catalogIds = new Set(currentCatalog.map((item) => item.id));
  const { overrides, errors } = validateModelOverrides(body.overrides, catalogIds);
  if (errors.length) {
    throw badRequest(errors.join('；'), 'overrides', 'invalid_model_override');
  }
  if (!ctx.config.models || typeof ctx.config.models !== 'object') ctx.config.models = {};
  ctx.config.models.overrides = overrides;

  if (body.tools !== undefined) {
    const current = getModelToolPolicy(ctx.config);
    const { policy, errors: toolErrors } = validateModelToolPolicy(body.tools, currentCatalog);
    if (toolErrors.length) {
      throw badRequest(toolErrors.join('；'), 'tools', 'invalid_model_override');
    }
    ctx.config.models.tools = {
      dropUnsupported:
        policy.dropUnsupported === null ? current.dropUnsupported : policy.dropUnsupported !== false,
      perModel: body.tools.perModel === undefined ? current.perModel : policy.perModel
    };
  }

  await ctx.store.saveConfig(ctx.config);
  ctx.json(200, modelConfigPayload(ctx.config, ctx));
}

export { handleModels, handleModelsConfigReset, handleModelsRefresh, handleModelsConfig };
export default { handleModels, handleModelsConfigReset, handleModelsRefresh, handleModelsConfig };
