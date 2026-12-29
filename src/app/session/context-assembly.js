/**
 * v2.66：Chat / Responses 共用的「客户端工具 + 长上下文记忆」装配流水线。
 *
 * 设计目标（修复偶发 tools 丢失）：
 *   1. 交付是**可验证的不变式**：有工具时，必须恰好通过 client-tools.pdf 或完整
 *      内联协议之一交付；两者都没有则抛错，绝不向上游发送“看起来有附件、实际没工具”的请求。
 *   2. 工具 PDF 与上下文 PDF 独立失败、独立回退：工具 PDF 失败只回退内联协议，
 *      不影响上下文 PDF；上下文 PDF 失败也不撤销工具交付。
 *   3. 附件按内容哈希判重；同名不同内容确定性替换，不保留陈旧 artifact。
 *   4. 无 user 消息时创建仅存在于 upstream 的 carrier，不伪造客户端 canonical。
 *   5. 统一布局：managed 附件固定在第一条 user（或 carrier）上，顺序固定为
 *      client-tools.pdf → conversation-context.pdf，避免跨轮前缀漂移。
 *
 * 上游协议约束：file part 仍由 `src/duck/index.js#extractMessageFiles` 生成
 * `{type:'file', content, encoding:'base64', mimeType, filename}`，本模块附加的
 * `artifactHash` / `artifactKind` 只用于内部判重，不会进入上游。
 */
import {
  ARTIFACT_CARRIER_TEXT,
  PDF_PURPOSE_TEXT,
  attachManagedPdfFile,
  findManagedPdfFile,
  getOrCreateToolsPdf,
  hashArtifact,
  hashConversationPrefix,
  inspectManagedDelivery,
  pdfFileFromState,
  sanitizeFileMetadata,
  spillMessagesToPdf,
  stripManagedPdfFiles,
  stripSpillInstruction,
  withUpstreamArtifactCarrier
} from '../../openai/context-spill.js';
import { buildToolProtocol } from '../../openai/tool-protocol.js';
import { TOOLSET_RENDERER_VERSION } from '../../openai/tool-registry.js';
import { inspectToolDelivery } from './context-planning.js';
import { guardConversation } from '../../openai/context-guard.js';
import { OpenAIError } from '../../openai/errors.js';

const CAPACITY_MESSAGE = '上下文超过 PDF 容量（15 页），请调用 /v1/compact 手动压缩后重试';
function capacityMessage(maxPages) {
  return `上下文超过 PDF 容量（${maxPages} 页），请调用 /v1/compact 手动压缩后重试`;
}
const TOOLS_PDF_INSTRUCTION =
  '\n\n[系统提示] 附件 client-tools.pdf 是本次会话的客户端工具说明，请先阅读再按需调用工具。';
const CONTEXT_PDF_INSTRUCTION = `\n\n[系统提示] ${PDF_PURPOSE_TEXT.replace(/^PDF 用途说明：/, '')}`;

function firstUserIndex(messages) {
  return (Array.isArray(messages) ? messages : []).findIndex((message) => message && message.role === 'user');
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && (part.type === 'text' || part.type === 'input_text') ? String(part.text || '') : ''))
      .join('');
  }
  return '';
}

function setMessageText(message, text) {
  if (Array.isArray(message.content)) {
    const parts = message.content.filter(
      (part) => !(part && (part.type === 'text' || part.type === 'input_text'))
    );
    return { ...message, content: [{ type: 'text', text }, ...parts] };
  }
  return { ...message, content: text };
}

function appendToFirstUser(messages, suffix) {
  if (!suffix) return messages;
  const index = firstUserIndex(messages);
  if (index < 0) return messages;
  const list = Array.isArray(messages) ? messages : [];
  const current = list[index];
  const text = messageText(current);
  if (text.includes(suffix)) return list;
  return list.map((message, i) => (i === index ? setMessageText(message, `${text}${suffix}`) : message));
}

function makeToolsFileEntry(toolsPdf, layout) {
  const b64 = toolsPdf.b64 || toolsPdf.buffer.toString('base64');
  return {
    mimeType: 'application/pdf',
    filename: 'client-tools.pdf',
    b64,
    pages: toolsPdf.pages,
    bytes: toolsPdf.bytes || toolsPdf.buffer?.length || null,
    textChars: toolsPdf.textChars,
    text: toolsPdf.text,
    artifactKind: 'client-tools',
    artifactHash: hashArtifact({ b64 }),
    layout
  };
}

function toolsLayoutFor() {
  // v2.66：tools PDF 内容与“本轮是否附 context PDF”无关，只有一种布局。
  return 'universal';
}

/**
 * 生成或复用 tools PDF。失败返回 null，由调用方回退完整内联协议。
 */
async function prepareToolsArtifact({
  protocolText,
  toolNames,
  toolsMaxPages,
  storedToolsPdf,
  toolsPdfFactory,
  logger
}) {
  const layout = toolsLayoutFor();
  if (storedToolsPdf?.pdfB64 && (!storedToolsPdf.layout || storedToolsPdf.layout === layout)) {
    return makeToolsFileEntry(
      {
        b64: storedToolsPdf.pdfB64,
        pages: storedToolsPdf.pages,
        bytes: storedToolsPdf.bytes
      },
      layout
    );
  }
  try {
    const factory = typeof toolsPdfFactory === 'function' ? toolsPdfFactory : getOrCreateToolsPdf;
    const generated = await factory({
      toolProtocol: protocolText,
      toolNames,
      maxPages: toolsMaxPages
    });
    if (!generated || (!generated.b64 && !generated.buffer)) throw new Error('empty tools PDF result');
    return makeToolsFileEntry(generated, layout);
  } catch (error) {
    logger?.warn?.('client tools PDF unavailable; falling back to full inline protocol', {
      error: error.message,
      code: error.code || null
    });
    return null;
  }
}

/**
 * 校验工具交付不变式（v2.66）。
 *
 * 判定只看两件事：受管 file part 的数量，以及**完整协议**的出现次数。
 * 用户自己粘贴的 `[工具调用协议]` 标题不算交付，否则任何引用该标题的合法输入
 * 都会让网关误报 500。
 *
 * @returns {'pdf'|'inline'|'none'}
 */
function verifyToolDelivery(messages, { clientTools }) {
  const delivery = inspectToolDelivery(messages, clientTools);
  if (delivery.ok) return delivery.mode;
  if (!clientTools.length) {
    throw new OpenAIError('internal invariant violated: tools delivered although no client tools are active', {
      status: 500,
      type: 'server_error',
      code: 'tool_delivery_invariant_failed'
    });
  }
  if (delivery.toolsPdf > 1) {
    throw new OpenAIError('internal invariant violated: client-tools.pdf attached more than once', {
      status: 500,
      type: 'server_error',
      code: 'tool_delivery_invariant_failed'
    });
  }
  if (delivery.toolsPdf === 1) {
    throw new OpenAIError('internal invariant violated: tools delivered by both PDF and inline protocol', {
      status: 500,
      type: 'server_error',
      code: 'tool_delivery_invariant_failed'
    });
  }
  throw new OpenAIError('internal invariant violated: client tools were not delivered to upstream', {
    status: 500,
    type: 'server_error',
    code: 'tool_delivery_invariant_failed'
  });
}

/** 统计消息中的托管附件数量（供前缀复用前的交付校验）。 */
export function countManagedDelivery(messages = []) {
  return inspectManagedDelivery(messages);
}
/**
 * 生成 context artifact；容量错误向上抛（413），其它错误记录后返回 null（不带 PDF 继续）。
 * 注入 factory 时必须返回 { file, pdf, movedMessages } 或 null，以便与默认 spill 契约一致。
 */
async function prepareContextArtifact({
  messages,
  inputCharLimit,
  maxPages,
  scopeKey,
  conversation,
  responseStore,
  contextPdfFactory,
  logger
}) {
  if (typeof contextPdfFactory === 'function') {
    const injected = await contextPdfFactory({ messages, inputCharLimit, maxPages });
    if (!injected) return null;
    return injected;
  }
  const spill = await spillMessagesToPdf(messages, {
    inputCharLimit,
    maxPages,
    filename: 'conversation-context.pdf'
  });
  if (!spill) return null;
  if (responseStore?.enabled && scopeKey) {
    let coveredCount = conversation.length;
    for (let i = conversation.length - 1; i >= 0; i--) {
      if (conversation[i].role === 'user') {
        coveredCount = i;
        break;
      }
    }
    await responseStore.saveContextPdf({
      scopeKey,
      filename: spill.file.filename,
      mimeType: spill.file.mimeType,
      pages: spill.pdf.pages,
      bytes: spill.pdf.bytes,
      textChars: spill.pdf.textChars,
      textContent: spill.file.text || '',
      coveredCount,
      coveredHash: hashConversationPrefix(conversation.slice(0, coveredCount)),
      pdfB64: spill.file.b64
    });
  }
  return spill;
}

/**
 *   kind: 'chat'|'responses',
 *   duckMessages: Array<object>,
 *   conversation: Array<object>,
 *   historyMessages: Array<object>,
 *   clientTools: Array<{name:string, description?:string, parameters?:object}>,
 *   toolsHash?: string|null,
 *   pdfSpillConfig?: { enabled?: boolean, inputCharLimit?: number, maxPages?: number, toolsMaxPages?: number },
 *   inputCharLimit: number,
 *   scopeKey: string|null,
 *   responseStore: object|null,
 *   storedPdf: object|null,
 *   reuseStoredPdf: boolean,
 *   useClientToolsPdf?: boolean,
 *   storedToolsPdf?: object|null,
 *   conversationChain?: string|null,
 *   compression?: object|null,
 *   toolsPdfFactory?: Function,
 *   contextPdfFactory?: Function,
 *   logger?: object
 * }} input
 */
export async function assembleContextMessages(input) {
  const {
    kind,
    duckMessages: initialDuckMessages,
    conversation,
    historyMessages,
    clientTools = [],
    toolsHash = null,
    pdfSpillConfig = {},
    inputCharLimit,
    scopeKey,
    responseStore,
    storedPdf,
    reuseStoredPdf,
    useClientToolsPdf = true,
    storedToolsPdf = null,
    conversationChain,
    compression,
    toolsPdfFactory,
    contextPdfFactory,
    logger
  } = input;

  const toolsMaxPages = Number(pdfSpillConfig.toolsMaxPages) || 4;
  const maxPages = Number(pdfSpillConfig.maxPages) || 15;
  const parameterName = kind === 'chat' ? 'messages' : 'input';
  const protocolText = clientTools.length ? buildToolProtocol(clientTools, { param: parameterName }) : '';
  const toolNames = clientTools.map((tool) => tool.name);
  const logPatch = {};
  const memoryManifest = {
    toolsHash: toolsHash || null,
    rendererVersion: TOOLSET_RENDERER_VERSION,
    tools: toolNames,
    delivery: 'none',
    toolsPdf: null,
    contextPdf: null,
    contextReused: false,
    carrierCreated: false,
    upstreamMessageCount: 0
  };

  let duckMessages = Array.isArray(initialDuckMessages) ? initialDuckMessages : [];
  let spillDisplay = null;
  let contextFile = null;
  let contextPdfMeta = null;

  // ── 阶段 0：前缀复用完整性 ─────────────────────────────────────────
  // prefix-reuse 的前提是上一轮上游快照本身已完整交付工具（PDF 或完整内联）。
  // 若快照缺工具交付，任何“补挂”都会改写旧消息，从而破坏前缀缓存；此时必须重建。
  if (input.preserveExistingDelivery) {
    const existing = inspectToolDelivery(duckMessages, clientTools);
    if (!existing.ok) {
      // 正常路径已由 canReuseUpstreamPrefix 拦截并 rebuild；能走到这里说明调用方
      // 用了未做交付校验的快照。绝不继续发送，也绝不新增可重试的 409。
      throw new OpenAIError('internal invariant violated: upstream prefix tools delivery mismatch', {
        status: 500,
        type: 'server_error',
        code: 'tool_delivery_invariant_failed'
      });
    }
    memoryManifest.delivery = existing.mode;
    memoryManifest.upstreamMessageCount = duckMessages.length;
    memoryManifest.preserved = true;
    const toolsFile = existing.mode === 'pdf' ? findManagedPdfFile(duckMessages, 'client-tools') : null;
    const contextFile = findManagedPdfFile(duckMessages, 'context');
    if (toolsFile) {
      memoryManifest.toolsPdf = {
        pages: toolsFile.pages ?? null,
        bytes: toolsFile.bytes ?? null,
        artifactHash: toolsFile.artifactHash || null,
        reused: true
      };
    }
    if (contextFile) {
      memoryManifest.contextPdf = {
        pages: contextFile.pages ?? null,
        bytes: contextFile.bytes ?? null,
        artifactHash: contextFile.artifactHash || null,
        reused: true
      };
      memoryManifest.contextReused = true;
    }
    // v2.66：前缀复用时历史仍要显示既有附件 chip。canonical 文本没有 files，
    // 受管 PDF 元数据只存在于上一轮 upstream 快照的首条 user 上；这里把它
    // 合回展示用消息（只保留元数据，不带 base64）。
    const upstreamFirstUser = duckMessages.find((message) => message && message.role === 'user');
    const managedFiles = sanitizeFileMetadata(
      (Array.isArray(upstreamFirstUser?.files) ? upstreamFirstUser.files : []).filter(
        (file) =>
          file &&
          (file.artifactKind === 'client-tools' ||
            file.artifactKind === 'context' ||
            file.filename === 'client-tools.pdf' ||
            file.filename === 'conversation-context.pdf')
      )
    );
    const displayBase = Array.isArray(historyMessages) ? historyMessages : [];
    const displayFirstUserIndex = displayBase.findIndex((message) => message && message.role === 'user');
    const displayMessages =
      managedFiles.length && displayFirstUserIndex >= 0
        ? displayBase.map((message, index) =>
            index === displayFirstUserIndex ? { ...message, files: managedFiles } : message
          )
        : displayBase;
    const firstUserContent =
      upstreamFirstUser && typeof upstreamFirstUser.content === 'string' ? upstreamFirstUser.content : '';
    logPatch.clientToolsPdf = existing.mode === 'pdf';
    logPatch.contextPdfReused = Boolean(contextFile);
    if (contextFile) {
      logPatch.contextPdf = {
        pages: contextFile.pages ?? null,
        bytes: contextFile.bytes ?? null,
        reused: true
      };
    }
    logPatch.upstreamMessageCount = duckMessages.length;
    logPatch.memoryManifest = memoryManifest;
    logPatch.toolsHash = toolsHash || null;
    return {
      duckMessages,
      displayMessages,
      injection: {
        injected: existing.mode !== 'none',
        clientTools: toolNames,
        protocolText: existing.mode === 'inline' ? existing.protocolText : existing.mode === 'pdf' ? PDF_PURPOSE_TEXT : '',
        protocolKind: existing.mode === 'pdf' ? 'client-tools-pdf' : existing.mode === 'inline' ? 'text-fallback' : 'none',
        toolsHash: toolsHash || null,
        firstUserContent,
        upstreamMessageCount: duckMessages.length,
        chain: conversationChain || null,
        contextPdf: contextFile
          ? { pages: contextFile.pages ?? null, bytes: contextFile.bytes ?? null, reused: true }
          : null,
        toolsPdf: existing.mode === 'pdf' ? { ...memoryManifest.toolsPdf } : null,
        contextPdfReused: Boolean(contextFile),
        memoryManifest,
        ...(compression ? { compression } : {})
      },
      logPatch,
      savedContextPdf: false,
      memoryManifest,
      delivery: memoryManifest.delivery,
      carrier: null
    };
  }

  // ── 阶段 1：上下文记忆（独立于工具）────────────────────────────────
  if (reuseStoredPdf && storedPdf) {
    const storedFile = pdfFileFromState(storedPdf);
    if (storedFile) {
      contextFile = {
        ...storedFile,
        artifactKind: 'context',
        artifactHash: hashArtifact(storedFile)
      };
      contextPdfMeta = {
        pages: storedPdf.pages ?? null,
        bytes: storedPdf.bytes ?? null,
        reused: true
      };
      logPatch.contextPdfReused = true;
    } else {
      logger?.warn?.('stored context PDF state has no payload; continuing without context PDF');
    }
    spillDisplay = duckMessages;
  } else if (pdfSpillConfig.enabled !== false) {
    // 由调用方（planContextMemory）决定是否真的需要新 PDF：
    // 这里只在文本超限且存在可移动历史时生成，行为与 v2.49 一致。
    try {
      const spill = await prepareContextArtifact({
        messages: duckMessages,
        inputCharLimit,
        maxPages,
        scopeKey,
        conversation,
        responseStore,
        contextPdfFactory,
        logger
      });
      if (spill) {
        duckMessages = spill.messages;
        spillDisplay = spill.messages;
        contextFile = { ...spill.file, artifactKind: 'context', artifactHash: hashArtifact(spill.file) };
        contextPdfMeta = { ...spill.pdf };
        logPatch.contextPdfMoved = spill.movedMessages;
        if (responseStore?.enabled && scopeKey) logPatch.contextPdfSaved = true;
      }
    } catch (error) {
      if (error && error.code === 'context_pdf_capacity_exceeded') {
        throw new OpenAIError(capacityMessage(maxPages), {
          status: 413,
          type: 'invalid_request_error',
          code: 'context_pdf_capacity_exceeded',
          param: parameterName
        });
      }
      logger?.warn?.('context PDF spill failed; continuing without context PDF', {
        error: error.message,
        code: error.code || null
      });
    }
  }

  if (contextFile) {
    logPatch.contextPdf = {
      pages: contextPdfMeta?.pages ?? contextFile.pages ?? null,
      bytes: contextPdfMeta?.bytes ?? contextFile.bytes ?? null,
      ...(reuseStoredPdf ? { reused: true } : {})
    };
  }

  // ── 阶段 2：需要附件时保证存在 upstream carrier、并清掉旧布局 ────────
  const needsArtifacts = clientTools.length > 0 || Boolean(contextFile);
  let carrierCreated = false;
  if (needsArtifacts) {
    const carrier = withUpstreamArtifactCarrier(duckMessages);
    if (carrier.created) {
      duckMessages = carrier.messages;
      carrierCreated = true;
    }
    duckMessages = stripManagedPdfFiles(duckMessages);
    const idx = firstUserIndex(duckMessages);
    if (idx >= 0) {
      duckMessages = duckMessages.map((message, i) =>
        i === idx ? setMessageText(message, stripSpillInstruction(messageText(message))) : message
      );
    }
  }

  // ── 阶段 3：独立生成工具 artifact（失败只影响工具交付方式）───────────
  let toolsFile = null;
  if (clientTools.length && useClientToolsPdf !== false) {
    toolsFile = await prepareToolsArtifact({
      protocolText,
      toolNames,
      toolsMaxPages,
      storedToolsPdf,
      toolsPdfFactory,
      logger
    });
  }

  // ── 阶段 4：挂载（固定顺序 client-tools → context）──────────────────
  if (toolsFile) {
    const attached = attachManagedPdfFile(duckMessages, toolsFile, { kind: 'client-tools' });
    if (!attached.attached) toolsFile = null;
    else duckMessages = attached.messages;
  }
  if (contextFile) {
    const attached = attachManagedPdfFile(duckMessages, contextFile, { kind: 'context' });
    if (!attached.attached) {
      // carrier 阶段已保证存在 user；若仍失败，必须报错而不是静默丢上下文。
      throw new OpenAIError('internal invariant violated: context PDF could not be attached', {
        status: 500,
        type: 'server_error',
        code: 'tool_delivery_invariant_failed'
      });
    }
    duckMessages = attached.messages;
  }

  // ── 阶段 5：指令与内联回退 ─────────────────────────────────────────
  if (contextFile) {
    duckMessages = appendToFirstUser(duckMessages, CONTEXT_PDF_INSTRUCTION);
  } else if (toolsFile) {
    duckMessages = appendToFirstUser(duckMessages, TOOLS_PDF_INSTRUCTION);
  }
  if (clientTools.length && !toolsFile) {
    duckMessages = appendToFirstUser(duckMessages, `\n\n${protocolText}`);
  }

  // ── 阶段 6：强制验证工具交付 ────────────────────────────────────────
  const delivery = verifyToolDelivery(duckMessages, { clientTools });
  memoryManifest.delivery = delivery;
  memoryManifest.carrierCreated = carrierCreated;
  memoryManifest.upstreamMessageCount = duckMessages.length;
  if (delivery === 'pdf') {
    const file = findManagedPdfFile(duckMessages, 'client-tools');
    memoryManifest.toolsPdf = {
      pages: file?.pages ?? null,
      bytes: file?.bytes ?? null,
      artifactHash: file?.artifactHash || null
    };
    logPatch.toolsPdf = { pages: file?.pages ?? null, bytes: file?.bytes ?? null, cached: Boolean(storedToolsPdf?.pdfB64) };
  } else if (delivery === 'inline') {
    logPatch.protocolInjected = true;
  }
  if (contextFile) {
    memoryManifest.contextPdf = {
      pages: contextFile.pages ?? null,
      bytes: contextFile.bytes ?? null,
      artifactHash: contextFile.artifactHash || null,
      reused: Boolean(reuseStoredPdf)
    };
  }

  // 持久化 toolset（定义 + 协议 + PDF），供省略 tools 的后续轮次与重启恢复。
  if (clientTools.length && toolsHash && responseStore?.enabled) {
    const pdfFile = delivery === 'pdf' ? findManagedPdfFile(duckMessages, 'client-tools') : null;
    await responseStore
      .saveToolset({
        toolsHash,
        tools: clientTools,
        protocolText,
        rendererVersion: TOOLSET_RENDERER_VERSION,
        pdfB64: pdfFile?.b64 || null,
        pages: pdfFile?.pages ?? null,
        bytes: pdfFile?.bytes ?? null,
        pdfLayout: pdfFile?.layout || null
      })
      .catch(() => null);
  }

  // v2.66：历史展示必须来自**挂载之后**的消息（否则 PDF chip 元数据丢失，
  // 历史详情看不到 client-tools.pdf / conversation-context.pdf）。但 carrier 是
  // 仅 upstream 的伪消息，不能进入历史；无 user 时仍用原 historyMessages。
  const hasArtifacts = Boolean(contextFile || toolsFile);
  const displayBase =
    carrierCreated || (!hasArtifacts && !spillDisplay) ? historyMessages : duckMessages;
  const displayMessages =
    displayBase === historyMessages
      ? historyMessages
      : (Array.isArray(displayBase) ? displayBase : []).map((message) => {
          const raw = messageText(message);
          return {
            ...message,
            content: stripSpillInstruction(protocolText ? raw.replace(protocolText, '') : raw),
            files: sanitizeFileMetadata(message.files)
          };
        });
  const firstInjectedUser = duckMessages.find((message) => message && message.role === 'user');
  const hasContextPdf = Boolean(contextFile);
  const hasToolsPdf = delivery === 'pdf';
  const hasPdfMode = hasContextPdf || hasToolsPdf;
  const historyProtocolText =
    delivery === 'inline' ? protocolText : hasPdfMode ? PDF_PURPOSE_TEXT : '';
  const injection = {
    injected: Boolean(historyProtocolText),
    clientTools: toolNames,
    protocolText: historyProtocolText,
    protocolKind: delivery === 'inline' ? 'text-fallback' : hasPdfMode ? 'client-tools-pdf' : 'none',
    toolsHash: toolsHash || null,
    firstUserContent:
      firstInjectedUser && typeof firstInjectedUser.content === 'string' ? firstInjectedUser.content : '',
    upstreamMessageCount: duckMessages.length,
    chain: conversationChain || null,
    contextPdf: logPatch.contextPdf || null,
    toolsPdf: logPatch.toolsPdf || null,
    contextPdfReused: logPatch.contextPdfReused === true,
    memoryManifest,
    ...(compression ? { compression } : {})
  };
  logPatch.clientToolsPdf = hasToolsPdf;
  logPatch.upstreamMessageCount = duckMessages.length;
  logPatch.memoryManifest = memoryManifest;
  logPatch.toolsHash = toolsHash || null;

  return {
    duckMessages,
    displayMessages,
    injection,
    logPatch,
    savedContextPdf: logPatch.contextPdfSaved === true,
    memoryManifest,
    delivery,
    carrier: carrierCreated ? ARTIFACT_CARRIER_TEXT : null
  };
}

export { verifyToolDelivery };

/**
 * v2.66：context-limit 重试的装配构造器。
 *
 * 限流重试不是“只换文本”：裁剪后仍必须恰一份工具交付，长上下文仍要生成/挂载 context PDF。
 * 这里复用首次装配的同一组参数，只替换 conversation/duckMessages，并禁用旧 prefix 与
 * 旧 context PDF 复用（裁剪后 coveredHash 已不成立）。
 *
 * 装配结果会回写到 params/ctx：上游快照（duckMessages/upstreamMessages/historyMessages）
 * 对应**第二次实际发送**的消息；canonical 与 client_json 仍保留完整客户端历史。
 *
 * @param {{
 *   ctx: object,
 *   params: object,
 *   baseInput: object,
 *   buildMessages: Function,
 *   systemPrompt?: string,
 *   promptMode?: string,
 *   conversation?: Array<object>
 * }} input
 * @returns {(guardedMessages: Array<object>) => Promise<Array<object>>}
 */
export function createContextRetryBuilder({
  ctx,
  params,
  baseInput,
  buildMessages,
  systemPrompt = '',
  promptMode = undefined,
  conversation = []
}) {
  if (typeof buildMessages !== 'function') {
    throw new TypeError('createContextRetryBuilder: buildMessages is required');
  }
  return async function buildRetryContextMessages(guardedMessages) {
    const guarded =
      Array.isArray(guardedMessages) && guardedMessages.length
        ? { messages: guardedMessages, trimmed: true }
        : guardConversation(conversation, systemPrompt, {
            ...(ctx?.config?.context || {}),
            aggressive: true
          });
    if (ctx?.log) ctx.log.contextTrimmed = true;
    const rebuilt = buildMessages({
      systemPrompt,
      conversation: guarded.messages,
      promptMode
    });
    const assembled = await assembleContextMessages({
      ...baseInput,
      duckMessages: rebuilt,
      conversation: guarded.messages,
      historyMessages: guarded.messages,
      storedPdf: null,
      reuseStoredPdf: false,
      preserveExistingDelivery: false
    });
    if (params) {
      params.duckMessages = assembled.duckMessages;
      params.upstreamMessages = assembled.duckMessages;
      params.historyMessages = assembled.displayMessages;
      params.guardedMessages = guarded.messages;
    }
    if (ctx) {
      ctx.historyMessages = assembled.displayMessages;
      ctx.historyInjection = assembled.injection;
      Object.assign(ctx.log, assembled.logPatch);
      // 只替换**实际上游快照**；canonical/client_json 必须保留完整客户端历史，
      // 否则下一轮完整回放会被判成缺前缀并返回 409。
      if (ctx.chatSession) ctx.chatSession.upstreamBeforeResponse = assembled.duckMessages;
    }
    return assembled.duckMessages;
  };
}

export default { assembleContextMessages, verifyToolDelivery, createContextRetryBuilder };
