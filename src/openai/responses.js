/**
 * POST /v1/responses — OpenAI Responses API compatible handler.
 *
 * Non-streaming: a `response` object with `output` items (reasoning summary,
 * assistant message with `output_text` parts + url_citation annotations, image
 * generation calls), `output_text`, `usage` and an extra top-level `annotations`.
 *
 * Streaming: the official event sequence with monotonically increasing
 * `sequence_number`:
 *   response.created → response.in_progress →
 *   [reasoning item/summary events] → response.output_item.added →
 *   response.content_part.added → response.output_text.delta →
 *   response.output_text.done → response.content_part.done →
 *   response.output_item.done → response.completed
 * plus `response.image_generation_call.*` events for generated images.
 */

import crypto from 'node:crypto';
import {
  composeSystemPrompt,
  buildDuckMessages,
  normalizeContent,
  mergeSources,
  mergeImages,
  normalizeImage,
  buildAnnotations,
  cleanCitationText,
  createCitationFilter,
  createFirstEventGate,
  resolveToolFlags,
  recordUsageOnLog,
  normalizeContentParts,
  normalizeImagePart,
  injectProtocolIntoFirstUser
} from './chat.js';
import {
  buildToolProtocol,
  formatToolCallsForHistory,
  formatToolResult,
  normalizeToolDefinitions,
  parseToolCalls,
  stripToolCallText
} from './tool-protocol.js';
import { resolveModel, resolveReasoningEffort, ensureCatalogLoaded, resolveEffectiveTier, resolvePdfMaxPages } from './models.js';
import { guardConversation } from './context-guard.js';
import { executeUpstreamChatTurn } from './gateway.js';
import { normalizeToolCalls, recordHistoryOnLog } from './chat.js';
import {
  buildCompressionRecord,
  buildManualCompactionPdf,
  findCompactionMarker,
  loadReusableCompactionPdf,
  resolveConversationSessionKey,
  COMPACTION_MARKER
} from './conversation-compact.js';
import { isImagePlaceholderText, mergeStoredImages, normalizeMessageImages, replaySessionImages } from './image-context.js';
import {
  clientViewOf,
  diffSession,
  firstUserHash,
  resolveEpochFlags,
  isEphemeralTitleRequest
} from './authoritative-session.js';
import {
  badRequest,
  notFound,
  OpenAIError,
  buildEstimatedUsage,
  genId,
  nowSec,
  toOpenAIError,
  errorPayload,
  isAbortError
} from './errors.js';
import { countMessagesTokens, countTextTokens } from './tokens.js';
import {
  spillMessagesToPdf,
  messageTextChars,
  pdfScopeKey,
  pdfFileFromState,
  attachPdfFile,
  hashConversationPrefix,
  stableAutoSessionKey,
  PDF_PURPOSE_TEXT,
  createToolsPdf,
  stripSpillInstruction,
  sanitizeFileMetadata
} from './context-spill.js';
import { assembleContextMessages, createContextRetryBuilder } from '../app/session/context-assembly.js';
import { canReuseUpstreamPrefix, planContextMemory } from '../app/session/context-planning.js';
import { resolveEffectiveToolset } from './tool-registry.js';
import {
  applySessionLogFields,
  loadAuthoritativeState,
  prepareAuthoritativeSessionDiff,
  replaySessionImagesFromState
} from '../app/session/authoritative-state.js';import {
  buildConversationStateWrite,
  nextEpoch,
  saveConversationState
} from '../app/session/conversation-save.js';
import {
  prepareManualCompaction,
  resolveManualCompactionEpoch
} from '../app/session/manual-compaction.js';

const IGNORED_INPUT_ITEM_TYPES = new Set([
  'item_reference',
  'computer_call',
  'computer_call_output',
  'local_shell_call',
  'local_shell_call_output',
  'file_search_call',
  'code_interpreter_call',
  'mcp_call',
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
  'reasoning'
]);

/* ------------------------------------------------------------------ */
/* Input normalization                                                 */
/* ------------------------------------------------------------------ */

function pushContentItem(item, systemParts, conversation, state = { pendingImages: [] }) {
  if (typeof item === 'string') {
    conversation.push({ role: 'user', content: item, ...(state.pendingImages.length ? { images: state.pendingImages.splice(0) } : {}) });
    return 'user';
  }
  if (!item || typeof item !== 'object') {
    throw badRequest('Each entry of "input" must be a string or an object', 'input');
  }

  const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';

  // Content parts passed directly (some SDK helpers do this).
  if (type === 'input_text' || type === 'text' || type === 'output_text') {
    const normalized = normalizeContentParts(item);
    conversation.push({ role: 'user', content: normalized.text });
    return 'user';
  }
  if (type === 'input_image' || type === 'image_url' || type === 'image') {
    // v2.44：图像输入 → 真实 image part（data URL），交给上游多模态。
    // v2.65：同时接受 Anthropic/LiteLLM 的 base64 形状（source.base64 / data+mime_type）。
    const image = normalizeImagePart(item);
    if (image) state.pendingImages.push(image);
    return null;
  }
  if (type === 'input_file') {
    // v2.65：mimeType 为 image/* 的附件按图片处理（复用同一归一化）；
    // 非图片附件仍不进入上游 messages（PDF/文本附件走各自流程）。
    const image = normalizeImagePart(item);
    if (image) state.pendingImages.push(image);
    return null;
  }
  // v2.44：上一轮 image_generation_call → 保留真实图片，挂到下一轮 user 消息上。
  if (type === 'image_generation_call') {
    const format = typeof item.output_format === 'string' && item.output_format ? item.output_format : 'png';
    const b64 = typeof item.result === 'string' ? item.result : '';
    if (b64) {
      const mime = format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : `image/${format.replace(/^image\//, '')}`;
      state.pendingImages.push({ mimeType: mime, dataUrl: `data:${mime};base64,${b64}` });
    }
    return 'image';
  }
  // v2.44：客户端工具历史回放
  if (type === 'function_call') {
    const name = typeof item.name === 'string' ? item.name : 'tool';
    const args = typeof item.arguments === 'string' ? item.arguments : '{}';
    conversation.push({ role: 'assistant', content: formatToolCallsForHistory([{ name, arguments: args }]) });
    return 'assistant';
  }
  if (type === 'function_call_output') {
    conversation.push({ role: 'user', content: formatToolResult({ result: item.output }) });
    return 'user';
  }
  if (IGNORED_INPUT_ITEM_TYPES.has(type)) return null;

  if (type === 'message' || (!type && (item.role || item.content !== undefined))) {
    const role = typeof item.role === 'string' ? item.role.toLowerCase() : 'user';
    const normalized = normalizeContentParts(item.content);
    const content = normalized.text;
    const images = normalizeMessageImages([
      ...normalized.images,
      ...(Array.isArray(item.images) ? item.images : [])
    ]);
    if (role === 'system' || role === 'developer') {
      if (content.trim()) systemParts.push(content);
      return 'system';
    }
    if (role === 'user') {
      conversation.push({ role: 'user', content, ...(images.length || state.pendingImages.length ? { images: [...state.pendingImages.splice(0), ...images] } : {}) });
      return 'user';
    }
    if (role === 'assistant') {
      conversation.push({ role: 'assistant', content, ...(images.length ? { images } : {}) });
      return 'assistant';
    }
    throw badRequest(`Unsupported input message role "${role}"`, 'input');
  }

  throw badRequest(`Unsupported input item type "${type || '(missing)'}"`, 'input');
}

/**
 * @returns {{systemParts: string[], conversation: Array<{role:string,content:string}>, promptChars: number}}
 */
export function normalizeResponsesInput(input, { allowEmptyUser = false } = {}) {
  const systemParts = [];
  const conversation = [];
  const state = { pendingImages: [] };

  if (typeof input === 'string') {
    if (input.trim()) conversation.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) pushContentItem(item, systemParts, conversation, state);
    if (state.pendingImages.length) {
      conversation.push({ role: 'user', content: '（上一轮生成的图片）', images: state.pendingImages.splice(0) });
    }
  } else {
    throw badRequest('"input" must be a string or an array of message items', 'input');
  }

  const hasUserText =
    conversation.some((message) => message.role === 'user' && message.content.trim()) ||
    conversation.some((message) => message.role === 'user' && Array.isArray(message.images) && message.images.length);
  if (!hasUserText && !allowEmptyUser) {
    throw badRequest('"input" must contain at least one non-empty user message', 'input');
  }

  const promptChars =
    systemParts.reduce((sum, part) => sum + part.length, 0) +
    conversation.reduce((sum, message) => sum + message.content.length, 0);

  return { systemParts, conversation, promptChars };
}

/* ------------------------------------------------------------------ */
/* Output item builders                                                */
/* ------------------------------------------------------------------ */

function buildReasoningItem(id, text, status = 'completed') {
  return {
    id,
    type: 'reasoning',
    status,
    summary: status === 'completed' ? [{ type: 'summary_text', text: text || '' }] : []
  };
}

function buildMessageItem(id, text, annotations, status = 'completed') {
  const part = { type: 'output_text', text: text || '', annotations: annotations || [], logprobs: [] };
  return {
    id,
    type: 'message',
    status,
    role: 'assistant',
    content: status === 'completed' ? [part] : []
  };
}

function buildFunctionCallItem(id, call, status = 'completed') {
  return {
    id,
    type: 'function_call',
    status,
    call_id: call.id,
    name: call.function && call.function.name ? call.function.name : call.name || 'tool',
    arguments: status === 'completed' ? (call.function ? call.function.arguments : call.arguments) || '{}' : ''
  };
}

function buildImageItem(id, image, status = 'completed') {
  return {
    id,
    type: 'image_generation_call',
    status,
    result: status === 'completed' ? image.b64 : null,
    output_format: image.format || 'png',
    ...(Number.isFinite(image.width) ? { width: image.width } : {}),
    ...(Number.isFinite(image.height) ? { height: image.height } : {}),
    ...(image.model ? { model: image.model } : {}),
    // v2.65：生成图回放元数据（duck.ai 需要 generated-image part 的 id/moderationToken）
    ...(image.kind ? { kind: image.kind } : {}),
    ...(image.upstreamImageId || image.id ? { upstream_image_id: image.upstreamImageId || image.id } : {}),
    ...(image.moderationToken ? { moderation_token: image.moderationToken } : {})
  };
}

/**
 * v2.46：把上一轮 response 的 output items 还原成 conversation（供 previous_response_id 链式回放）。
 * 与客户端自行回放时的归一化规则保持一致。
 */
export function outputItemsToConversation(outputItems) {
  const conversation = [];
  const pendingImages = [];
  const flushImages = (role = 'assistant') => {
    if (!pendingImages.length) return;
    conversation.push({ role, content: '', images: pendingImages.splice(0) });
  };
  for (const item of Array.isArray(outputItems) ? outputItems : []) {
    if (!item || typeof item !== 'object') continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === 'message') {
      const text = Array.isArray(item.content)
        ? item.content
            .filter((part) => part && part.type === 'output_text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('')
        : '';
      conversation.push({ role: 'assistant', content: text });
      continue;
    }
    if (type === 'function_call') {
      conversation.push({
        role: 'assistant',
        content: formatToolCallsForHistory([
          { name: typeof item.name === 'string' ? item.name : 'tool', arguments: item.arguments || '{}' }
        ])
      });
      continue;
    }
    if (type === 'function_call_output') {
      conversation.push({ role: 'user', content: formatToolResult({ result: item.output }) });
      continue;
    }
    if (type === 'image_generation_call') {
      const format = typeof item.output_format === 'string' && item.output_format ? item.output_format : 'png';
      const b64 = typeof item.result === 'string' ? item.result : '';
      if (b64) {
        const mime = format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : `image/${format.replace(/^image\//, '')}`;
        pendingImages.push({
          mimeType: mime,
          dataUrl: `data:${mime};base64,${b64}`,
          b64,
          format,
          // v2.65：保留生成图回放元数据，避免下一轮被当作「用户新上传图片」重编码/重审核
          kind: 'generated',
          ...(item.upstream_image_id ? { id: String(item.upstream_image_id) } : {}),
          ...(item.moderation_token ? { moderationToken: String(item.moderation_token) } : {}),
          ...(Number.isFinite(item.width) ? { width: item.width } : {}),
          ...(Number.isFinite(item.height) ? { height: item.height } : {}),
          ...(item.model ? { model: item.model } : {})
        });
      }
      continue;
    }
    // reasoning / 其它 item 不参与对话上下文
  }
  flushImages('assistant');
  return conversation;
}

function makeResponseObject({
  id,
  createdAt,
  model,
  status,
  output,
  outputText,
  usage,
  annotations,
  body,
  reasoningEffort,
  reasoningText,
  error = null
}) {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    background: false,
    error,
    incomplete_details: null,
    instructions: typeof body?.instructions === 'string' ? body.instructions : null,
    max_output_tokens: Number.isFinite(Number(body?.max_output_tokens)) ? Number(body.max_output_tokens) : null,
    metadata: body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : {},
    model,
    output,
    output_text: outputText || '',
    parallel_tool_calls: false,
    previous_response_id: body?.previous_response_id ?? null,
    reasoning: {
      effort: reasoningEffort,
      summary: reasoningText ? [{ type: 'summary_text', text: reasoningText }] : []
    },
    store: body?.store !== false,
    temperature: Number.isFinite(Number(body?.temperature)) ? Number(body.temperature) : null,
    text: { format: { type: 'text' } },
    tool_choice: body?.tool_choice ?? 'auto',
    tools: Array.isArray(body?.tools) ? body.tools : [],
    top_p: Number.isFinite(Number(body?.top_p)) ? Number(body.top_p) : null,
    truncation: 'disabled',
    usage,
    user: typeof body?.user === 'string' ? body.user : null,
    annotations: annotations || []
  };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx request context built by src/http/server.js
 */
export async function handleResponses(req, res, ctx) {
  ctx.log.endpoint = 'POST /v1/responses';
  const body = ctx.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }

  await ensureCatalogLoaded(ctx);
  const resolved = resolveModel(ctx.config, body.model, { ctx });
  ctx.log.model = resolved.id;
  const ephemeralRequest = isEphemeralTitleRequest(body);
  if (ephemeralRequest) ctx.log.ephemeralRequest = true;

  if (body.instructions != null && typeof body.instructions !== 'string') {
    throw badRequest('"instructions" must be a string', 'instructions');
  }

  const previousResponseId =
    typeof body.previous_response_id === 'string' && body.previous_response_id.trim()
      ? body.previous_response_id.trim()
      : null;
  const storeResponse = body.store !== false;
  const responseStore = ctx.responsesStore || null;
  let previousRecord = null;
  if (previousResponseId) {
    if (!responseStore || responseStore.enabled === false) {
      throw badRequest(
        'previous_response_id is not supported when response storage is disabled',
        'previous_response_id',
        'previous_response_not_found'
      );
    }
    previousRecord = await responseStore.get(previousResponseId);
    if (!previousRecord) {
      throw badRequest(
        'previous_response_id was not found or has expired',
        'previous_response_id',
        'previous_response_not_found'
      );
    }
  }

  const input = normalizeResponsesInput(body.input, { allowEmptyUser: Boolean(previousResponseId) });
  ctx.log.promptChars = input.promptChars;

  const outputConversation = previousRecord ? outputItemsToConversation(previousRecord.output) : [];  let chainedConversation = previousRecord
    ? [...previousRecord.conversation, ...outputConversation, ...input.conversation]
    : input.conversation;
  // v2.51：Codex 手动压缩 marker（可能在 input 或 previous_response_id 链里）。
  const manualMarker = findCompactionMarker(chainedConversation);
  const conversationSessionKey = resolveConversationSessionKey({
    ctx,
    body,
    model: resolved.id,
    conversation: chainedConversation,
    marker: manualMarker
  });
  const conversationState = await loadAuthoritativeState({ responseStore, conversationSessionKey });
  let replayedInputConversation = input.conversation;
  // v2.58：客户端只回放图片占位文本时，用 session 保存的真实图片补回上下文。
  if (conversationState?.images?.length) {
    chainedConversation = replaySessionImagesFromState(chainedConversation, conversationState);
    replayedInputConversation = replaySessionImagesFromState(input.conversation, conversationState);
  }
  let manualCompaction = null;
  if (manualMarker) {
    const prepared = await prepareManualCompaction({
      kind: 'responses',
      conversationSessionKey,
      conversationState,
      marker: manualMarker,
      responseStore
    });
    manualCompaction = prepared.manualCompaction;
    chainedConversation = manualMarker.hot;
    Object.assign(ctx.log, prepared.logPatch);
  }
  // v2.59：authoritative session —— 旧 input 只用于 diff，canonical 由网关维护。
  let authoritativeDiff = null;
  const preparedDiff = prepareAuthoritativeSessionDiff({
    ctx,
    body,
    state: conversationState,
    incoming: replayedInputConversation,
    kind: 'responses',
    manualCompaction,
    ephemeralRequest
  });
  if (preparedDiff) {
    authoritativeDiff = preparedDiff.diff;
    if (authoritativeDiff.mode === 'fork') {
      previousRecord = null;
      chainedConversation = authoritativeDiff.canonical;
      input.conversation = authoritativeDiff.canonical;
    } else {
      const oldCanonical = Array.isArray(conversationState.canonical) ? conversationState.canonical : [];
      const newMessages = authoritativeDiff.newMessages;
      outputConversation.length = 0;
      previousRecord = {
        conversation: oldCanonical,
        upstream: Array.isArray(conversationState.upstream) ? conversationState.upstream : [],
        toolsHash: conversationState.toolsHash || null,
        systemPrompt: conversationState.systemPrompt || null,
        output: []
      };
      input.conversation = newMessages;
      chainedConversation = [...oldCanonical, ...newMessages];
    }
    const stateRepaired = applySessionLogFields(ctx.log, authoritativeDiff);
    if (stateRepaired) {
      previousRecord = null;
      chainedConversation = authoritativeDiff.canonical;
    }
  } else if (manualCompaction) {
    const { sessionEpoch, sessionMode } = resolveManualCompactionEpoch({ conversationState, manualCompaction });
    ctx.log.sessionEpoch = sessionEpoch;
    ctx.log.sessionMode = sessionMode;
  }  ctx.historySessionKey =
    ctx.sessionKey || (previousRecord && previousRecord.sessionKey) || ctx.conversationKey || conversationSessionKey;
  const rawReasoningRequested = body.reasoning?.effort ?? body.reasoning_effort;
  resolveReasoningEffort(resolved.model, rawReasoningRequested, { param: 'reasoning.effort' });
  const flags = resolveToolFlags(ctx.config, resolved.model, body);
  // v2.44：客户端工具（Responses 形状自动归一化）。
  // v2.66：统一工具集解析 —— `tools` 省略时继承上一轮（含 previous_response_id 链/会话状态），
  // `tools: []` 显式清空；旧定义无法恢复时 409，不静默当成无工具。
  const previousToolsHash = previousRecord?.toolsHash || conversationState?.toolsHash || null;
  const toolset = await resolveEffectiveToolset({
    rawTools: body.tools,
    toolsProvided: body.tools !== undefined,
    enabled: ctx.config?.tools?.clientFunctionCalling?.enabled !== false,
    previousToolsHash,
    lookupToolset: responseStore?.enabled ? (hash) => responseStore.getToolset(hash) : null,
    param: 'tools'
  });
  const clientTools = toolset.tools;
  if (clientTools.length) ctx.log.clientTools = clientTools.map((tool) => tool.name);
  ctx.log.toolsetSource = toolset.source;
  const useClientToolsPdf = clientTools.length > 0 && ctx.config?.context?.pdfSpill?.enabled !== false;
  const toolsHash = toolset.toolsHash;

  let systemPrompt;
  if (previousRecord && typeof body.instructions !== 'string') {
    const parts = [previousRecord.systemPrompt || '', ...input.systemParts].filter((part) => part && String(part).trim());
    systemPrompt = parts.join('\n\n');
  } else {
    systemPrompt = composeSystemPrompt(ctx.config, resolved, [
      typeof body.instructions === 'string' ? body.instructions : '',
      ...input.systemParts
    ]);
  }

  let pdfSpillConfig = ctx.config?.context?.pdfSpill || {};
  const reusablePrefixCheck = canReuseUpstreamPrefix({
    previousRecord: manualCompaction ? null : previousRecord,
    toolsHash,
    systemPrompt,
    manualCompaction,
    clientTools
  });
  const reusablePrefix = reusablePrefixCheck.reuse;
  if (!reusablePrefix) ctx.log.prefixReuseReason = reusablePrefixCheck.reason;
  const pdfScope = pdfScopeKey({
    kind: 'responses',
    sessionKey: conversationSessionKey || ctx.sessionKey || ctx.conversationKey || null,
    previousResponseId,
    model: resolved.id,
    conversation: chainedConversation
  });
  let compressionPdf = null;
  if (
    !reusablePrefix &&
    !manualCompaction?.contextPdfState &&
    conversationState?.compression &&
    conversationState.contextPdfScope &&
    responseStore?.enabled
  ) {
    compressionPdf = await responseStore.getContextPdf(conversationState.contextPdfScope);
  }
  let scopedPdf = null;
  if (!reusablePrefix && pdfSpillConfig.enabled !== false && responseStore?.enabled) {
    scopedPdf = await responseStore.getContextPdf(pdfScope);
  }
  const memoryPlan = planContextMemory({
    conversation: chainedConversation,
    systemPrompt,
    promptChars: chainedConversation.reduce((sum, message) => sum + String(message.content || '').length, 0),
    pdfSpillConfig,
    storedPdf: scopedPdf,
    compressionPdf,
    manualCompaction,
    allowPrefixReuse: reusablePrefix,
    kind: 'responses'
  });
  const pdfState = memoryPlan.storedPdf;
  const pdfReuse = memoryPlan.pdfReuse;
  const pdfHot = memoryPlan.pdfHot;
  const pdfSpillPlanned = memoryPlan.pdfSpillPlanned;
  if (memoryPlan.reason) ctx.log.memoryPlan = memoryPlan.reason;
  let canonicalConversation;
  let duckMessages;
  if (reusablePrefix) {
    // v2.47：精确复用上一轮发给上游的前缀（含协议/图片），只追加新输出与新 user，
    // 保证 duck.ai 收到的历史前缀逐字节一致。
    canonicalConversation = chainedConversation;
    duckMessages = [...previousRecord.upstream, ...outputConversation, ...input.conversation];
    ctx.log.conversationChain = 'prefix-reuse';
  } else {
    const guarded = pdfReuse
      ? { messages: pdfHot, trimmed: false }
      : pdfSpillPlanned
        ? { messages: chainedConversation, trimmed: false }
        : guardConversation(chainedConversation, systemPrompt, ctx.config?.context || {});
    if (guarded.trimmed) ctx.log.contextTrimmed = true;
    canonicalConversation = guarded.messages;
    let upstreamMessages = guarded.messages;
    duckMessages = buildDuckMessages({
      systemPrompt,
      conversation: upstreamMessages,
      promptMode: ctx.config?.prompts?.mode
    });
    ctx.log.conversationChain = previousRecord ? 'rebuild' : 'new';
  }
  if (typeof ctx.selectIdentity === 'function') {
    const paidModel =
      ctx.config?.duck?.allowPaidModels === true && (resolved.paid === true || resolved.model?.paid === true);
    await ctx.selectIdentity({ paidModel });
  }
  const effectiveTier = resolveEffectiveTier(ctx);
  const reasoning = resolveReasoningEffort(resolved.model, rawReasoningRequested, {
    param: 'reasoning.effort',
    tier: effectiveTier
  });
  const resolvedPdfMaxPages = resolvePdfMaxPages(ctx.config, ctx, effectiveTier);
  pdfSpillConfig = { ...(ctx.config?.context?.pdfSpill || {}), maxPages: resolvedPdfMaxPages };

  const assembled = await assembleContextMessages({
    kind: 'responses',
    duckMessages,
    conversation: chainedConversation,
    historyMessages: canonicalConversation,
    clientTools,
    toolsHash,
    pdfSpillConfig,
    inputCharLimit: Number(pdfSpillConfig.inputCharLimit) || 20000,
    scopeKey: pdfScope,
    responseStore,
    storedPdf: pdfState,
    reuseStoredPdf: pdfReuse,
    useClientToolsPdf,
    storedToolsPdf: toolset.storedPdf,
    preserveExistingDelivery: reusablePrefix,
    conversationChain: ctx.log.conversationChain,
    compression: manualCompaction?.compression || null,
    logger: ctx.logger
  });
  duckMessages = assembled.duckMessages;
  const displayHistoryMessages = assembled.displayMessages;
  ctx.historyMessages = displayHistoryMessages;
  ctx.historyInjection = assembled.injection;
  Object.assign(ctx.log, assembled.logPatch);

  const stream = body.stream === true;
  ctx.log.stream = stream;
  if (conversationSessionKey) {
    try {
      ctx.res.setHeader('X-Session-Id', conversationSessionKey);
    } catch {
      // headers may already be sent
    }
  }
  if (ctx.log.sessionEpoch != null) {
    try {
      ctx.res.setHeader('X-Session-Epoch', String(ctx.log.sessionEpoch));
    } catch {
      // headers may already be sent
    }
  } else if (conversationSessionKey) {
    try {
      ctx.res.setHeader('X-Session-Epoch', '0');
    } catch {
      // headers may already be sent
    }
  }

  try {
    ctx.res.setHeader('X-Duckai-Model', resolved.id);
    ctx.res.setHeader('X-Duckai-Reasoning-Effort', reasoning.effort);
    if (reasoning.adjusted) {
      ctx.res.setHeader('X-Duckai-Reasoning-Adjusted', 'true');
      if (reasoning.note) ctx.res.setHeader('X-Duckai-Reasoning-Note', encodeURIComponent(reasoning.note));
    }
  } catch {
    // ignore header failures
  }

  const params = {
    body,
    resolved,
    reasoning,
    flags,
    duckMessages,
    systemPrompt,
    conversation: canonicalConversation,
    upstreamMessages: duckMessages,
    historyMessages: displayHistoryMessages,
    clientTools,
    toolsHash,
    contextTrimmed: Boolean(ctx.log.contextTrimmed),
    promptChars: input.promptChars,
    responseId: body.__responseId || null,
    previousResponseId,
    storeResponse,
    responseStore
  };
  // v2.66：context-limit 重试重用同一装配流水线，第二次请求仍必须恰好交付一种工具协议。
  params.rebuildRetry = createContextRetryBuilder({
    ctx,
    params,
    baseInput: {
      kind: 'responses',
      clientTools,
      toolsHash,
      pdfSpillConfig,
      inputCharLimit: Number(pdfSpillConfig.inputCharLimit) || 20000,
      scopeKey: pdfScope,
      responseStore,
      useClientToolsPdf,
      storedToolsPdf: toolset.storedPdf,
      conversationChain: 'context-retry',
      compression: manualCompaction?.compression || null,
      logger: ctx.logger
    },
    buildMessages: buildDuckMessages,
    systemPrompt,
    promptMode: ctx.config?.prompts?.mode,
    conversation: canonicalConversation
  });

  const payload = stream ? await streamResponse(ctx, params) : await completeResponse(ctx, params);
  if (payload && storeResponse && responseStore && responseStore.enabled !== false && !ephemeralRequest) {
    await responseStore.save({
      id: payload.id,
      previousId: previousResponseId,
      sessionKey: ctx.historySessionKey || ctx.sessionKey || null,
      model: params.resolved.id,
      systemPrompt,
      conversation: canonicalConversation,
      upstream: params.upstreamMessages || duckMessages,
      toolsHash,
      output: payload.output
    });
  }
  // v2.58：稳定 session 始终保存 canonical（含图片）；storeResponse 只控制 responses 表（previous_response_id）。
  if (payload && responseStore?.enabled && !ephemeralRequest) {
    const stateKey = conversationSessionKey || ctx.historySessionKey || ctx.sessionKey || null;
    if (stateKey) {
      try {
        const outputImages = (Array.isArray(payload.output) ? payload.output : [])
          .filter((item) => item && item.type === 'image_generation_call' && typeof item.result === 'string' && item.result)
          .map((item) => ({
            b64: item.result,
            format: item.output_format || 'png',
            ...(item.model ? { model: item.model } : {}),
            // v2.65：生成图回放元数据（duck.ai generated-image part 需要 id/moderationToken）
            kind: 'generated',
            ...(item.upstream_image_id ? { id: String(item.upstream_image_id) } : {}),
            ...(item.moderation_token ? { moderationToken: String(item.moderation_token) } : {}),
            ...(Number.isFinite(item.width) ? { width: item.width } : {}),
            ...(Number.isFinite(item.height) ? { height: item.height } : {})
          }));
        // v2.58：图片-only 的占位 fallback 只用于响应 message，不写入 canonical/upstream 文本。
        const assistantCanonical = outputItemsToConversation(payload.output).map((message) =>
          message &&
          message.role === 'assistant' &&
          isImagePlaceholderText(message.content) &&
          (outputImages.length > 0 || (Array.isArray(message.images) && message.images.length))
            ? { ...message, content: '' }
            : message
        );
        const canonicalFinal = [...canonicalConversation, ...assistantCanonical];
        const statePayload = buildConversationStateWrite({
          sessionKey: stateKey,
          model: resolved.id,
          mode: 'responses',
          systemPrompt,
          canonical: canonicalFinal,
          upstream: [...(params.upstreamMessages || duckMessages), ...assistantCanonical],
          toolsHash,
          compression: manualCompaction?.compression || conversationState?.compression || null,
          contextPdfScope: manualCompaction?.scopeKey || conversationState?.contextPdfScope || null,
          compactedAt: manualCompaction ? Date.now() : conversationState?.compactedAt || null,
          images: mergeStoredImages(conversationState?.images, outputImages),
          epoch: nextEpoch({
            state: conversationState,
            sessionEpoch: ctx.log.sessionEpoch,
            toolsHash,
            systemPrompt,
            contextPdfSaved: ctx.log.contextPdfSaved
          })
        });
        await saveConversationState({ store: responseStore, payload: statePayload });
      } catch (error) {
        ctx.logger?.warn?.('failed to save responses canonical conversation state', { error: error.message });
      }
    }
  }
}

async function collectResponse(ctx, params, { enableNonStreamKeepalive = false, onUpstreamAccepted = null } = {}) {
  const collected = {
    content: '',
    reasoning: '',
    sources: [],
    images: [],
    usage: null,
    finishReason: null,
    error: null
  };
  const handlers = {
    onTextDelta(text) {
      if (typeof text === 'string') collected.content += text;
    },
    onReasoningDelta(text) {
      if (typeof text === 'string') collected.reasoning += text;
    },
    onSearchResults(results) {
      collected.sources = mergeSources(collected.sources, results);
    },
    onImage(image) {
      const normalized = normalizeImage(image);
      if (normalized) collected.images.push(normalized);
    },
    onUsage(usage) {
      collected.usage = usage;
    },
    onToolCall() {},
    onToolResult() {},
    onError(error) {
      collected.error = error;
    }
  };

  const model = params.resolved.id;
  const { result, duckMessages: finalDuckMessages } = await executeUpstreamChatTurn(ctx, {
    model,
    duckMessages: params.duckMessages,
    conversation: params.conversation,
    systemPrompt: params.systemPrompt,
    reasoningEffort: params.reasoning.effort,
    webSearch: params.flags.webSearch,
    imageGeneration: params.flags.imageGeneration,
    approxLocation: ctx.config?.tools?.location === true,
    handlers,
    enableNonStreamKeepalive,
    onUpstreamAccepted,
    buildRetryDuckMessages: params.rebuildRetry
      ? (guardedMessages) => params.rebuildRetry(guardedMessages)
      : (guardedMessages) => {
          const built = buildDuckMessages({
            systemPrompt: params.systemPrompt,
            conversation: guardedMessages,
            promptMode: ctx.config?.prompts?.mode
          });
          params.duckMessages = built;
          return built;
        }
  });
  if (finalDuckMessages) params.duckMessages = finalDuckMessages;

  if (collected.error && !collected.content && !result) throw collected.error;

  const rawContent =
    typeof result?.content === 'string' && result.content ? result.content : collected.content;
  const clientTools = Array.isArray(params.clientTools) ? params.clientTools : [];
  const toolCalls = clientTools.length ? parseToolCalls(rawContent, clientTools) : [];
  let content = stripToolCallText(cleanCitationText(rawContent), toolCalls.length > 0);
  if (toolCalls.length && /^```|^\{|^<tool_call>/i.test(String(rawContent || '').trim())) content = '';
  const reasoningText = cleanCitationText(
    typeof result?.reasoning === 'string' && result.reasoning ? result.reasoning : collected.reasoning
  );
  const sources = mergeSources(collected.sources, result?.sources);
  const images = mergeImages(collected.images, result?.images);
  return {
    content,
    reasoningText,
    sources,
    images,
    usage: collected.usage,
    finishReason: toolCalls.length ? 'tool_calls' : result?.finishReason,
    toolCalls
  };
}

async function completeResponse(ctx, params) {
  const { content, reasoningText, sources, images, usage: upstreamUsage, toolCalls } = await collectResponse(
    ctx,
    params,
    { enableNonStreamKeepalive: true }
  );
  const annotations = buildAnnotations(sources);
  const output = [];
  // v2.40：只有图片时补一条文字说明（Codex 等只渲染 message 的客户端不会显示空消息）
  const fallbackText =
    !content && images.length
      ? `已生成 ${images.length} 张图片（base64 位于 image_generation_call.result 字段）。`
      : '';
  const outputText = content || fallbackText;

  if (reasoningText) output.push(buildReasoningItem(genId('rs_'), reasoningText));
  if (content || annotations.length || images.length === 0 || fallbackText) {
    if (content || annotations.length || !toolCalls.length) {
      output.push(buildMessageItem(genId('msg_'), outputText, annotations));
    }
  }
  for (const call of toolCalls) output.push(buildFunctionCallItem(genId('fc_'), call));
  for (const image of images) output.push(buildImageItem(genId('ig_'), image));

  const usage = buildEstimatedUsage({
    promptChars: params.promptChars,
    completionChars: content.length,
    reasoningChars: reasoningText.length,
    promptTokens: countMessagesTokens(params.duckMessages || []),
    completionTokens: countTextTokens(content) + countTextTokens(reasoningText),
    upstreamUsage
  });
  recordUsageOnLog(ctx, usage);
  // Responses API uses input_tokens / output_tokens.
  const responsesUsage = {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    estimated: true,
    estimation: usage.estimation
  };

  const payload = makeResponseObject({
    id: genId('resp_'),
    createdAt: nowSec(),
    model: params.resolved.id,
    status: 'completed',
    output,
    outputText,
    usage: responsesUsage,
    annotations,
    body: params.body,
    reasoningEffort: params.reasoning.effort,
    reasoningText
  });
  if (ctx.log.contextTrimmed) payload.context_trimmed = true;
  // v2.33：/v1/responses 也写入会话历史（此前只有 chat/completions 记录）
  recordHistoryOnLog(ctx, {
    messages: params.historyMessages || params.conversation,
    assistantText: content || '',
    reasoning: reasoningText,
    images,
    sources,
    toolCalls: toolCalls.map((call) => ({
      name: call.function?.name || call.name,
      args: call.function?.arguments,
      result: '等待客户端执行'
    })),
    model: params.resolved.id
  });
  ctx.json(200, payload);
  return payload;
}

/**
 * v2.44：带客户端工具的 Responses 流式响应。
 * 工具调用需要完整 JSON，所以先收集再按官方事件序列回放（文本/工具/图片）。
 */
async function streamResponseWithTools(ctx, params) {
  const responseId = genId('resp_');
  const createdAt = nowSec();
  let writer = null;
  let sequence = 0;
  const emit = (type, data = {}) => {
    const event = { type, sequence_number: sequence, ...data };
    sequence += 1;
    if (writer && !writer.closed) writer.event(type, event);
  };
  let collected;
  const preKA = ctx.beginPreHeaderSSEKeepalive?.({}, { streamMode: 'responses' });
  try {
    collected = await collectResponse(ctx, params, {
      onUpstreamAccepted: () => {
        preKA?.stop?.();
        if (!writer) writer = ctx.openSSE({}, { streamMode: 'responses' });
      }
    });
  } catch (error) {
    const committed = preKA?.stop?.() || Boolean(writer) || Boolean(ctx.streamWriter && !ctx.streamWriter.closed);
    if (!committed) throw error;
    if (!writer) writer = ctx.openSSE({}, { streamMode: 'responses' });
    const normalized = toOpenAIError(error);
    ctx.log.error = normalized.message;
    ctx.log.status = normalized.status;
    if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
    try {
      const failed = makeResponseObject({
        id: responseId,
        createdAt,
        model: params.resolved.id,
        status: 'failed',
        output: [],
        outputText: '',
        usage: null,
        annotations: [],
        body: params.body,
        reasoningEffort: params.reasoning.effort,
        reasoningText: '',
        error: { code: normalized.code || normalized.type, message: normalized.message }
      });
      emit('response.failed', { response: failed });
      emit('error', {
        code: normalized.code || normalized.type,
        message: normalized.message,
        param: normalized.param ?? null
      });
    } catch {
      // client disconnected
    }
    writer.end();
    return;
  }
  preKA?.stop?.();
  if (!writer) writer = ctx.openSSE({}, { streamMode: 'responses' });

  const { content, reasoningText, sources, images, toolCalls, usage: upstreamUsage } = collected;
  const annotations = buildAnnotations(sources);
  const output = [];
  if (reasoningText) output.push(buildReasoningItem(genId('rs_'), reasoningText));
  const fallbackText =
    !content && images.length
      ? `已生成 ${images.length} 张图片（base64 位于 image_generation_call.result 字段）。`
      : '';
  const outputText = content || fallbackText;
  if (content || annotations.length || (!toolCalls.length && !images.length) || fallbackText) {
    output.push(buildMessageItem(genId('msg_'), outputText, annotations));
  }
  for (const call of toolCalls) output.push(buildFunctionCallItem(genId('fc_'), call));
  for (const image of images) output.push(buildImageItem(genId('ig_'), image));

  const usage = buildEstimatedUsage({
    promptChars: params.promptChars,
    completionChars: content.length,
    reasoningChars: reasoningText.length,
    promptTokens: countMessagesTokens(params.duckMessages || []),
    completionTokens: countTextTokens(content) + countTextTokens(reasoningText),
    upstreamUsage
  });
  recordUsageOnLog(ctx, usage);
  const responsesUsage = {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    estimated: true,
    estimation: usage.estimation
  };
  const payload = makeResponseObject({
    id: responseId,
    createdAt,
    model: params.resolved.id,
    status: 'completed',
    output,
    outputText,
    usage: responsesUsage,
    annotations,
    body: params.body,
    reasoningEffort: params.reasoning.effort,
    reasoningText
  });

  const inProgress = { ...payload, status: 'in_progress' };
  emit('response.created', { response: inProgress });
  emit('response.in_progress', { response: inProgress });

  let outputIndex = 0;
  if (reasoningText) {
    const item = output[outputIndex];
    emit('response.output_item.added', { response_id: responseId, output_index: outputIndex, item });
    emit('response.reasoning_summary_part.added', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: '' }
    });
    emit('response.reasoning_summary_text.delta', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      summary_index: 0,
      delta: reasoningText
    });
    emit('response.reasoning_summary_text.done', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      summary_index: 0,
      text: reasoningText
    });
    emit('response.reasoning_summary_part.done', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: reasoningText }
    });
    emit('response.output_item.done', { response_id: responseId, output_index: outputIndex, item });
    outputIndex += 1;
  }

  const messageItem = output.find((item) => item.type === 'message');
  if (messageItem) {
    emit('response.output_item.added', { response_id: responseId, output_index: outputIndex, item: { ...messageItem, status: 'in_progress', content: [] } });
    emit('response.content_part.added', {
      response_id: responseId,
      item_id: messageItem.id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    });
    if (outputText) {
      emit('response.output_text.delta', {
        response_id: responseId,
        item_id: messageItem.id,
        output_index: outputIndex,
        content_index: 0,
        delta: outputText,
        logprobs: []
      });
    }
    emit('response.output_text.done', {
      response_id: responseId,
      item_id: messageItem.id,
      output_index: outputIndex,
      content_index: 0,
      text: outputText
    });
    emit('response.content_part.done', {
      response_id: responseId,
      item_id: messageItem.id,
      output_index: outputIndex,
      content_index: 0,
      part: messageItem.content[0]
    });
    emit('response.output_item.done', { response_id: responseId, output_index: outputIndex, item: messageItem });
    outputIndex += 1;
  }

  for (const call of toolCalls) {
    const item = output.find((entry) => entry.type === 'function_call' && entry.call_id === call.id);
    if (!item) continue;
    emit('response.output_item.added', {
      response_id: responseId,
      output_index: outputIndex,
      item: { ...item, status: 'in_progress', arguments: '' }
    });
    emit('response.function_call_arguments.delta', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      delta: item.arguments
    });
    emit('response.function_call_arguments.done', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      arguments: item.arguments
    });
    emit('response.output_item.done', { response_id: responseId, output_index: outputIndex, item });
    outputIndex += 1;
  }

  for (const image of images) {
    const item = output.find((entry) => entry.type === 'image_generation_call' && entry.result === image.b64);
    if (!item) continue;
    emit('response.output_item.added', { response_id: responseId, output_index: outputIndex, item });
    emit('response.image_generation_call.completed', {
      response_id: responseId,
      item_id: item.id,
      output_index: outputIndex,
      result: image.b64
    });
    emit('response.output_item.done', { response_id: responseId, output_index: outputIndex, item });
    outputIndex += 1;
  }

  recordHistoryOnLog(ctx, {
    messages: params.historyMessages || params.conversation,
    assistantText: content || '',
    reasoning: reasoningText,
    images,
    sources,
    toolCalls: toolCalls.map((call) => ({
      name: call.function?.name || call.name,
      args: call.function?.arguments,
      result: '等待客户端执行'
    })),
    model: params.resolved.id
  });
  emit('response.completed', { response: payload });
  writer.end();
  return payload;
}

async function streamResponse(ctx, params) {
  if (Array.isArray(params.clientTools) && params.clientTools.length > 0) {
    return streamResponseWithTools(ctx, params);
  }

  const responseId = genId('resp_');
  const createdAt = nowSec();
  const model = params.resolved.id;
  const body = params.body;
  let sequence = 0;
  let writer = null;
  const pendingEvents = [];
  const gate = createFirstEventGate();

  const emit = (type, data = {}) => {
    const event = { type, sequence_number: sequence, ...data };
    sequence += 1;
    if (writer) {
      if (!writer.closed) writer.event(type, event);
    } else {
      pendingEvents.push(event);
    }
  };
  const flushPendingEvents = () => {
    if (!writer) return;
    for (const event of pendingEvents.splice(0)) {
      if (!writer.closed) writer.event(event.type, event);
    }
  };

  const outputItems = [];
  const annotations = [];
  const sourcesStore = [];
  let annotationsSent = 0;
  let content = '';
  let reasoningText = '';

  const textFilter = createCitationFilter();
  const reasoningFilter = createCitationFilter();

  let upstreamUsage = null;
  let collectedError = null;

  let reasoningItem = null;
  let reasoningIndex = -1;
  let messageItem = null;
  let messageIndex = -1;
  let messagePartAdded = false;

  const makeSnapshot = (status, { usage = null, error = null } = {}) => {
    const output = outputItems.map((entry) => entry.item);
    return makeResponseObject({
      id: responseId,
      createdAt,
      model,
      status,
      output,
      outputText: content,
      usage,
      annotations,
      body,
      reasoningEffort: params.reasoning.effort,
      reasoningText,
      error
    });
  };

  const ensureReasoningItem = () => {
    if (reasoningItem) return reasoningItem;
    reasoningIndex = outputItems.length;
    reasoningItem = buildReasoningItem(genId('rs_'), '', 'in_progress');
    outputItems.push({ index: reasoningIndex, item: reasoningItem, kind: 'reasoning' });
    emit('response.output_item.added', {
      response_id: responseId,
      output_index: reasoningIndex,
      item: { ...reasoningItem }
    });
    emit('response.reasoning_summary_part.added', {
      response_id: responseId,
      item_id: reasoningItem.id,
      output_index: reasoningIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: '' }
    });
    return reasoningItem;
  };

  const ensureMessageItem = () => {
    if (messageItem) return messageItem;
    messageIndex = outputItems.length;
    messageItem = buildMessageItem(genId('msg_'), '', [], 'in_progress');
    outputItems.push({ index: messageIndex, item: messageItem, kind: 'message' });
    emit('response.output_item.added', {
      response_id: responseId,
      output_index: messageIndex,
      item: { ...messageItem }
    });
    messagePartAdded = true;
    emit('response.content_part.added', {
      response_id: responseId,
      item_id: messageItem.id,
      output_index: messageIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    });
    return messageItem;
  };

  const rebuildAnnotations = () => {
    const built = buildAnnotations(sourcesStore);
    annotations.length = 0;
    annotations.push(...built);
  };

  const flushAnnotations = () => {
    if (annotations.length <= annotationsSent) return;
    const item = ensureMessageItem();
    for (let index = annotationsSent; index < annotations.length; index += 1) {
      emit('response.output_text.annotation.added', {
        response_id: responseId,
        item_id: item.id,
        output_index: messageIndex,
        content_index: 0,
        annotation_index: index,
        annotation: annotations[index]
      });
    }
    annotationsSent = annotations.length;
  };

  const addImages = (imageList) => {
    for (const image of imageList) {
      const exists = outputItems.some((entry) => entry.kind === 'image' && entry.item.result === image.b64);
      if (exists) continue;
      const index = outputItems.length;
      const item = buildImageItem(genId('ig_'), image, 'in_progress');
      outputItems.push({ index, item, kind: 'image' });
      emit('response.output_item.added', {
        response_id: responseId,
        output_index: index,
        item: { ...item }
      });
      emit('response.image_generation_call.in_progress', {
        response_id: responseId,
        item_id: item.id,
        output_index: index
      });
      item.status = 'completed';
      item.result = image.b64;
      emit('response.image_generation_call.completed', {
        response_id: responseId,
        item_id: item.id,
        output_index: index,
        result: image.b64
      });
      emit('response.output_item.done', {
        response_id: responseId,
        output_index: index,
        item: { ...item }
      });
    }
  };

  emit('response.created', { response: makeSnapshot('in_progress') });
  emit('response.in_progress', { response: makeSnapshot('in_progress') });

  const handlers = {
    onTextDelta(text) {
      const cleaned = textFilter.process(text);
      if (!cleaned) return;
      const item = ensureMessageItem();
      content += cleaned;
      emit('response.output_text.delta', {
        response_id: responseId,
        item_id: item.id,
        output_index: messageIndex,
        content_index: 0,
        delta: cleaned,
        logprobs: []
      });
    },
    onReasoningDelta(text) {
      const cleaned = reasoningFilter.process(text);
      if (!cleaned) return;
      const item = ensureReasoningItem();
      reasoningText += cleaned;
      emit('response.reasoning_summary_text.delta', {
        response_id: responseId,
        item_id: item.id,
        output_index: reasoningIndex,
        summary_index: 0,
        delta: cleaned
      });
    },
    onSearchResults(results) {
      const merged = mergeSources(sourcesStore, results);
      sourcesStore.length = 0;
      sourcesStore.push(...merged);
      rebuildAnnotations();
      flushAnnotations();
    },
    onImage(image) {
      const normalized = normalizeImage(image);
      if (!normalized) return;
      addImages([normalized]);
    },
    onUsage(usage) {
      upstreamUsage = usage;
    },
    onToolCall() {},
    onToolResult() {},
    onError(error) {
      collectedError = error;
    }
  };

  // Any non-error upstream callback (or 200 acceptance) means the stream is alive → safe to send SSE.
  const wrappedHandlers = {
    onUpstreamAccepted() {
      gate.notify();
    }
  };
  for (const [key, handler] of Object.entries(handlers)) {
    wrappedHandlers[key] = (...args) => {
      if (key !== 'onError' && key !== 'onToolCall' && key !== 'onToolResult') gate.notify();
      handler(...args);
    };
  }

  const preKA = ctx.beginPreHeaderSSEKeepalive?.({}, { streamMode: 'responses' });
  let result;
  let chatPromise;
  try {
    const taskFor = (messagesForCall) => (runtime) =>
      (runtime?.client || ctx.duck).chat(
        {
          model,
          messages: messagesForCall,
          reasoningEffort: params.reasoning.effort,
          webSearch: params.flags.webSearch,
          imageGeneration: params.flags.imageGeneration,
          approxLocation: ctx.config?.tools?.location === true,
          signal: ctx.signal
        },
        wrappedHandlers
      );
    chatPromise = Promise.resolve(
      ctx.callUpstream(taskFor(params.duckMessages), {
        model,
        onContextLimitRetry: () => {
          if (typeof params.rebuildRetry === 'function') {
            ctx.log.contextTrimmed = true;
            return params.rebuildRetry().then((messages) => taskFor(messages));
          }
          const guarded = guardConversation(params.conversation, params.systemPrompt, {
            ...(ctx.config?.context || {}),
            aggressive: true
          });
          params.duckMessages = buildDuckMessages({
            systemPrompt: params.systemPrompt,
            conversation: guarded.messages,
            promptMode: ctx.config?.prompts?.mode
          });
          ctx.log.contextTrimmed = true;
          return taskFor(params.duckMessages);
        }
      })
    );
  } catch (error) {
    preKA?.stop?.();
    throw error; // no SSE headers yet → JSON error
  }

  let outcome;
  try {
    outcome = await Promise.race([
      chatPromise.then((value) => ({ kind: 'done', value })),
      gate.promise.then(() => ({ kind: 'event' }))
    ]);
  } catch (error) {
    const preCommitted = preKA?.stop?.();
    if (!gate.fired && !preCommitted) throw error; // pre-stream failure → HTTP JSON error (429 etc.)
    writer = ctx.openSSE({}, { streamMode: 'responses' });
    if (gate.fired) {
      flushPendingEvents();
    } else {
      pendingEvents.length = 0;
      sequence = 0;
    }
    const normalized = toOpenAIError(error);
    ctx.log.error = normalized.message;
    ctx.log.status = normalized.status;
    if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
    emit('response.failed', {
      response: makeSnapshot('failed', {
        error: { code: normalized.code || normalized.type, message: normalized.message }
      })
    });
    emit('error', {
      code: normalized.code || normalized.type,
      message: normalized.message,
      param: normalized.param ?? null
    });
    writer.end();
    return;
  }

  preKA?.stop?.();
  writer = ctx.openSSE({}, { streamMode: 'responses' });
  flushPendingEvents();

  if (outcome.kind === 'event') {
    try {
      result = await chatPromise;
    } catch (error) {
      const normalized = toOpenAIError(error);
      ctx.log.error = normalized.message;
      ctx.log.status = normalized.status;
      if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
      emit('response.failed', {
        response: makeSnapshot('failed', {
          error: { code: normalized.code || normalized.type, message: normalized.message }
        })
      });
      emit('error', {
        code: normalized.code || normalized.type,
        message: normalized.message,
        param: normalized.param ?? null
      });
      writer.end();
      return;
    }
  } else {
    result = outcome.value;
  }

  try {
    const textTail = textFilter.process('', { flush: true });
    if (textTail) {
      const item = ensureMessageItem();
      content += textTail;
      emit('response.output_text.delta', {
        response_id: responseId,
        item_id: item.id,
        output_index: messageIndex,
        content_index: 0,
        delta: textTail,
        logprobs: []
      });
    }
    const reasoningTail = reasoningFilter.process('', { flush: true });
    if (reasoningTail) {
      const item = ensureReasoningItem();
      reasoningText += reasoningTail;
      emit('response.reasoning_summary_text.delta', {
        response_id: responseId,
        item_id: item.id,
        output_index: reasoningIndex,
        summary_index: 0,
        delta: reasoningTail
      });
    }

    if (!content && typeof result?.content === 'string' && result.content) {
      const cleaned = cleanCitationText(result.content);
      if (cleaned) {
        const item = ensureMessageItem();
        content = cleaned;
        emit('response.output_text.delta', {
          response_id: responseId,
          item_id: item.id,
          output_index: messageIndex,
          content_index: 0,
          delta: cleaned,
          logprobs: []
        });
      }
    }
    if (!reasoningText && typeof result?.reasoning === 'string' && result.reasoning) {
      const cleaned = cleanCitationText(result.reasoning);
      if (cleaned) {
        const item = ensureReasoningItem();
        reasoningText = cleaned;
        emit('response.reasoning_summary_text.delta', {
          response_id: responseId,
          item_id: item.id,
          output_index: reasoningIndex,
          summary_index: 0,
          delta: cleaned
        });
      }
    }

    // Merge sources that arrived only in the final result.
    const finalSources = mergeSources(sourcesStore, result?.sources);
    sourcesStore.length = 0;
    sourcesStore.push(...finalSources);
    rebuildAnnotations();
    flushAnnotations();

    const addedImageB64 = new Set(
      outputItems
        .filter((entry) => entry.kind === 'image')
        .map((entry) => entry.item.result)
        .filter(Boolean)
    );
    const extraImages = mergeImages(result?.images).filter((image) => !addedImageB64.has(image.b64));
    if (extraImages.length) addImages(extraImages);

    // v2.40：只有图片时补一条文字说明，避免客户端显示空消息
    const hasImageItems = outputItems.some((entry) => entry.kind === 'image');
    if (!content && hasImageItems) {
      content = `已生成 ${outputItems.filter((entry) => entry.kind === 'image').length} 张图片（base64 位于 image_generation_call.result 字段）。`;
    }
    // Ensure a message item exists even for empty text.
    if (!messageItem && annotations.length === 0 && !hasImageItems) {
      ensureMessageItem();
    }
    if (!messageItem && (annotations.length > 0 || hasImageItems)) {
      ensureMessageItem();
      emit('response.output_text.done', {
        response_id: responseId,
        item_id: messageItem.id,
        output_index: messageIndex,
        content_index: 0,
        text: content
      });
      const part = { type: 'output_text', text: content, annotations: [...annotations], logprobs: [] };
      emit('response.content_part.done', {
        response_id: responseId,
        item_id: messageItem.id,
        output_index: messageIndex,
        content_index: 0,
        part
      });
    }

    // Finalize reasoning item.
    if (reasoningItem) {
      reasoningItem.status = 'completed';
      reasoningItem.summary = [{ type: 'summary_text', text: reasoningText }];
      emit('response.reasoning_summary_text.done', {
        response_id: responseId,
        item_id: reasoningItem.id,
        output_index: reasoningIndex,
        summary_index: 0,
        text: reasoningText
      });
      emit('response.reasoning_summary_part.done', {
        response_id: responseId,
        item_id: reasoningItem.id,
        output_index: reasoningIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: reasoningText }
      });
      emit('response.output_item.done', {
        response_id: responseId,
        output_index: reasoningIndex,
        item: { ...reasoningItem, summary: [{ type: 'summary_text', text: reasoningText }] }
      });
    }

    // Finalize message item.
    if (messageItem) {
      const part = { type: 'output_text', text: content, annotations: [...annotations], logprobs: [] };
      messageItem.status = 'completed';
      messageItem.content = [part];
      emit('response.output_text.done', {
        response_id: responseId,
        item_id: messageItem.id,
        output_index: messageIndex,
        content_index: 0,
        text: content
      });
      emit('response.content_part.done', {
        response_id: responseId,
        item_id: messageItem.id,
        output_index: messageIndex,
        content_index: 0,
        part
      });
      emit('response.output_item.done', {
        response_id: responseId,
        output_index: messageIndex,
        item: { ...messageItem, content: [part] }
      });
    }

    const usage = buildEstimatedUsage({
      promptChars: params.promptChars,
      completionChars: content.length,
      reasoningChars: reasoningText.length,
      promptTokens: countMessagesTokens(params.duckMessages || []),
      completionTokens: countTextTokens(content) + countTextTokens(reasoningText),
      upstreamUsage
    });
    recordUsageOnLog(ctx, usage);
    const responsesUsage = {
      input_tokens: usage.prompt_tokens,
      output_tokens: usage.completion_tokens,
      total_tokens: usage.total_tokens,
      estimated: true,
      estimation: usage.estimation
    };

    // v2.33：流式 /v1/responses 也写入历史
    const historyImages = outputItems
      .filter((entry) => entry.kind === 'image' && entry.item && entry.item.result)
      .map((entry) => ({ b64: entry.item.result, format: entry.item.output_format || 'jpeg', model: entry.item.model || null }));
    recordHistoryOnLog(ctx, {
      messages: params.historyMessages || params.conversation,
      assistantText: content || '',
      reasoning: reasoningText,
      images: historyImages,
      sources: sourcesStore,
      toolCalls: [],
      model: params.resolved.id
    });
    const completedPayload = makeSnapshot('completed', { usage: responsesUsage });
    emit('response.completed', { response: completedPayload });
    writer.end();
    return completedPayload;
  } catch (error) {
    const normalized = toOpenAIError(error);
    ctx.log.error = normalized.message;
    ctx.log.status = normalized.status;
    if (normalized.errorDetail) ctx.log.errorDetail = normalized.errorDetail;
    try {
      if (!writer.closed) {
        const failedResponse = makeSnapshot('failed', {
          error: { code: normalized.code || normalized.type, message: normalized.message }
        });
        emit('response.failed', { response: failedResponse });
        emit('error', {
          code: normalized.code || normalized.type,
          message: normalized.message,
          param: normalized.param ?? null
        });
      }
    } catch {
      // client already disconnected
    }
    void isAbortError(error);
    writer.end();
  }
}

/* ------------------------------------------------------------------ */
/* Response retrieval / delete / input_items (OpenAI Responses parity) */
/* ------------------------------------------------------------------ */

function ensureResponsesStoreEnabled(ctx) {
  const store = ctx.responsesStore;
  if (!store || store.enabled === false) {
    throw badRequest('Responses storage is disabled', 'responses', 'responses_store_disabled');
  }
  return store;
}

function recordToResponseObject(record) {
  const output = Array.isArray(record.output) ? record.output : [];
  const textParts = [];
  const annotations = [];
  for (const item of output) {
    if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part && typeof part.text === 'string') textParts.push(part.text);
      if (part && Array.isArray(part.annotations)) annotations.push(...part.annotations);
    }
  }
  const createdAt = Number.isFinite(Number(record.createdAt)) ? Math.floor(Number(record.createdAt) / 1000) : nowSec();
  return makeResponseObject({
    id: record.id,
    createdAt,
    model: record.model || undefined,
    status: 'completed',
    output,
    outputText: textParts.join(''),
    usage: null,
    annotations,
    body: {
      instructions: record.systemPrompt || null,
      previous_response_id: record.previousId || null,
      store: true
    },
    reasoningEffort: 'none',
    reasoningText: ''
  });
}

export async function handleGetResponse(ctx, responseId) {
  ctx.log.endpoint = `GET /v1/responses/${responseId}`;
  const store = ensureResponsesStoreEnabled(ctx);
  const record = await store.get(responseId);
  if (!record) throw notFound(`Response "${responseId}" not found`, 'response_not_found');
  ctx.json(200, recordToResponseObject(record));
}

export async function handleDeleteResponse(ctx, responseId) {
  ctx.log.endpoint = `DELETE /v1/responses/${responseId}`;
  const store = ensureResponsesStoreEnabled(ctx);
  const deleted = await store.delete(responseId);
  if (!deleted) throw notFound(`Response "${responseId}" not found`, 'response_not_found');
  ctx.json(200, { id: responseId, object: 'response.deleted', deleted: true });
}

export async function handleListResponseInputItems(ctx, responseId) {
  ctx.log.endpoint = `GET /v1/responses/${responseId}/input_items`;
  const store = ensureResponsesStoreEnabled(ctx);
  const record = await store.get(responseId);
  if (!record) throw notFound(`Response "${responseId}" not found`, 'response_not_found');
  const conversation = Array.isArray(record.conversation) ? record.conversation : [];
  const data = conversation.map((msg, index) => {
    const id = `msg_${record.id}_${index}`;
    const role = msg?.role === 'assistant' ? 'assistant' : 'user';
    const partType = role === 'assistant' ? 'output_text' : 'input_text';
    const text = typeof msg?.content === 'string' ? msg.content : '';
    return {
      id,
      type: 'message',
      role,
      content: [{ type: partType, text }]
    };
  });
  ctx.json(200, {
    object: 'list',
    data,
    first_id: data[0]?.id || null,
    last_id: data.at(-1)?.id || null,
    has_more: false
  });
}
