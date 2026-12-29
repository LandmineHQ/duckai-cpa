/**
 * Mock DuckClient used by the OpenAI-layer / Admin-API integration tests.
 *
 * v2.72 dynamic model catalog: no runtime import of hardcoded DUCK_MODELS from src/.
 * Default catalog comes from the captured upstream fixture `tests/fixtures/upstream-models.json`;
 * pass `options.catalog = []` to simulate an empty catalog (503 model_catalog_unavailable)
 * or `options.modelsResponse` to inject arbitrary upstream models.
 *
 * Implements the ARCHITECTURE.md §4 contract:
 *   init(), getModelCatalog(), getModelCatalogState(), refreshModelCatalog(), chat(), imageGeneration(), health()
 */

import fs from 'node:fs';
import path from 'node:path';
import { createModelCatalogStore } from '../../src/duck/models.js';

const UPSTREAM_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'upstream-models.json'), 'utf8')
);

/** 1x1 transparent PNG — valid base64 that decodes to real PNG magic bytes. */
export const PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** 1x1 JPEG (from a real duck.ai image-partial capture style). */
export const JPEG_PARTIAL_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

export const DEFAULT_SOURCES = [
  {
    id: 0,
    url: 'https://www.accuweather.com/en/us/new-york-city/10007/weather-forecast/349727',
    title: 'New York City, NY Weather Forecast | AccuWeather',
    snippet: 'Mostly cloudy with a high of 12°C.',
    siteName: 'AccuWeather',
    domain: 'accuweather.com'
  },
  {
    id: 1,
    url: 'https://weather.com/weather/today/l/10001:4:US',
    title: 'New York City Weather Today - The Weather Channel',
    snippet: 'Partly cloudy, 12°C.',
    siteName: 'The Weather Channel',
    domain: 'weather.com'
  }
];

export function defaultChatBehavior(overrides = {}) {
  return {
    textDeltas: ['你好', '，', '世界', '！'],
    reasoningDeltas: [],
    reasoningEncrypted: false,
    sources: [],
    images: [],
    usage: null,
    finishReason: 'stop',
    delayMs: 0,
    perEventDelayMs: 0,
    error: null,
    ...overrides
  };
}

export class MockDuckClient {
  constructor(options = {}) {
    this.calls = {
      init: 0,
      chat: [],
      imageGeneration: [],
      health: 0,
      summarize: [],
      summarizeNative: [],
      refreshModelCatalog: 0
    };
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.chatStarts = [];
    this.imageStarts = [];
    this._active = 0;

    this.modelCatalog = createModelCatalogStore({ logger: null });
    if (options.catalog !== undefined) {
      // Explicit array (including [] for empty-catalog 503 tests).
      this.modelCatalog.setSnapshot({ models: options.catalog }, { source: 'injected', persist: false });
    } else if (options.modelsResponse !== undefined) {
      this.modelCatalog.setSnapshot(options.modelsResponse, { source: 'upstream', persist: false });
    } else if (options.emptyCatalog === true) {
      // Leave empty (no snapshot).
    } else {
      this.modelCatalog.setSnapshot(UPSTREAM_FIXTURE, { source: 'upstream', persist: false });
    }
    this.modelsResponse = options.modelsResponse ?? UPSTREAM_FIXTURE;
    this.modelsError = options.modelsError || null;
    this.modelsRefreshDelayMs = Number(options.modelsRefreshDelayMs) || 0;
    this.modelsEtag = options.modelsEtag || 'W/"mock-etag-1"';

    this.chatBehavior = defaultChatBehavior(options.chat);
    this.summarizeBehavior = {
      text: '- 摘要：用户目标与已确认事实（mock）',
      model: 'gpt-6-luna',
      coveredMessageCount: null,
      finishReason: 'stop',
      ...(options.summarize || {})
    };
    this._summarizeQueue = [];
    this._queue = [];
    this.summarizeNativeError = options.summarizeNativeError || null;
    this.imageBehavior = {
      images: [
        { b64: PNG_1X1_B64, format: 'png', width: 1024, height: 1024, modelDisplayName: 'GPT Image 2' }
      ],
      modelDisplayName: 'GPT Image 2',
      ...(options.image || {})
    };
    this.healthBehavior = {
      ok: true,
      upstreamStatus: '0',
      challengeOk: true,
      version: 'serp_20261030_223718_ET-61e4601227ece8af7a1ad4d69b79aafd35f91fae',
      ...(options.health || {})
    };
    this.initResult = options.init ?? { ok: true, version: this.healthBehavior.version };
  }

  resetObservations() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.chatStarts = [];
    this.imageStarts = [];
    this._active = 0;
  }

  _enter(startedAt) {
    this._active += 1;
    this.inFlight = this._active;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    return startedAt;
  }

  _exit() {
    this._active = Math.max(0, this._active - 1);
    this.inFlight = this._active;
  }

  async init() {
    this.calls.init += 1;
    return this.initResult;
  }

  getModelCatalog() {
    return this.modelCatalog.getModels();
  }

  getModelCatalogState() {
    return this.modelCatalog.getSnapshot();
  }

  async refreshModelCatalog(options = {}) {
    this.calls.refreshModelCatalog += 1;
    if (this.modelsRefreshDelayMs > 0) await sleep(this.modelsRefreshDelayMs);
    if (this.modelsError) {
      this.modelCatalog.recordFetchFailure(this.modelsError);
      return { ok: false, error: String(this.modelsError?.message || this.modelsError), snapshot: this.modelCatalog.getSnapshot() };
    }
    if (options.etag && options.etag === this.modelsEtag) {
      this.modelCatalog.touchNotModified({ etag: this.modelsEtag, fetchedAt: Date.now() });
      return { ok: true, notModified: true, snapshot: this.modelCatalog.getSnapshot() };
    }
    this.modelCatalog.setSnapshot(this.modelsResponse, {
      source: 'upstream',
      etag: this.modelsEtag,
      fetchedAt: Date.now(),
      persist: false
    });
    if (options.force) this.modelCatalog.clearSummarizeUnsupported();
    return { ok: true, notModified: false, snapshot: this.modelCatalog.getSnapshot() };
  }

  async health() {
    this.calls.health += 1;
    if (this.healthBehavior.error) throw this.healthBehavior.error;
    return this.healthBehavior;
  }

  enqueueChat(behavior) {
    this._queue.push(behavior);
    return this;
  }

  _takeChatBehavior() {
    const queued = this._queue.shift();
    return queued ? defaultChatBehavior(queued) : this.chatBehavior;
  }

  enqueueSummarize(behavior) {
    this._summarizeQueue.push(behavior);
    return this;
  }

  async summarizeNative(request = {}) {
    this.calls.summarizeNative.push({ request, at: Date.now() });
    if (this.summarizeNativeError) throw this.summarizeNativeError;
    const queued = this._summarizeQueue.shift();
    const behavior = queued ? { ...this.summarizeBehavior, ...queued } : this.summarizeBehavior;
    if (behavior.error) throw behavior.error;
    return {
      ok: true,
      text: behavior.text,
      version: 1,
      coveredPairCount: Math.floor((request.messages?.length || 0) / 2),
      fixedCostWindowUsage: null
    };
  }

  async summarizeMessages(request = {}) {
    this.calls.summarize.push({ request, at: Date.now() });
    const queued = this._summarizeQueue.shift();
    const behavior = queued ? { ...this.summarizeBehavior, ...queued } : this.summarizeBehavior;
    if (behavior.delayMs > 0) await sleep(behavior.delayMs);
    if (behavior.error) throw behavior.error;
    return {
      ok: true,
      text: behavior.text,
      summary: behavior.text,
      model: behavior.model || 'gpt-6-luna',
      coveredMessageCount: Number.isFinite(behavior.coveredMessageCount)
        ? behavior.coveredMessageCount
        : Array.isArray(request.messages)
          ? request.messages.length
          : 0,
      finishReason: behavior.finishReason || 'stop'
    };
  }

  async chat(params = {}, handlers = {}) {
    const startedAt = Date.now();
    this.chatStarts.push(startedAt);
    this._enter(startedAt);
    try {
      const isImageEndpoint = params.imageEndpoint === true;
      const queued = this._queue.length ? defaultChatBehavior(this._queue.shift()) : null;
      const behavior =
        queued || (isImageEndpoint ? { ...defaultChatBehavior(), ...this.imageBehavior } : this.chatBehavior);
      const record = {
        params,
        messages: Array.isArray(params.messages) ? params.messages.map((m) => ({ ...m })) : [],
        startedAt,
        acceptedAt: null
      };
      this.calls.chat.push(record);
      if (isImageEndpoint) this.calls.imageGeneration.push(record);

      const emit = async (fn) => {
        if (typeof fn !== 'function') return;
        fn();
        if (behavior.perEventDelayMs > 0) await sleep(behavior.perEventDelayMs);
      };

      if (behavior.delayMs > 0) await sleep(behavior.delayMs);

      if (behavior.error) throw behavior.error;

      record.acceptedAt = Date.now();
      handlers.onUpstreamAccepted?.({ status: 200, responseId: 'mock-resp', continuationDepth: 0 });
      if (behavior.streamDelayMs > 0) await sleep(behavior.streamDelayMs);

      for (const text of behavior.textDeltas || []) {
        await emit(() => handlers.onTextDelta?.(text));
      }
      if (behavior.errorAfterText) {
        handlers.onError?.(behavior.errorAfterText);
        throw behavior.errorAfterText;
      }
      for (const text of behavior.reasoningDeltas || []) {
        await emit(() => handlers.onReasoningDelta?.(text));
      }
      if (behavior.sources && behavior.sources.length) {
        await emit(() => handlers.onSearchResults?.(behavior.sources));
      }
      for (const image of behavior.images || []) {
        await emit(() => handlers.onImage?.(image));
      }
      for (const partial of behavior.partialImages || []) {
        await emit(() => handlers.onEvent?.({ type: 'image-partial', ...partial }));
      }
      for (const call of behavior.toolCalls || []) {
        await emit(() => handlers.onToolCall?.(call));
      }
      for (const result of behavior.toolResults || []) {
        await emit(() => handlers.onToolResult?.(result));
      }
      if (behavior.usage) await emit(() => handlers.onUsage?.(behavior.usage));

      if (behavior.result) return behavior.result;

      return {
        content: (behavior.textDeltas || []).join(''),
        reasoning: (behavior.reasoningDeltas || []).join(''),
        reasoningEncrypted: behavior.reasoningEncrypted === true,
        sources: behavior.sources || [],
        images: behavior.images || [],
        finishReason: behavior.finishReason || 'stop',
        rawEvents: [],
        model: params.model,
        reasoningEffort: params.reasoningEffort
      };
    } finally {
      this._exit();
    }
  }

  async imageGeneration(params = {}, handlers = {}) {
    const startedAt = Date.now();
    this.imageStarts.push(startedAt);
    this._enter(startedAt);
    try {
      const record = { params, startedAt, acceptedAt: null };
      this.calls.imageGeneration.push(record);
      if (this.imageBehavior.delayMs > 0) await sleep(this.imageBehavior.delayMs);
      if (this.imageBehavior.error) throw this.imageBehavior.error;
      record.acceptedAt = Date.now();
      handlers.onUpstreamAccepted?.({ status: 200, responseId: 'mock-img-resp', continuationDepth: 0 });
      if (this.imageBehavior.streamDelayMs > 0) await sleep(this.imageBehavior.streamDelayMs);
      return this.imageBehavior;
    } finally {
      this._exit();
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default MockDuckClient;
