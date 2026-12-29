// Dynamic duck.ai model catalog engine (v2.72).
//
// Source of truth: upstream `GET /duckchat/v1/models` (`models`, `attachmentLimits`, `newChatDefault`).
// No static model list, free/paid ID list, or compaction allow-list is hardcoded here.
// Snapshots and native-summarize self-learning state are persisted in SQLite `meta` (data/duckai.db).

import { openDatabase } from '../db.js';

export const DEFAULT_CONTEXT_WINDOW_CHARS = 20000;
export const DEFAULT_MAX_INPUT_CHARS = 19500;
export const DEFAULT_INPUT_CHAR_LIMIT = 16000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_CATALOG_TTL_MS = 15 * 60 * 1000;
export const LAZY_RETRY_COOLDOWN_MS = 15 * 1000;
export const SUMMARIZE_UNSUPPORTED_TTL_MS = 24 * 60 * 60 * 1000;

export const REASONING_EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high']);

export const PROVIDER_DISPLAY_NAMES = Object.freeze({
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  mistral: 'Mistral AI',
  google: 'Google',
  tinfoil: 'Tinfoil',
  duckduckgo: 'DuckDuckGo'
});

const META_KEY_SNAPSHOT = 'model_catalog.snapshot';
const META_KEY_SUMMARIZE_UNSUPPORTED = 'model_catalog.summarize_unsupported';

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeLowerTierList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tier = item.trim().toLowerCase();
    if (!tier || seen.has(tier)) continue;
    seen.add(tier);
    out.push(tier);
  }
  return out;
}

function normalizeApiToolName(tool) {
  const value = typeof tool === 'string' ? tool.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  if (value === 'websearch' || value === 'web_search' || value === 'web_search_preview') return 'web_search';
  if (
    value === 'generateimage' ||
    value === 'generate_image' ||
    value === 'image_generation' ||
    value === 'imagegen'
  ) {
    return 'image_generation';
  }
  return null;
}

function normalizeApiTools(tools) {
  if (!Array.isArray(tools)) return [];
  const set = new Set();
  for (const tool of tools) {
    const normalized = normalizeApiToolName(tool);
    if (normalized) set.add(normalized);
  }
  return ['web_search', 'image_generation'].filter((tool) => set.has(tool));
}

function normalizeReasoningEfforts(raw) {
  const list = Array.isArray(raw.supportedReasoningEffort)
    ? raw.supportedReasoningEffort
    : Array.isArray(raw.supportedReasoningEfforts)
      ? raw.supportedReasoningEfforts
      : Array.isArray(raw.reasoningEfforts)
        ? raw.reasoningEfforts
        : [];
  const set = new Set(list.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase()));
  return REASONING_EFFORT_ORDER.filter((effort) => set.has(effort));
}

function normalizeReasoningEffortAccess(raw) {
  if (!Array.isArray(raw)) return null;
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    if (!id) continue;
    list.push({
      id,
      accessTier: normalizeLowerTierList(item.accessTier),
      entityHasAccess: typeof item.entityHasAccess === 'boolean' ? item.entityHasAccess : null
    });
  }
  return list.length ? list : null;
}

/**
 * Normalize one raw model object (from upstream `/duckchat/v1/models` or a minimal injected catalog entry)
 * into the canonical gateway model shape. Paid/tier classification is derived exclusively from `accessTier`
 * (or explicit `paid` when `accessTier` is absent); no hardcoded model IDs are consulted.
 */
export function normalizeUpstreamModel(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? raw.model ?? '').trim();
  if (!id) return null;

  const provider =
    typeof raw.provider === 'string' && raw.provider.trim()
      ? raw.provider.trim().toLowerCase()
      : typeof raw.createdBy === 'string' && raw.createdBy.trim()
        ? raw.createdBy.trim().toLowerCase()
        : null;

  const createdBy =
    (typeof raw.createdBy === 'string' && raw.createdBy.trim()) ||
    (provider && PROVIDER_DISPLAY_NAMES[provider]) ||
    provider ||
    'duck.ai';

  const accessTier = normalizeLowerTierList(raw.accessTier ?? raw.tiers);
  let paid;
  let tier;
  if (accessTier.length > 0) {
    paid = !accessTier.includes('free');
    tier = accessTier.includes('free')
      ? 'free'
      : accessTier.includes('plus')
        ? 'plus'
        : accessTier.includes('pro')
          ? 'pro'
          : accessTier[0];
  } else {
    paid = raw.paid === true || raw.requires_subscription === true;
    const explicitTier = typeof raw.tier === 'string' ? raw.tier.trim().toLowerCase() : '';
    tier = explicitTier || (paid ? 'plus' : 'free');
  }

  const supportedTools = normalizeStringList(raw.supportedTools ?? raw.upstreamTools);
  const apiToolsSource = Array.isArray(raw.tools) && raw.tools.length > 0 ? raw.tools : supportedTools;
  const tools = normalizeApiTools(apiToolsSource);
  // Also check upstream canonical names directly so raw supportedTools like ["WebSearch"] map to web_search.
  for (const upstreamTool of supportedTools) {
    const mapped = normalizeApiToolName(upstreamTool);
    if (mapped && !tools.includes(mapped)) tools.push(mapped);
  }
  const normalizedTools = ['web_search', 'image_generation'].filter((t) => tools.includes(t));

  const supportedReasoningEfforts = normalizeReasoningEfforts(raw);
  const reasoningEffortAccess = normalizeReasoningEffortAccess(raw.reasoningEffortAccess);

  const modelName = typeof raw.modelName === 'string' ? raw.modelName.trim() : '';
  const modelVariant = typeof raw.modelVariant === 'string' ? raw.modelVariant.trim() : '';
  const joined = [modelName, modelVariant].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const name =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.displayName === 'string' && raw.displayName.trim()) ||
    (typeof raw.display_name === 'string' && raw.display_name.trim()) ||
    joined ||
    id;

  const shortName =
    (typeof raw.modelShortName === 'string' && raw.modelShortName.trim()) ||
    (typeof raw.shortName === 'string' && raw.shortName.trim()) ||
    undefined;

  const inputCharLimit = Number.isFinite(Number(raw.inputCharLimit))
    ? Math.trunc(Number(raw.inputCharLimit))
    : DEFAULT_INPUT_CHAR_LIMIT;

  const supportsImageUpload =
    typeof raw.supportsImageUpload === 'boolean'
      ? raw.supportsImageUpload
      : typeof raw.inputImageSupport === 'boolean'
        ? raw.inputImageSupport
        : Boolean(raw.inputImageSupport?.isAvailable)
          ? true
          : null;

  const supportedFileTypes = normalizeStringList(raw.supportedFileTypes);
  const assistantPrefillUnsupported = raw.assistantPrefillUnsupported === true;
  const settingId = raw.settingId != null && String(raw.settingId).trim() ? String(raw.settingId).trim() : null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : null;
  const entityHasAccess = typeof raw.entityHasAccess === 'boolean' ? raw.entityHasAccess : null;
  const isOpenSource = raw.isOpenSource === true;
  const isEncrypted = raw.isEncrypted === true || provider === 'tinfoil';

  const modelType =
    typeof raw.modelType === 'string' && raw.modelType.trim()
      ? raw.modelType.trim()
      : supportedReasoningEfforts.length > 0
        ? 'reasoning'
        : 'general';

  const reasoningEfforts = [...supportedReasoningEfforts];
  const compactionExplicit =
    typeof raw.compactionSupported === 'boolean' ? raw.compactionSupported : null;

  const contextWindowChars = Number.isFinite(raw.contextWindowChars)
    ? raw.contextWindowChars
    : Number.isFinite(raw.maxInputChars)
      ? raw.maxInputChars
      : Number.isFinite(raw.inputCharLimit)
        ? raw.inputCharLimit
        : DEFAULT_CONTEXT_WINDOW_CHARS;
  const maxInputChars = Number.isFinite(raw.maxInputChars)
    ? raw.maxInputChars
    : DEFAULT_MAX_INPUT_CHARS;
  const maxOutputTokens = Number.isFinite(raw.maxOutputTokens)
    ? raw.maxOutputTokens
    : DEFAULT_MAX_OUTPUT_TOKENS;
  const maxOutputTokensEstimated =
    typeof raw.maxOutputTokensEstimated === 'boolean'
      ? raw.maxOutputTokensEstimated
      : !Number.isFinite(raw.maxOutputTokens);
  const maxInputTokensEstimate = Math.max(1, Math.floor(maxInputChars / 3));

  const capabilities = {
    webSearch: normalizedTools.includes('web_search'),
    imageGeneration: normalizedTools.includes('image_generation'),
    reasoningEfforts,
    reasoningEffortAccess,
    tier,
    accessTier,
    supportsImageUpload,
    supportedFileTypes,
    assistantPrefillUnsupported,
    contextWindowChars,
    maxInputChars,
    maxInputTokensEstimate,
    inputCharLimit,
    maxOutputTokens,
    maxOutputTokensEstimated,
    activationTargetPairCount: 0,
    compactionThresholdTokens: null
  };

  const model = {
    model: id,
    id,
    provider,
    modelName: modelName || name,
    modelVariant: modelVariant || '',
    displayName: name,
    name,
    display_name: name,
    ...(shortName ? { shortName } : {}),
    createdBy,
    modelType,
    paid,
    tier,
    accessTier,
    tiers: accessTier,
    available: !paid,
    requires_subscription: paid,
    reasoningEfforts,
    supportedReasoningEfforts: reasoningEfforts,
    supportedReasoningEffort: reasoningEfforts,
    reasoning: reasoningEfforts.length > 0,
    reasoningEffortAccess,
    tools: normalizedTools,
    supportedTools,
    upstreamTools: supportedTools,
    supportsImageUpload,
    supportedFileTypes,
    assistantPrefillUnsupported,
    settingId,
    label,
    entityHasAccess,
    isOpenSource,
    isEncrypted,
    costRank: Number.isFinite(raw.costRank) ? raw.costRank : null,
    default: raw.default === true,
    inputCharLimit,
    contextWindowChars,
    maxInputChars,
    maxInputTokensEstimate,
    maxOutputTokens,
    maxOutputTokensEstimated,
    compactionExplicit,
    compactionSupported: compactionExplicit !== false,
    activationTargetPairCount: 0,
    compactionTrigger: compactionExplicit !== false ? 'tokens' : null,
    compactionThresholdTokens: null,
    sessionLimitBehavior: compactionExplicit !== false ? 'summarize_and_continue' : 'new_chat',
    capabilities
  };
  return model;
}

export function normalizeAttachmentLimitBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return null;
  const filesRaw = bucket.files && typeof bucket.files === 'object' ? bucket.files : {};
  const imagesRaw = bucket.images && typeof bucket.images === 'object' ? bucket.images : {};
  const num = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.trunc(Number(value)) : null);
  return {
    files: {
      maxPerConversation: num(filesRaw.maxPerConversation),
      maxFileSizeMB: num(filesRaw.maxFileSizeMB),
      maxTotalFileSizeBytes: num(filesRaw.maxTotalFileSizeBytes),
      maxPagesPerFile: num(filesRaw.maxPagesPerFile)
    },
    images: {
      maxPerTurn: num(imagesRaw.maxPerTurn),
      maxPerConversation: num(imagesRaw.maxPerConversation),
      maxInputCharsWithAttachments: num(imagesRaw.maxInputCharsWithAttachments)
    }
  };
}

export function normalizeAttachmentLimits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const [tierKey, bucket] of Object.entries(raw)) {
    const key = typeof tierKey === 'string' ? tierKey.trim().toLowerCase() : '';
    if (!key) continue;
    const normalized = normalizeAttachmentLimitBucket(bucket);
    if (normalized) result[key] = normalized;
  }
  return result;
}

export function normalizeUpstreamModelsPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.models)) {
    return null;
  }
  const models = [];
  const seen = new Set();
  for (const item of raw.models) {
    const normalized = normalizeUpstreamModel(item);
    if (!normalized || seen.has(normalized.model)) continue;
    seen.add(normalized.model);
    models.push(normalized);
  }
  const attachmentLimits = normalizeAttachmentLimits(raw.attachmentLimits);
  const newChatDefaultRaw =
    raw.newChatDefault && typeof raw.newChatDefault === 'object' && !Array.isArray(raw.newChatDefault)
      ? raw.newChatDefault
      : null;
  const newChatDefault =
    newChatDefaultRaw && typeof newChatDefaultRaw.modelId === 'string' && newChatDefaultRaw.modelId.trim()
      ? {
          modelId: newChatDefaultRaw.modelId.trim(),
          reasoningEffort:
            typeof newChatDefaultRaw.reasoningEffort === 'string' && newChatDefaultRaw.reasoningEffort.trim()
              ? newChatDefaultRaw.reasoningEffort.trim().toLowerCase()
              : 'none'
        }
      : null;
  const summarizeUnsupported =
    raw.summarizeUnsupported && typeof raw.summarizeUnsupported === 'object' && !Array.isArray(raw.summarizeUnsupported)
      ? { ...raw.summarizeUnsupported }
      : {};
  return { models, attachmentLimits, newChatDefault, summarizeUnsupported };
}

/**
 * Allowed reasoning efforts for a model under an optional identity tier.
 * When `tier` is provided and `modelEntry.reasoningEffortAccess` is present, filters by
 * `accessTier.includes(tier)`; otherwise falls back to the model's full supported list.
 */
export function getAllowedReasoningEfforts(modelEntry, tier = null) {
  if (!modelEntry) return [];
  const base = Array.isArray(modelEntry.reasoningEfforts)
    ? modelEntry.reasoningEfforts
    : Array.isArray(modelEntry.supportedReasoningEfforts)
      ? modelEntry.supportedReasoningEfforts
      : Array.isArray(modelEntry.supportedReasoningEffort)
        ? modelEntry.supportedReasoningEffort
        : [];
  const normalizedTier = typeof tier === 'string' && tier.trim() ? tier.trim().toLowerCase() : null;
  const access = Array.isArray(modelEntry.reasoningEffortAccess)
    ? modelEntry.reasoningEffortAccess
    : Array.isArray(modelEntry.capabilities?.reasoningEffortAccess)
      ? modelEntry.capabilities.reasoningEffortAccess
      : null;
  if (!normalizedTier || !access || !access.length) {
    return [...base];
  }
  const allowed = new Set();
  for (const item of access) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    if (!id) continue;
    const tiers = Array.isArray(item.accessTier) ? item.accessTier.map((t) => String(t).toLowerCase()) : [];
    if (tiers.includes(normalizedTier)) allowed.add(id);
  }
  const filtered = base.filter((effort) => allowed.has(String(effort).toLowerCase()));
  return filtered;
}

export class ModelCatalogStore {
  constructor({ dataDir = null, logger = null, ttlMs = DEFAULT_CATALOG_TTL_MS } = {}) {
    this.dataDir = dataDir;
    this.logger = logger;
    this.ttlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_CATALOG_TTL_MS;
    this.dbHandle = null;
    this._initialized = false;
    this._loadPromise = null;
    this._models = [];
    this._attachmentLimits = {};
    this._newChatDefault = null;
    this._source = 'empty';
    this._fetchedAt = null;
    this._etag = null;
    this._lastError = null;
    this._lastAttemptAt = null;
    this._summarizeUnsupported = {};
  }

  async init() {
    if (this._initialized) return this;
    if (this._loadPromise) return this._loadPromise;
    this._loadPromise = (async () => {
      await this.loadFromDb();
      this._initialized = true;
      return this;
    })().finally(() => {
      this._loadPromise = null;
    });
    return this._loadPromise;
  }

  async _ensureDb() {
    if (this.dbHandle) return this.dbHandle;
    if (!this.dataDir) return null;
    try {
      this.dbHandle = await openDatabase({ dataDir: this.dataDir, logger: this.logger });
      return this.dbHandle;
    } catch (error) {
      this.logger?.warn?.('[model-catalog] sqlite unavailable; running in-memory only', { error: error?.message });
      return null;
    }
  }

  async loadFromDb() {
    const db = await this._ensureDb();
    if (!db) return;
    try {
      const rawSnapshot = db.getMeta(META_KEY_SNAPSHOT, null);
      if (rawSnapshot) {
        const parsed = JSON.parse(rawSnapshot);
        const normalized = normalizeUpstreamModelsPayload(parsed);
        if (normalized && normalized.models.length > 0) {
          this._models = normalized.models;
          this._attachmentLimits = normalized.attachmentLimits;
          this._newChatDefault = normalized.newChatDefault;
          this._fetchedAt = Number.isFinite(Number(parsed.fetchedAt)) ? Number(parsed.fetchedAt) : null;
          this._etag = typeof parsed.etag === 'string' && parsed.etag ? parsed.etag : null;
          this._source = 'cache';
          this._lastError = null;
          if (parsed.summarizeUnsupported && typeof parsed.summarizeUnsupported === 'object') {
            this._summarizeUnsupported = { ...parsed.summarizeUnsupported };
          }
        }
      }
      const rawUnsupported = db.getMeta(META_KEY_SUMMARIZE_UNSUPPORTED, null);
      if (rawUnsupported) {
        const parsed = JSON.parse(rawUnsupported);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this._summarizeUnsupported = { ...this._summarizeUnsupported, ...parsed };
        }
      }
    } catch (error) {
      this.logger?.warn?.('[model-catalog] failed to load cached catalog from sqlite', { error: error?.message });
    }
  }

  _persistSnapshot() {
    if (!this.dbHandle) return;
    try {
      this.dbHandle.setMeta(
        META_KEY_SNAPSHOT,
        JSON.stringify({
          schemaVersion: 1,
          fetchedAt: this._fetchedAt,
          etag: this._etag,
          models: this._models.map((m) => ({
            id: m.model,
            provider: m.provider,
            name: m.name,
            modelShortName: m.shortName,
            modelName: m.modelName,
            modelVariant: m.modelVariant,
            settingId: m.settingId,
            supportsImageUpload: m.supportsImageUpload,
            supportedTools: m.supportedTools,
            supportedReasoningEffort: m.supportedReasoningEfforts,
            reasoningEffortAccess: m.reasoningEffortAccess,
            accessTier: m.accessTier,
            supportedFileTypes: m.supportedFileTypes,
            assistantPrefillUnsupported: m.assistantPrefillUnsupported,
            entityHasAccess: m.entityHasAccess,
            label: m.label,
            inputCharLimit: m.inputCharLimit,
            modelType: m.modelType,
            isOpenSource: m.isOpenSource,
            isEncrypted: m.isEncrypted
          })),
          attachmentLimits: this._attachmentLimits,
          newChatDefault: this._newChatDefault,
          summarizeUnsupported: this._summarizeUnsupported
        })
      );
    } catch (error) {
      this.logger?.warn?.('[model-catalog] failed to persist snapshot to sqlite', { error: error?.message });
    }
  }

  _persistSummarizeUnsupported() {
    if (!this.dbHandle) return;
    try {
      this.dbHandle.setMeta(META_KEY_SUMMARIZE_UNSUPPORTED, JSON.stringify(this._summarizeUnsupported));
    } catch (error) {
      this.logger?.warn?.('[model-catalog] failed to persist summarize_unsupported', { error: error?.message });
    }
  }

  _withDynamicState(model) {
    const unsupported = this.isNativeSummarizeUnsupported(model.model);
    const compactionSupported = model.compactionExplicit === false ? false : !unsupported;
    return {
      ...model,
      available: !model.paid,
      compactionSupported,
      compactionTrigger: compactionSupported ? 'tokens' : null,
      compactionThresholdTokens: null,
      sessionLimitBehavior: compactionSupported ? 'summarize_and_continue' : 'new_chat',
      capabilities: {
        ...model.capabilities,
        compactionSupported,
        compactionTrigger: compactionSupported ? 'tokens' : null,
        compactionThresholdTokens: null,
        sessionLimitBehavior: compactionSupported ? 'summarize_and_continue' : 'new_chat'
      }
    };
  }

  _resolveDefaultId(models = this._models) {
    if (!models.length) return null;
    const byId = new Map(models.map((m) => [m.model, m]));
    const defaultId = this._newChatDefault?.modelId;
    if (defaultId && byId.has(defaultId)) return defaultId;
    const firstFree = models.find((m) => !m.paid);
    return (firstFree || models[0]).model;
  }

  _decorateModelList(models) {
    const defaultId = this._resolveDefaultId(models);
    return models.map((m) => {
      const dynamic = this._withDynamicState(m);
      return {
        ...dynamic,
        default: m.model === defaultId
      };
    });
  }

  setSnapshot(rawPayload, { source = 'upstream', etag = null, fetchedAt = Date.now(), persist = true } = {}) {
    const normalized = normalizeUpstreamModelsPayload(rawPayload);
    if (!normalized) {
      throw new Error('invalid upstream model catalog payload');
    }
    this._models = normalized.models;
    this._attachmentLimits = normalized.attachmentLimits;
    this._newChatDefault = normalized.newChatDefault;
    this._source = source;
    this._fetchedAt = Number.isFinite(Number(fetchedAt)) ? Number(fetchedAt) : Date.now();
    this._etag = typeof etag === 'string' && etag ? etag : null;
    this._lastError = null;
    this._lastAttemptAt = this._fetchedAt;
    if (persist) {
      this._persistSnapshot();
    }
    return this.getSnapshot();
  }

  touchNotModified({ etag = null, fetchedAt = Date.now() } = {}) {
    this._fetchedAt = Number.isFinite(Number(fetchedAt)) ? Number(fetchedAt) : Date.now();
    this._lastAttemptAt = this._fetchedAt;
    if (typeof etag === 'string' && etag) this._etag = etag;
    this._lastError = null;
    if (this._models.length > 0) {
      this._source = 'upstream';
      this._persistSnapshot();
    }
    return this.getSnapshot();
  }

  recordFetchFailure(error) {
    this._lastError = typeof error === 'string' ? error : error?.message || 'model catalog fetch failed';
    this._lastAttemptAt = Date.now();
    return this.getSnapshot();
  }

  getModels() {
    return this._decorateModelList(this._models);
  }

  hasModels() {
    return this._models.length > 0;
  }

  isFresh(now = Date.now()) {
    if (this._models.length === 0 || !this._fetchedAt) return false;
    return now - this._fetchedAt < this.ttlMs;
  }

  getSnapshot() {
    const models = this.getModels();
    const defaultModel = this.getDefaultModelId(null, null);
    return {
      schemaVersion: 1,
      source: models.length > 0 ? this._source : 'empty',
      fetchedAt: this._fetchedAt,
      etag: this._etag,
      lastError: this._lastError,
      lastAttemptAt: this._lastAttemptAt,
      models,
      attachmentLimits: { ...this._attachmentLimits },
      newChatDefault: this._newChatDefault ? { ...this._newChatDefault } : null,
      defaultModel
    };
  }

  getSummary() {
    const models = this._models;
    const defaultModel = this._resolveDefaultId(models);
    return {
      source: models.length > 0 ? this._source : 'empty',
      count: models.length,
      fetchedAt: this._fetchedAt,
      etag: this._etag,
      lastAttemptAt: this._lastAttemptAt,
      lastError: this._lastError,
      defaultModel,
      newChatDefault: this._newChatDefault ? { ...this._newChatDefault } : null,
      attachmentLimits: { ...this._attachmentLimits },
      summarizeUnsupportedCount: Object.keys(this._summarizeUnsupported).length
    };
  }

  findModel(id, aliasMap = null) {
    if (!id) return null;
    const raw = String(id).trim();
    if (!raw) return null;
    const models = this.getModels();
    const resolveOne = (candidate) => {
      if (!candidate) return null;
      const target = String(candidate).trim();
      const stripped = target.startsWith('duck-') ? target.slice(5) : target;
      return (
        models.find((m) => m.model === target) ||
        models.find((m) => m.model === stripped) ||
        models.find((m) => m.model.toLowerCase() === target.toLowerCase()) ||
        models.find((m) => m.model.toLowerCase() === stripped.toLowerCase()) ||
        null
      );
    };
    if (aliasMap && typeof aliasMap === 'object' && !Array.isArray(aliasMap)) {
      const mapped = aliasMap[raw] ?? aliasMap[raw.toLowerCase()];
      if (typeof mapped === 'string' && mapped.trim()) {
        const found = resolveOne(mapped);
        if (found) return found;
      }
    }
    return resolveOne(raw);
  }

  getDefaultModelId(configuredDefault = null, aliasMap = null) {
    const models = this.getModels();
    if (!models.length) return null;
    if (typeof configuredDefault === 'string' && configuredDefault.trim()) {
      const found = this.findModel(configuredDefault.trim(), aliasMap);
      if (found) return found.model;
    }
    return this._resolveDefaultId(models);
  }

  getAttachmentLimits(tier = 'free') {
    const key = typeof tier === 'string' && tier.trim() ? tier.trim().toLowerCase() : 'free';
    if (this._attachmentLimits[key]) return { ...this._attachmentLimits[key] };
    if (this._attachmentLimits.free) return { ...this._attachmentLimits.free };
    const firstKey = Object.keys(this._attachmentLimits)[0];
    return firstKey ? { ...this._attachmentLimits[firstKey] } : null;
  }

  getMaxPdfPages(tier = 'free', fallback = 15) {
    const limits = this.getAttachmentLimits(tier);
    const pages = Number(limits?.files?.maxPagesPerFile);
    return Number.isFinite(pages) && pages > 0 ? Math.trunc(pages) : fallback;
  }

  isNativeSummarizeUnsupported(modelId) {
    const key = String(modelId || '').trim();
    if (!key) return false;
    const entry = this._summarizeUnsupported[key];
    if (!entry) return false;
    const at = Number(entry.at || 0);
    if (at > 0 && Date.now() - at >= SUMMARIZE_UNSUPPORTED_TTL_MS) {
      delete this._summarizeUnsupported[key];
      this._persistSummarizeUnsupported();
      return false;
    }
    return true;
  }

  markNativeSummarizeUnsupported(modelId, reason = 'ERR_MODEL_UNAVAILABLE') {
    const key = String(modelId || '').trim();
    if (!key) return;
    this._summarizeUnsupported[key] = { at: Date.now(), reason: String(reason || 'ERR_MODEL_UNAVAILABLE') };
    this._persistSummarizeUnsupported();
  }

  markNativeSummarizeSupported(modelId) {
    const key = String(modelId || '').trim();
    if (!key || !this._summarizeUnsupported[key]) return;
    delete this._summarizeUnsupported[key];
    this._persistSummarizeUnsupported();
  }

  clearSummarizeUnsupported() {
    if (Object.keys(this._summarizeUnsupported).length === 0) return;
    this._summarizeUnsupported = {};
    this._persistSummarizeUnsupported();
  }
}

export function createModelCatalogStore(options = {}) {
  return new ModelCatalogStore(options);
}

export default {
  DEFAULT_CONTEXT_WINDOW_CHARS,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_INPUT_CHAR_LIMIT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_CATALOG_TTL_MS,
  LAZY_RETRY_COOLDOWN_MS,
  SUMMARIZE_UNSUPPORTED_TTL_MS,
  PROVIDER_DISPLAY_NAMES,
  normalizeUpstreamModel,
  normalizeAttachmentLimits,
  normalizeUpstreamModelsPayload,
  getAllowedReasoningEfforts,
  ModelCatalogStore,
  createModelCatalogStore
};
