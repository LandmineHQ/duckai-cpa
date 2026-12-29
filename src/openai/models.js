/**
 * Dynamic model catalog + request-side model resolution for the OpenAI-compatible layer (v2.72).
 *
 * Source of truth is the live upstream catalog (`GET /duckchat/v1/models`) stored in
 * `src/duck/models.js#ModelCatalogStore` and persisted in SQLite. There is NO static fallback
 * model list, no hardcoded free/paid ID set, and no built-in alias table.
 *
 * When the catalog is empty (cold start without SQLite cache and upstream unreachable),
 * model resolution fails with HTTP 503 `model_catalog_unavailable` so the gateway never
 * silently falls back to stale hardcoded models.
 */

import {
  normalizeUpstreamModel,
  getAllowedReasoningEfforts,
  DEFAULT_CONTEXT_WINDOW_CHARS,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_INPUT_CHAR_LIMIT,
  DEFAULT_MAX_OUTPUT_TOKENS
} from '../duck/models.js';
import { REASONING_EFFORTS } from '../config.js';
import { badRequest, genId, modelCatalogUnavailable, modelRequiresSubscription, nowSec } from './errors.js';

export const MODEL_CREATED_AT = 1735689600; // 2025-01-01, stable "created" for /v1/models
export const TOOL_WEB_SEARCH = 'web_search';
export const TOOL_IMAGE_GENERATION = 'image_generation';
export { DEFAULT_CONTEXT_WINDOW_CHARS, DEFAULT_MAX_INPUT_CHARS, DEFAULT_MAX_OUTPUT_TOKENS };

export const MODEL_CONFIG_LIMITS = Object.freeze({
  context_window_chars: { min: 256, max: 200000, step: 100 },
  max_input_chars: { min: 64, max: 200000, step: 100 },
  max_output_tokens: { min: 16, max: 131072, step: 1 }
});
export const SESSION_LIMIT_BEHAVIORS = Object.freeze(['summarize_and_continue', 'new_chat']);
export const TOOL_NAMES = Object.freeze(['web_search', 'image_generation']);
const CHARS_PER_TOKEN_ESTIMATE = 3;
const REASONING_RANK = Object.freeze({ none: 0, minimal: 1, low: 2, medium: 3, high: 4 });
const DEFAULT_PDF_MAX_PAGES = 15;

/* ------------------------------------------------------------------ */
/* Dynamic catalog access                                              */
/* ------------------------------------------------------------------ */

function catalogFromArg(ctx) {
  if (!ctx) return null;
  if (Array.isArray(ctx)) return ctx;
  if (ctx.modelCatalog && typeof ctx.modelCatalog.getModels === 'function') {
    return ctx.modelCatalog.getModels();
  }
  if (ctx.modelCatalog && Array.isArray(ctx.modelCatalog.models)) {
    return ctx.modelCatalog.models;
  }
  if (typeof ctx.getModelCatalog === 'function') {
    return ctx.getModelCatalog();
  }
  return null;
}

/**
 * Get the current normalized model catalog (never falls back to a static list).
 * Accepts a request ctx, a catalog array, or null.
 * @param {any} [ctx]
 * @returns {Array<Record<string, any>>}
 */
export function getCatalog(ctx = null) {
  try {
    const fromStore = catalogFromArg(ctx);
    const modelCatalog = ctx && !Array.isArray(ctx) ? ctx.modelCatalog || ctx.duck?.modelCatalog || null : null;
    if (Array.isArray(fromStore) && fromStore.length > 0) {
      return fromStore.map((model) => normalizeModelEntry(model, { modelCatalog })).filter((model) => model.id);
    }
    // Fallback to ctx.duck.getModelCatalog() when ctx.modelCatalog was not wired.
    if (ctx && !Array.isArray(ctx) && !ctx.modelCatalog && typeof ctx.duck?.getModelCatalog === 'function') {
      const fromDuck = ctx.duck.getModelCatalog();
      if (Array.isArray(fromDuck) && fromDuck.length > 0) {
        return fromDuck.map((model) => normalizeModelEntry(model, { modelCatalog })).filter((model) => model.id);
      }
    }
  } catch {
    // Empty catalog when store is unavailable.
  }
  return [];
}

/**
 * Get full catalog state metadata (`source`, `fetchedAt`, `attachmentLimits`, `newChatDefault`, ...).
 * @param {any} [ctx]
 */
export function getCatalogState(ctx = null) {
  try {
    if (ctx && !Array.isArray(ctx)) {
      if (ctx.modelCatalog && typeof ctx.modelCatalog.getSnapshot === 'function') {
        return ctx.modelCatalog.getSnapshot();
      }
      if (typeof ctx.duck?.getModelCatalogState === 'function') {
        return ctx.duck.getModelCatalogState();
      }
    }
  } catch {
    // fall through to empty state
  }
  return {
    source: 'empty',
    fetchedAt: null,
    etag: null,
    lastError: null,
    models: [],
    attachmentLimits: {},
    newChatDefault: null,
    defaultModel: null
  };
}

/**
 * Ensure the catalog is loaded before handling a request. If empty, performs a single lazy
 * refresh (deduped + cooldown-protected by ModelCatalogStore). Never throws.
 * @param {any} ctx
 */
export async function ensureCatalogLoaded(ctx) {
  if (!ctx || Array.isArray(ctx)) return;
  if (getCatalog(ctx).length > 0) return;
  try {
    if (typeof ctx.refreshModelCatalog === 'function') {
      await ctx.refreshModelCatalog({ force: false });
    } else if (typeof ctx.duck?.refreshModelCatalog === 'function') {
      await ctx.duck.refreshModelCatalog({ force: false });
    }
  } catch {
    // Resolution will surface 503 model_catalog_unavailable if still empty.
  }
}

/** Paid models are derived from upstream `accessTier` / `paid` metadata — never from a hardcoded ID list. */
export function isPaidModel(idOrEntry, ctx = null) {
  if (idOrEntry && typeof idOrEntry === 'object') {
    if (typeof idOrEntry.paid === 'boolean') return idOrEntry.paid;
    if (Array.isArray(idOrEntry.accessTier) && idOrEntry.accessTier.length > 0) {
      return !idOrEntry.accessTier.map((t) => String(t).toLowerCase()).includes('free');
    }
    if (Array.isArray(idOrEntry.tiers) && idOrEntry.tiers.length > 0) {
      return !idOrEntry.tiers.map((t) => String(t).toLowerCase()).includes('free');
    }
    return false;
  }
  const id = String(idOrEntry || '').trim();
  if (!id) return false;
  const entries = Array.isArray(ctx) ? ctx : getCatalog(ctx);
  const found = entries.find((m) => m.id === id || m.model === id);
  return Boolean(found && found.paid === true);
}

/** Model tier badge: derived from upstream `accessTier` / `tier` / `tiers`. */
export function modelTier(idOrEntry, entry = null, ctx = null) {
  let source = null;
  if (idOrEntry && typeof idOrEntry === 'object') {
    source = idOrEntry;
  } else if (entry && typeof entry === 'object') {
    source = entry;
  } else {
    const id = String(idOrEntry || '').trim();
    const entries = Array.isArray(ctx) ? ctx : getCatalog(ctx);
    source = entries.find((m) => m.id === id || m.model === id) || null;
  }
  if (!source) return 'free';
  if (typeof source.tier === 'string' && source.tier.trim()) return source.tier.trim().toLowerCase();
  const tiers = Array.isArray(source.accessTier)
    ? source.accessTier.map((t) => String(t).toLowerCase())
    : Array.isArray(source.tiers)
      ? source.tiers.map((t) => String(t).toLowerCase())
      : [];
  if (tiers.includes('free')) return 'free';
  if (tiers.includes('plus')) return 'plus';
  if (tiers.includes('pro')) return 'pro';
  if (tiers.includes('internal')) return 'internal';
  return tiers[0] || (source.paid ? 'plus' : 'free');
}

/** Paid models are only available when `duck.allowPaidModels=true`. */
export function isModelAvailable(config, entryOrId, ctx = null) {
  const paid = isPaidModel(entryOrId, ctx);
  if (!paid) return true;
  return config?.duck?.allowPaidModels === true;
}

/** Add v2 free/paid metadata to a normalized catalog entry. */
export function decorateModelEntry(config, entry, ctx = null) {
  const paid = isPaidModel(entry, ctx);
  const tier = modelTier(entry, null, ctx);
  return {
    ...entry,
    paid,
    tier,
    available: !paid || config?.duck?.allowPaidModels === true,
    requires_subscription: paid,
    display_name: entry.name,
    supported_reasoning_efforts: entry.reasoningEfforts
  };
}

/** Resolve the effective identity tier for the current request (for reasoningEffortAccess & attachmentLimits). */
export function resolveEffectiveTier(ctx) {
  if (!ctx) return null;
  const routeTier = typeof ctx.identityRoute?.tier === 'string' ? ctx.identityRoute.tier.trim().toLowerCase() : '';
  if (routeTier) return routeTier;
  const candidates = [
    typeof ctx.duck?.identitySummary === 'function' ? ctx.duck.identitySummary()?.authTier : null,
    typeof ctx.duck?.identitySummary === 'function' ? ctx.duck.identitySummary()?.subscriptionTier : null,
    typeof ctx.identity?.getRedacted === 'function' ? ctx.identity.getRedacted()?.auth?.tier : null
  ];
  const normalized = [];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) normalized.push(candidate.trim().toLowerCase());
  }
  const nonFree = normalized.find((value) => value !== 'free');
  if (nonFree) return nonFree;
  if (normalized.length > 0) return 'free';
  const allowPaid = ctx?.config?.duck?.allowPaidModels;
  if (allowPaid !== true) return 'free';
  return null;
}

/**
 * Dynamic PDF page limit: explicit config override if set, otherwise upstream
 * `attachmentLimits[tier].files.maxPagesPerFile` (free=15 / plus=35 / pro=50), fallback 15.
 */
export function resolvePdfMaxPages(config, ctx = null, tier = null) {
  const explicit = Number(config?.context?.pdfSpill?.maxPages);
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.trunc(explicit));
  const effectiveTier = (typeof tier === 'string' && tier.trim() ? tier.trim() : resolveEffectiveTier(ctx) || 'free').toLowerCase();
  const limits = getCatalogState(ctx)?.attachmentLimits || {};
  const buckets = [limits[effectiveTier], limits.free, ...Object.values(limits)].filter(Boolean);
  for (const bucket of buckets) {
    const pages = Number(bucket?.files?.maxPagesPerFile);
    if (Number.isFinite(pages) && pages > 0) return Math.trunc(pages);
  }
  return DEFAULT_PDF_MAX_PAGES;
}

/* ------------------------------------------------------------------ */
/* Tool normalization                                                  */
/* ------------------------------------------------------------------ */

export function normalizeToolName(tool) {
  const value = typeof tool === 'string' ? tool.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  if (value === 'websearch' || value === 'web_search' || value === 'web_search_preview') return TOOL_WEB_SEARCH;
  if (value === 'generateimage' || value === 'generate_image' || value === 'image_generation' || value === 'imagegen') {
    return TOOL_IMAGE_GENERATION;
  }
  return null;
}

export function normalizeToolList(tools) {
  if (!Array.isArray(tools)) return [];
  const result = new Set();
  for (const tool of tools) {
    const normalized = normalizeToolName(tool);
    if (normalized) result.add(normalized);
  }
  return [TOOL_WEB_SEARCH, TOOL_IMAGE_GENERATION].filter((tool) => result.has(tool));
}

/* ------------------------------------------------------------------ */
/* Catalog normalization                                               */
/* ------------------------------------------------------------------ */

function modelContextCapabilities(raw, id, reasoningEfforts, tools, tier, modelCatalog = null) {
  const upstreamCaps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {};
  const contextWindowChars = Number.isFinite(upstreamCaps.contextWindowChars)
    ? upstreamCaps.contextWindowChars
    : Number.isFinite(raw.contextWindowChars)
      ? raw.contextWindowChars
      : Number.isFinite(raw.maxInputChars)
        ? raw.maxInputChars
        : Number.isFinite(raw.inputCharLimit)
          ? raw.inputCharLimit
          : DEFAULT_CONTEXT_WINDOW_CHARS;
  const maxOutputTokens = Number.isFinite(upstreamCaps.maxOutputTokens)
    ? upstreamCaps.maxOutputTokens
    : Number.isFinite(raw.maxOutputTokens)
      ? raw.maxOutputTokens
      : DEFAULT_MAX_OUTPUT_TOKENS;
  const maxOutputTokensEstimated =
    upstreamCaps.maxOutputTokensEstimated === true ||
    raw.maxOutputTokensEstimated === true ||
    (!Number.isFinite(raw.maxOutputTokens) && !Number.isFinite(upstreamCaps.maxOutputTokens));
  const maxInputChars = Number.isFinite(upstreamCaps.maxInputChars)
    ? upstreamCaps.maxInputChars
    : Number.isFinite(raw.maxInputChars)
      ? raw.maxInputChars
      : DEFAULT_MAX_INPUT_CHARS;
  const maxInputTokensEstimate = Math.max(1, Math.floor(maxInputChars / CHARS_PER_TOKEN_ESTIMATE));
  const inputCharLimit = Number.isFinite(raw.inputCharLimit)
    ? raw.inputCharLimit
    : Number.isFinite(upstreamCaps.inputCharLimit)
      ? upstreamCaps.inputCharLimit
      : DEFAULT_INPUT_CHAR_LIMIT;

  const unsupportedByLearning =
    modelCatalog && typeof modelCatalog.isNativeSummarizeUnsupported === 'function'
      ? modelCatalog.isNativeSummarizeUnsupported(id)
      : false;
  const explicitCompaction =
    typeof raw.compactionSupported === 'boolean'
      ? raw.compactionSupported
      : typeof upstreamCaps.compactionSupported === 'boolean'
        ? upstreamCaps.compactionSupported
        : null;
  const compactionSupported = explicitCompaction === false ? false : explicitCompaction === true ? true : !unsupportedByLearning;

  const activationSource = raw.activationTargetPairCount ?? upstreamCaps.activationTargetPairCount;
  const activationTargetPairCount =
    Number.isFinite(activationSource) && activationSource > 0 ? Math.trunc(activationSource) : 0;
  const sessionLimitBehavior = compactionSupported ? 'summarize_and_continue' : 'new_chat';
  const compactionTrigger = compactionSupported ? 'tokens' : null;
  const compactionThresholdTokens = null;
  const reasoningEffortAccess = raw.reasoningEffortAccess ?? upstreamCaps.reasoningEffortAccess ?? null;
  const supportsImageUpload =
    typeof raw.supportsImageUpload === 'boolean'
      ? raw.supportsImageUpload
      : typeof upstreamCaps.supportsImageUpload === 'boolean'
        ? upstreamCaps.supportsImageUpload
        : null;
  return {
    contextWindowChars,
    maxInputChars,
    maxInputTokensEstimate,
    maxOutputTokens,
    maxOutputTokensEstimated,
    inputCharLimit,
    compactionSupported,
    activationTargetPairCount,
    sessionLimitBehavior,
    compactionTrigger,
    compactionThresholdTokens,
    capabilities: {
      webSearch: tools.includes(TOOL_WEB_SEARCH),
      imageGeneration: tools.includes(TOOL_IMAGE_GENERATION),
      reasoningEfforts,
      reasoningEffortAccess,
      tier,
      supportsImageUpload,
      supportedFileTypes: Array.isArray(raw.supportedFileTypes) ? [...raw.supportedFileTypes] : [],
      assistantPrefillUnsupported: raw.assistantPrefillUnsupported === true,
      contextWindowChars,
      maxInputChars,
      maxOutputTokens,
      maxOutputTokensEstimated,
      inputCharLimit,
      compactionSupported,
      activationTargetPairCount,
      sessionLimitBehavior,
      compactionTrigger,
      compactionThresholdTokens
    }
  };
}

/** Normalize one catalog entry (from dynamic ModelCatalogStore or injected catalog). */
export function normalizeModelEntry(raw = {}, options = {}) {
  const modelCatalog = options.modelCatalog || null;
  const normalized = normalizeUpstreamModel(raw) || {};
  const id = String(normalized.id || raw.id || raw.model || '').trim();
  const rawReasoning = Array.isArray(raw.reasoningEfforts)
    ? raw.reasoningEfforts
    : Array.isArray(raw.supportedReasoningEfforts)
      ? raw.supportedReasoningEfforts
      : Array.isArray(raw.supportedReasoningEffort)
        ? raw.supportedReasoningEffort
        : [];
  const reasoningEfforts = Array.isArray(rawReasoning)
    ? REASONING_EFFORTS.filter((effort) => rawReasoning.map((e) => String(e).toLowerCase()).includes(effort))
    : [];
  const upstreamTools = Array.isArray(raw.tools) && raw.tools.length > 0
    ? raw.tools.map(String)
    : Array.isArray(raw.supportedTools)
      ? raw.supportedTools.map(String)
      : Array.isArray(normalized.supportedTools)
        ? normalized.supportedTools
        : [];
  const tools = normalizeToolList(upstreamTools);
  const tier = normalized.tier || modelTier(id, raw, modelCatalog);
  const capabilityFields = modelContextCapabilities(raw, id, reasoningEfforts, tools, tier, modelCatalog);
  const paid = typeof raw.paid === 'boolean' ? raw.paid : Boolean(normalized.paid);
  return {
    id,
    name: normalized.name || raw.name || raw.displayName || raw.display_name || id,
    display_name: normalized.name || raw.display_name || raw.name || id,
    shortName: normalized.shortName || (typeof raw.shortName === 'string' ? raw.shortName : undefined),
    provider: normalized.provider ?? (typeof raw.provider === 'string' ? raw.provider : null),
    createdBy: normalized.createdBy || (typeof raw.createdBy === 'string' ? raw.createdBy : 'duck.ai'),
    modelName: normalized.modelName || id,
    modelVariant: normalized.modelVariant || '',
    modelType: normalized.modelType || (typeof raw.modelType === 'string' ? raw.modelType : reasoningEfforts.length ? 'reasoning' : 'general'),
    reasoningEfforts,
    supported_reasoning_efforts: reasoningEfforts,
    reasoning: reasoningEfforts.length > 0,
    reasoningEffortAccess: normalized.reasoningEffortAccess ?? raw.reasoningEffortAccess ?? null,
    paid,
    tier,
    accessTier: normalized.accessTier || (Array.isArray(raw.accessTier) ? raw.accessTier : []),
    requires_subscription: paid,
    tools,
    upstreamTools,
    tiers: Array.isArray(raw.tiers) ? raw.tiers.map(String) : normalized.tiers || [],
    default: raw.default === true,
    costRank: Number.isFinite(raw.costRank) ? raw.costRank : null,
    isOpenSource: raw.isOpenSource === true || normalized.isOpenSource === true,
    isEncrypted: raw.isEncrypted === true || normalized.isEncrypted === true,
    supportsImageUpload: normalized.supportsImageUpload ?? raw.supportsImageUpload ?? null,
    supportedFileTypes: normalized.supportedFileTypes || (Array.isArray(raw.supportedFileTypes) ? raw.supportedFileTypes : []),
    assistantPrefillUnsupported: raw.assistantPrefillUnsupported === true || normalized.assistantPrefillUnsupported === true,
    settingId: normalized.settingId ?? raw.settingId ?? null,
    label: normalized.label ?? raw.label ?? null,
    entityHasAccess: normalized.entityHasAccess ?? raw.entityHasAccess ?? null,
    ...capabilityFields
  };
}

/** v2.21: apply config.models.overrides[id] to a model entry (returns new object). */
export function applyModelOverride(entry, override) {
  if (!entry || !override || typeof override !== 'object') return entry;
  const next = { ...entry, capabilities: { ...(entry.capabilities || {}) } };
  const contextChars = Number(override.context_window_chars);
  const inputChars = Number(override.max_input_chars);
  const outputTokens = Number(override.max_output_tokens);
  const behavior = override.session_limit_behavior;
  if (Number.isFinite(contextChars) && contextChars > 0) {
    next.contextWindowChars = Math.trunc(contextChars);
    next.capabilities.contextWindowChars = next.contextWindowChars;
  }
  if (Number.isFinite(inputChars) && inputChars > 0) {
    next.maxInputChars = Math.trunc(inputChars);
    next.maxInputTokensEstimate = Math.max(1, Math.floor(next.maxInputChars / CHARS_PER_TOKEN_ESTIMATE));
    next.inputCharLimit = Math.min(Number(next.inputCharLimit) || next.maxInputChars, next.maxInputChars);
    next.capabilities.maxInputChars = next.maxInputChars;
    next.capabilities.maxInputTokens = next.maxInputTokensEstimate;
  }
  if (Number.isFinite(outputTokens) && outputTokens > 0) {
    next.maxOutputTokens = Math.trunc(outputTokens);
    next.maxOutputTokensEstimated = false;
    next.capabilities.maxOutputTokens = next.maxOutputTokens;
    next.capabilities.maxOutputTokensEstimated = false;
  }
  if (behavior === 'new_chat' || behavior === 'summarize_and_continue') {
    next.sessionLimitBehavior = behavior;
    next.capabilities.sessionLimitBehavior = behavior;
  }
  return next;
}

export function getModelOverrides(config) {
  const overrides = config?.models?.overrides;
  return overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
}

export function validateModelToolPolicy(raw, catalogItems = []) {
  if (raw === undefined || raw === null) return { policy: null, errors: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { policy: null, errors: ['tools 必须是对象'] };
  if (raw.strictUnsupported !== undefined) {
    return { policy: null, errors: ['tools.strictUnsupported 已废弃，请使用 tools.dropUnsupported（true=静默清理）'] };
  }
  const errors = [];
  const byId = new Map((Array.isArray(catalogItems) ? catalogItems : []).map((item) => [item.id, item]));
  const perModel = {};
  if (raw.perModel !== undefined) {
    if (raw.perModel === null || typeof raw.perModel !== 'object' || Array.isArray(raw.perModel)) {
      errors.push('tools.perModel 必须是对象');
    } else {
      for (const [id, value] of Object.entries(raw.perModel)) {
        const item = byId.get(id);
        if (!item) {
          errors.push(`未知模型: ${id}`);
          continue;
        }
        if (value === null) continue;
        if (typeof value !== 'object' || Array.isArray(value)) {
          errors.push(`tools.perModel.${id} 必须是对象或 null`);
          continue;
        }
        const entry = {};
        for (const [tool, flag] of Object.entries(value)) {
          if (!TOOL_NAMES.includes(tool)) {
            errors.push(`tools.perModel.${id}.${tool}: 未知 tool（仅支持 ${TOOL_NAMES.join(' / ')}）`);
            continue;
          }
          if (typeof flag !== 'boolean') {
            errors.push(`tools.perModel.${id}.${tool}: 必须是布尔值`);
            continue;
          }
          const supported = new Set(item.tools_supported || item.tools || []);
          if (!supported.has(tool)) {
            errors.push(`模型 "${id}" 不支持 ${tool}（可选项：${[...supported].join(', ') || '无'}）`);
            continue;
          }
          entry[tool] = flag;
        }
        if (Object.keys(entry).length) perModel[id] = entry;
      }
    }
  }
  let dropUnsupported = null;
  if (raw.dropUnsupported !== undefined) {
    if (typeof raw.dropUnsupported !== 'boolean') errors.push('tools.dropUnsupported 必须是布尔值');
    else dropUnsupported = raw.dropUnsupported;
  }
  return { policy: { dropUnsupported, perModel }, errors };
}

/** 模型配置页数据：每个模型的 duck.ai 默认值 + 当前覆盖值 + 允许范围。 */
export function modelConfigPayload(config, ctx = null) {
  const overrides = getModelOverrides(config);
  const toolPolicy = getModelToolPolicy(config);
  const catalogState = getCatalogState(ctx);
  const items = getCatalog(ctx).map((entry) => {
    const override = overrides[entry.id];
    const effective = applyModelOverride(entry, override);
    const toolState = effectiveModelTools(config, entry);
    return {
      id: entry.id,
      name: entry.name,
      provider: entry.provider,
      tier: entry.tier,
      paid: entry.paid,
      access_tier: entry.accessTier || [],
      compaction_supported: entry.compactionSupported === true,
      reasoning_efforts: Array.isArray(entry.reasoningEfforts) ? entry.reasoningEfforts : [],
      reasoning_efforts_supported: Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.length > 0,
      reasoning_effort_access: entry.reasoningEffortAccess || null,
      supports_image_upload: entry.supportsImageUpload ?? null,
      supported_file_types: entry.supportedFileTypes || [],
      session_limit_behavior: entry.sessionLimitBehavior || (entry.compactionSupported ? 'summarize_and_continue' : 'new_chat'),
      defaults: {
        context_window_chars: entry.contextWindowChars,
        max_input_chars: entry.maxInputChars,
        input_char_limit: entry.inputCharLimit,
        max_output_tokens: entry.maxOutputTokens,
        max_output_tokens_estimated: entry.maxOutputTokensEstimated === true
      },
      override: override || null,
      tools: TOOL_NAMES.map((tool) => ({
        name: tool,
        supported: toolState.supported.includes(tool),
        enabled: toolState.enabled.includes(tool)
      })),
      tools_supported: toolState.supported,
      tools_enabled: toolState.enabled,
      tools_disabled: toolState.disabled,
      effective: {
        context_window_chars: effective.contextWindowChars,
        max_input_chars: effective.maxInputChars,
        max_input_tokens: effective.maxInputTokensEstimate,
        max_output_tokens: effective.maxOutputTokens,
        max_output_tokens_estimated: effective.maxOutputTokensEstimated === true,
        session_limit_behavior: effective.sessionLimitBehavior
      }
    };
  });
  return {
    object: 'model_config',
    limits: MODEL_CONFIG_LIMITS,
    drop_unsupported_tool: toolPolicy.dropUnsupported !== false,
    tool_names: TOOL_NAMES,
    defaults: {
      context_window_chars: DEFAULT_CONTEXT_WINDOW_CHARS,
      max_input_chars: DEFAULT_MAX_INPUT_CHARS,
      max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      session_limit_behavior: 'new_chat'
    },
    catalog: {
      source: catalogState.source || 'empty',
      fetchedAt: catalogState.fetchedAt || null,
      etag: catalogState.etag || null,
      lastError: catalogState.lastError || null,
      defaultModel: defaultModelId(config, ctx),
      newChatDefault: catalogState.newChatDefault || null,
      attachmentLimits: catalogState.attachmentLimits || {}
    },
    items
  };
}

/**
 * Validate/normalize admin-submitted overrides; returns `{ overrides, errors }`.
 * Uses the current dynamic catalog IDs (passed as Set) — if omitted, empty catalog rejects all IDs.
 */
export function validateModelOverrides(raw, catalogIds = new Set()) {
  if (raw === undefined || raw === null) return { overrides: {}, errors: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { overrides: {}, errors: ['overrides 必须是对象'] };
  }
  const ids = catalogIds instanceof Set ? catalogIds : new Set(Array.isArray(catalogIds) ? catalogIds : []);
  const overrides = {};
  const errors = [];
  for (const [id, value] of Object.entries(raw)) {
    if (!ids.has(id)) {
      errors.push(ids.size === 0 ? `模型目录尚未加载，无法校验模型: ${id}` : `未知模型: ${id}`);
      continue;
    }
    if (value === null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${id}: 配置必须是对象或 null`);
      continue;
    }
    const entry = {};
    const checkNumber = (field, input) => {
      const bounds = MODEL_CONFIG_LIMITS[field];
      if (input === undefined || input === null || input === '') return undefined;
      const parsed = Number(input);
      if (!Number.isFinite(parsed)) {
        errors.push(`${id}.${field}: 必须是数字`);
        return undefined;
      }
      if (parsed < bounds.min || parsed > bounds.max) {
        errors.push(`${id}.${field}: 需在 ${bounds.min}–${bounds.max} 之间`);
        return undefined;
      }
      return Math.trunc(parsed);
    };
    const contextChars = checkNumber('context_window_chars', value.context_window_chars);
    const inputChars = checkNumber('max_input_chars', value.max_input_chars);
    const outputTokens = checkNumber('max_output_tokens', value.max_output_tokens);
    if (contextChars !== undefined) entry.context_window_chars = contextChars;
    if (inputChars !== undefined) entry.max_input_chars = inputChars;
    if (outputTokens !== undefined) entry.max_output_tokens = outputTokens;
    if (value.session_limit_behavior !== undefined) {
      if (!SESSION_LIMIT_BEHAVIORS.includes(value.session_limit_behavior)) {
        errors.push(`${id}.session_limit_behavior: 只允许 ${SESSION_LIMIT_BEHAVIORS.join(' / ')}`);
      } else {
        entry.session_limit_behavior = value.session_limit_behavior;
      }
    }
    if (entry.max_input_chars !== undefined && entry.context_window_chars !== undefined && entry.max_input_chars > entry.context_window_chars) {
      errors.push(`${id}: max_input_chars 不能大于 context_window_chars`);
    }
    overrides[id] = entry;
  }
  return { overrides, errors };
}

export function getAliasMap(config) {
  const configured = config?.models?.aliases;
  return configured && typeof configured === 'object' && !Array.isArray(configured) ? { ...configured } : {};
}

/**
 * Effective default model id (resolved, never an alias):
 *   1. config.duck.defaultModel (if non-empty and present in current catalog, or catalog empty)
 *   2. upstream newChatDefault.modelId (if present in catalog)
 *   3. first free model in catalog
 *   4. first model in catalog
 *   5. null (catalog empty)
 */
export function defaultModelId(config, ctx = null) {
  const configured = typeof config?.duck?.defaultModel === 'string' ? config.duck.defaultModel.trim() : '';
  const entries = getCatalog(ctx);
  const catalogState = getCatalogState(ctx);
  if (entries.length === 0) {
    return configured || catalogState?.newChatDefault?.modelId || null;
  }
  const aliasMap = getAliasMap(config);
  const resolveOne = (id) => resolveAliasTarget(aliasMap, id, entries);
  if (configured) {
    const matched = resolveOne(configured);
    if (matched) return matched.id;
  }
  const upstreamDefault = catalogState?.newChatDefault?.modelId;
  if (upstreamDefault) {
    const matched = resolveOne(upstreamDefault);
    if (matched) return matched.id;
  }
  const firstFree = entries.find((entry) => !entry.paid);
  return (firstFree || entries[0]).id;
}

function resolveAliasTarget(aliasMap, id, entries = []) {
  let current = String(id || '').trim();
  const seen = new Set();
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || seen.has(current)) break;
    seen.add(current);
    const mapped = aliasMap[current] ?? aliasMap[current.toLowerCase()];
    if (typeof mapped === 'string' && mapped.trim()) {
      current = mapped.trim();
      continue;
    }
    if (current.startsWith('duck-')) {
      current = current.slice(5);
      continue;
    }
    break;
  }
  if (!Array.isArray(entries) || !entries.length) return current;
  return (
    entries.find((entry) => entry.id === current) ||
    entries.find((entry) => entry.id.toLowerCase() === current.toLowerCase()) ||
    entries.find((entry) => entry.id.toLowerCase() === current.replace(/^duck-/, '').toLowerCase()) ||
    null
  );
}

/**
 * Resolve a requested model id against the live dynamic catalog.
 * Throws 503 `model_catalog_unavailable` when catalog is empty (cold start & upstream unreachable),
 * 400 `model_not_found` for unknown ids, and 403 `model_requires_subscription` for paid models
 * when `duck.allowPaidModels` is false.
 */
export function resolveModel(config, requestedId, { param = 'model', ctx = null, catalog = null } = {}) {
  const entries = catalog ? getCatalog(catalog) : getCatalog(ctx);
  if (!entries.length) {
    const state = getCatalogState(ctx);
    throw modelCatalogUnavailable({
      lastError: state?.lastError || null,
      fetchedAt: state?.fetchedAt || null
    });
  }
  const raw =
    requestedId == null || requestedId === ''
      ? defaultModelId(config, ctx)
      : String(requestedId).trim();
  if (!raw) throw badRequest('Missing required parameter: "model"', param, 'model_required');

  const aliasMap = getAliasMap(config);
  const target = resolveAliasTarget(aliasMap, raw);
  const model =
    entries.find((entry) => entry.id === target) ||
    entries.find((entry) => entry.id === target.toLowerCase()) ||
    entries.find((entry) => entry.id.toLowerCase() === target.toLowerCase()) ||
    null;

  if (!model) {
    const available = entries.map((entry) => entry.id).join(', ');
    throw badRequest(`Unknown model "${raw}". Available models: ${available}`, param, 'model_not_found');
  }

  if (isPaidModel(model) && config?.duck?.allowPaidModels !== true) {
    throw modelRequiresSubscription(model.id);
  }

  return {
    requested: raw,
    id: model.id,
    model: decorateModelEntry(config, model, ctx),
    paid: Boolean(model.paid),
    aliased: model.id !== raw,
    resolvedFrom: target !== raw ? target : undefined
  };
}

/**
 * Validate/normalize a reasoning effort against the model's supported list (and optional identity tier).
 * Invalid enum values → 400. Valid-but-unsupported values (including tier-restricted efforts) are
 * downgraded to the nearest supported effort, with a note.
 */
export function resolveReasoningEffort(model, requested, { param = 'reasoning_effort', tier = null } = {}) {
  const requestedEffort = requested == null || requested === '' ? 'none' : String(requested).trim().toLowerCase();
  if (!REASONING_EFFORTS.includes(requestedEffort)) {
    throw badRequest(
      `Invalid ${param}: "${requested}". Expected one of: ${REASONING_EFFORTS.join(', ')}`,
      param,
      'invalid_reasoning_effort'
    );
  }

  const allSupported = Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts : [];
  const supported = getAllowedReasoningEfforts(model, tier);
  if (requestedEffort === 'none') {
    return { effort: 'none', requested: requestedEffort, adjusted: false, note: null };
  }
  if (supported.length === 0) {
    if (allSupported.length > 0 && tier) {
      return {
        effort: 'none',
        requested: requestedEffort,
        adjusted: true,
        note: `model "${model?.id || 'unknown'}" does not grant "${requestedEffort}" for tier "${tier}"; using "none"`
      };
    }
    return {
      effort: 'none',
      requested: requestedEffort,
      adjusted: true,
      note: `model "${model?.id || 'unknown'}" has no reasoning support; using "none"`
    };
  }
  if (supported.includes(requestedEffort)) {
    return { effort: requestedEffort, requested: requestedEffort, adjusted: false, note: null };
  }

  const supportedSorted = [...supported].sort((a, b) => REASONING_RANK[a] - REASONING_RANK[b]);
  const min = supportedSorted[0];
  const max = supportedSorted[supportedSorted.length - 1];
  const requestedRank = REASONING_RANK[requestedEffort];
  let effort;
  if (requestedRank < REASONING_RANK[min]) {
    effort = min;
  } else if (requestedRank > REASONING_RANK[max]) {
    effort = max;
  } else {
    let best = supportedSorted[0];
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of supportedSorted) {
      const distance = Math.abs(REASONING_RANK[candidate] - requestedRank);
      if (distance < bestDistance || (distance === bestDistance && REASONING_RANK[candidate] > REASONING_RANK[best])) {
        best = candidate;
        bestDistance = distance;
      }
    }
    effort = best;
  }

  return {
    effort,
    requested: requestedEffort,
    adjusted: effort !== requestedEffort,
    note: `model "${model?.id || 'unknown'}" supports reasoning_effort ${supportedSorted.join('/')}${tier ? ` (tier ${tier})` : ''}; using "${effort}"`
  };
}

/** v2.23: read model tool policy config (`dropUnsupported` + `perModel`). */
export function getModelToolPolicy(config) {
  const raw = config?.models?.tools;
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const perModel =
    source.perModel && typeof source.perModel === 'object' && !Array.isArray(source.perModel) ? source.perModel : {};
  return { dropUnsupported: source.dropUnsupported !== false, perModel };
}

/** Upstream-supported tools for a model + admin-toggled effective tools. */
export function effectiveModelTools(config, entry) {
  const supported = Array.isArray(entry?.tools) ? entry.tools.filter(Boolean) : [];
  const { perModel } = getModelToolPolicy(config);
  const override = perModel[entry?.id] && typeof perModel[entry.id] === 'object' ? perModel[entry.id] : {};
  const enabled = supported.filter((tool) => override[tool] !== false);
  const disabled = supported.filter((tool) => override[tool] === false);
  return { supported, enabled, disabled };
}

export function modelSupportsTool(model, tool) {
  const normalized = normalizeToolName(tool);
  if (!normalized) return false;
  return Array.isArray(model?.tools) && model.tools.includes(normalized);
}

export function parseTools(config, tools, { param = 'tools' } = {}) {
  const result = { webSearch: false, imageGeneration: false, unsupported: [], malformed: [] };
  if (tools == null) return result;
  if (!Array.isArray(tools)) throw badRequest(`"${param}" must be an array`, param, 'invalid_tools');

  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') {
      throw badRequest(`Each entry of "${param}" must be an object`, param, 'invalid_tools');
    }
    const type = typeof tool.type === 'string' ? tool.type.trim().toLowerCase() : '';
    if (type === 'web_search' || type === 'web_search_preview' || type === 'websearch') {
      result.webSearch = true;
    } else if (type === 'image_generation') {
      result.imageGeneration = true;
    } else if (type === 'function') {
      // Client function calling handled by tool-protocol.js.
    } else {
      result.unsupported.push(type || '(missing type)');
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* GET /v1/models                                                      */
/* ------------------------------------------------------------------ */

export function listModelsPayload(config, ctx = null) {
  const catalog = getCatalog(ctx);
  const catalogState = getCatalogState(ctx);
  const aliasMap = getAliasMap(config);
  const overrides = getModelOverrides(config);
  const effectiveDefault = defaultModelId(config, ctx);
  const entries = [];
  const seen = new Set();

  const pushEntry = (id, entry, aliasOf = null) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const toolState = effectiveModelTools(config, entry);
    entries.push({
      id,
      object: 'model',
      created: MODEL_CREATED_AT,
      owned_by: entry.createdBy,
      created_by: entry.createdBy,
      provider: entry.provider,
      name: entry.name,
      display_name: entry.name,
      model_name: entry.modelName,
      model_variant: entry.modelVariant,
      short_name: entry.shortName || null,
      setting_id: entry.settingId || null,
      label: entry.label || null,
      paid: entry.paid,
      tier: entry.tier,
      access_tier: entry.accessTier || [],
      available: isModelAvailable(config, entry, ctx),
      requires_subscription: entry.paid,
      reasoning: entry.reasoning,
      supported_reasoning_efforts: entry.reasoningEfforts,
      supportedReasoningEffort: entry.reasoningEfforts,
      reasoning_effort_access: entry.reasoningEffortAccess || null,
      supports_image_upload: entry.supportsImageUpload ?? null,
      supported_file_types: entry.supportedFileTypes || [],
      assistant_prefill_unsupported: entry.assistantPrefillUnsupported === true,
      model_type: entry.modelType,
      tools: toolState.enabled,
      tools_supported: toolState.supported,
      tools_disabled: toolState.disabled,
      tiers: entry.tiers,
      context_window: entry.maxInputTokensEstimate,
      context_window_chars: entry.contextWindowChars,
      max_input_tokens: entry.maxInputTokensEstimate,
      max_input_chars: entry.maxInputChars,
      input_char_limit: entry.inputCharLimit,
      compaction_supported: entry.compactionSupported === true,
      activation_target_pair_count: entry.activationTargetPairCount,
      compaction_trigger: entry.compactionTrigger ?? null,
      compaction_threshold_tokens: entry.compactionThresholdTokens ?? null,
      session_limit_behavior: entry.sessionLimitBehavior ?? (entry.compactionSupported ? 'summarize_and_continue' : 'new_chat'),
      max_output_tokens: entry.maxOutputTokens,
      max_output_tokens_estimated: entry.maxOutputTokensEstimated === true,
      capabilities: entry.capabilities,
      default: entry.id === effectiveDefault || entry.default,
      ...(aliasOf ? { alias_of: aliasOf } : {}),
      ...(entry.isOpenSource ? { is_open_source: true } : {}),
      ...(entry.isEncrypted ? { is_encrypted: true } : {})
    });
  };

  for (const entry of catalog) {
    const effective = applyModelOverride(entry, overrides[entry.id]);
    pushEntry(entry.id, effective);
    pushEntry(`duck-${entry.id}`, effective, entry.id);
  }

  return {
    object: 'list',
    data: entries,
    default_model: effectiveDefault,
    catalog_source: catalogState.source || 'empty',
    catalog_fetched_at: catalogState.fetchedAt || null,
    attachment_limits: catalogState.attachmentLimits || {}
  };
}

export async function handleListModels(req, res, ctx) {
  ctx.log.endpoint = 'GET /v1/models';
  await ensureCatalogLoaded(ctx);
  ctx.json(200, listModelsPayload(ctx.config, ctx));
}

/** Short catalog used by admin overview/models. */
export function adminCatalogItems(config, ctx = null) {
  const overrides = getModelOverrides(config);
  const effectiveDefault = defaultModelId(config, ctx);
  return getCatalog(ctx).map((entry) => {
    const decorated = decorateModelEntry(config, applyModelOverride(entry, overrides[entry.id]), ctx);
    const toolState = effectiveModelTools(config, decorated);
    return {
      id: decorated.id,
      name: decorated.name,
      display_name: decorated.display_name,
      provider: decorated.provider,
      createdBy: decorated.createdBy,
      modelName: decorated.modelName,
      modelVariant: decorated.modelVariant,
      modelType: decorated.modelType,
      settingId: decorated.settingId,
      label: decorated.label,
      paid: decorated.paid,
      tier: decorated.tier,
      access_tier: decorated.accessTier || [],
      available: decorated.available,
      requires_subscription: decorated.requires_subscription,
      reasoning: decorated.reasoning,
      reasoningEfforts: decorated.reasoningEfforts,
      supported_reasoning_efforts: decorated.supported_reasoning_efforts,
      supportedReasoningEffort: decorated.supported_reasoning_efforts,
      reasoning_effort_access: decorated.reasoningEffortAccess || null,
      supports_image_upload: decorated.supportsImageUpload ?? null,
      supported_file_types: decorated.supportedFileTypes || [],
      assistant_prefill_unsupported: decorated.assistantPrefillUnsupported === true,
      tools: toolState.enabled,
      tools_supported: toolState.supported,
      tools_disabled: toolState.disabled,
      upstreamTools: decorated.upstreamTools,
      tiers: decorated.tiers,
      context_window: decorated.maxInputTokensEstimate,
      context_window_chars: decorated.contextWindowChars,
      max_input_tokens: decorated.maxInputTokensEstimate,
      max_output_tokens: decorated.maxOutputTokens,
      max_output_tokens_estimated: decorated.maxOutputTokensEstimated === true,
      max_input_chars: decorated.maxInputChars,
      input_char_limit: decorated.inputCharLimit,
      compaction_supported: decorated.compactionSupported === true,
      activation_target_pair_count: decorated.activationTargetPairCount,
      compaction_trigger: decorated.compactionTrigger ?? null,
      compaction_threshold_tokens: decorated.compactionThresholdTokens ?? null,
      session_limit_behavior:
        decorated.sessionLimitBehavior ?? (decorated.compactionSupported ? 'summarize_and_continue' : 'new_chat'),
      capabilities: decorated.capabilities,
      default: decorated.id === effectiveDefault,
      costRank: decorated.costRank
    };
  });
}

/** Convenience for tests / diagnostics. */
export function modelId() {
  return genId('model_');
}

export function timestamp() {
  return nowSec();
}
