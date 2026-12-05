/**
 * v2.49：自动 PDF 溢出。
 *
 * 规则（用户确认）：
 * - 本次文本输入字符 ≤ duck.ai 限制（默认 20000）→ 不移动；
 * - 超过 → 把“除当前用户消息以外的全部历史”渲染为会话 PDF；
 * - 当前用户消息保留为文本，PDF 作为 file part 附在它后面；
 * - PDF 最多 15 页（Free 实测上限），超限抛 PdfCapacityError。
 *
 * 注意：PDF 仍然消耗模型 token；这里只解决 duck.ai 的文本字符限制。
 */
import crypto from 'node:crypto';
import { createContextPdf, createToolsPdf, getOrCreateToolsPdf, PdfCapacityError } from './context-pdf.js';

const DEFAULT_INPUT_CHAR_LIMIT = 20000;
export const PDF_PURPOSE_TEXT = 'PDF 用途说明：附件包含 client-tools.pdf（客户端工具说明）和 conversation-context.pdf（会话历史上下文）。请先阅读工具说明，然后读取 conversation-context.pdf 的全部页面（不要只读第一页/摘要），结合当前问题继续回答。';
const DEFAULT_MAX_PAGES = 15;

export function hashConversationPrefix(messages = []) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify(messages)).digest('hex');
  } catch {
    return '';
  }
}

/** v2.50：稳定的 PDF scope（同一会话复用同一 PDF）。 */
export function stableAutoSessionKey(model = '', conversation = []) {
  const firstUser = (Array.isArray(conversation) ? conversation : []).find((message) => message && message.role === 'user');
  const seed = `${model}\n${firstUser ? String(firstUser.content || '') : ''}`;
  return `auto:${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16)}`;
}

export function pdfScopeKey({ kind = 'chat', sessionKey = null, previousResponseId = null, model = '', conversation = [] }) {
  if (sessionKey) return `${kind}:session:${sessionKey}`;
  if (previousResponseId) return `${kind}:response:${previousResponseId}`;
  const firstUser = (Array.isArray(conversation) ? conversation : []).find((message) => message && message.role === 'user');
  const seed = `${model}\n${firstUser ? String(firstUser.content || '') : ''}`;
  return `${kind}:auto:${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 24)}`;
}

export function pdfFileFromState(state) {
  if (!state || !state.pdfB64) return null;
  return {
    mimeType: state.mimeType || 'application/pdf',
    filename: state.filename || 'conversation-context.pdf',
    b64: state.pdfB64,
    pages: state.pages,
    bytes: state.bytes,
    textChars: state.textChars,
    text: state.textContent || ''
  };
}

/** v2.66：内部 artifact 哈希（不进入上游 file part，仅用于本进程判重/验证）。 */
export function hashArtifact(file) {
  if (!file || typeof file !== 'object') return '';
  const b64 = typeof file.b64 === 'string' ? file.b64 : '';
  if (b64) return crypto.createHash('sha256').update(b64).digest('hex').slice(0, 32);
  const text = typeof file.text === 'string' ? file.text : '';
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** 把已存储的 PDF 挂到第一条 user 消息上（上下文 PDF 固定在会话顶部，不随每轮移动）。 */
export function attachPdfFile(messages = [], file, position = 'first') {
  if (!file || !Array.isArray(messages) || !messages.length) return messages;
  let index = -1;
  if (position === 'last') {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i] && messages[i].role === 'user') { index = i; break; }
    }
  } else {
    for (let i = 0; i < messages.length; i++) {
      if (messages[i] && messages[i].role === 'user') { index = i; break; }
    }
  }
  if (index < 0) return messages;
  return messages.map((message, i) => {
    if (i !== index) return message;
    const existing = Array.isArray(message.files) ? message.files : [];
    if (file.filename && existing.some((f) => f && f.filename === file.filename)) {
      return message;
    }
    return { ...message, files: [...existing, file] };
  });
}

/**
 * v2.66：可验证的附件挂载。
 *
 * - 按 artifact 内容哈希判重：同内容幂等；同名但内容不同（工具集变化/旧 artifact 残留/
 *   用户上传同名文件）确定性替换，不能仅凭 filename 跳过。
 * - 找不到 user 时返回 attached=false，由调用方决定创建 upstream carrier 或报错，
 *   不再静默"假装已附加"。
 *
 * @param {any[]} messages
 * @param {object} file
 * @param {{position?: 'first'|'last', kind?: string}} [options]
 * @returns {{messages: any[], attached: boolean, index: number, replaced: boolean}}
 */
export function attachManagedPdfFile(messages = [], file, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!file || typeof file !== 'object' || !list.length) {
    return { messages: list, attached: false, index: -1, replaced: false };
  }
  const position = options.position === 'last' ? 'last' : 'first';
  const kind = options.kind || null;
  let index = -1;
  if (position === 'last') {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].role === 'user') { index = i; break; }
    }
  } else {
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].role === 'user') { index = i; break; }
    }
  }
  if (index < 0) return { messages: list, attached: false, index: -1, replaced: false };

  const incomingHash = file.artifactHash || hashArtifact(file);
  const incoming = { ...file, artifactHash: incomingHash, ...(kind ? { artifactKind: kind } : {}) };
  let replaced = false;
  const existing = Array.isArray(list[index].files) ? list[index].files : [];
  const nextFiles = [];
  for (const current of existing) {
    if (!current || typeof current !== 'object') continue;
    const sameManagedKind =
      (kind && current.artifactKind === kind) ||
      (file.filename && current.filename === file.filename);
    if (!sameManagedKind) {
      nextFiles.push(current);
      continue;
    }
    const currentHash = current.artifactHash || hashArtifact(current);
    if (currentHash === incomingHash) {
      // 同内容：保留原对象（保持前缀逐字节稳定），不重复追加。
      return { messages: list, attached: true, index, replaced: false };
    }
    replaced = true;
  }
  if (!replaced && nextFiles.length === existing.length) {
    // 正常新增
  }
  const next = [...nextFiles, incoming];
  return {
    messages: list.map((message, i) => (i === index ? { ...message, files: next } : message)),
    attached: true,
    index,
    replaced
  };
}

export function inspectManagedDelivery(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let toolsPdf = 0;
  let contextPdf = 0;
  for (const message of list) {
    if (!message) continue;
    for (const file of Array.isArray(message.files) ? message.files : []) {
      if (!file) continue;
      if (file.artifactKind === 'client-tools' || file.filename === 'client-tools.pdf') toolsPdf += 1;
      if (file.artifactKind === 'context' || file.filename === 'conversation-context.pdf') contextPdf += 1;
    }
  }
  const inlineProtocol = list.some(
    (message) => message && message.role === 'user' && messageTextOf(message).includes('[工具调用协议]')
  );
  return { toolsPdf, contextPdf, inlineProtocol };
}

function messageTextOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && (part.type === 'text' || part.type === 'input_text') ? String(part.text || '') : ''))
      .join('');
  }
  return '';
}

export { messageTextOf };

/**
 * v2.66：无 user 消息时创建仅存在于 upstream 的确定性 carrier。
 * 不写入 canonical/history，避免伪造客户端消息。
 */
export const ARTIFACT_CARRIER_TEXT =
  '（本会话暂无用户文本输入。客户端工具说明与会话上下文在以下附件中，请先阅读附件再继续。）';

export function withUpstreamArtifactCarrier(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return { messages: [{ role: 'user', content: ARTIFACT_CARRIER_TEXT, files: [] }], created: true };
  if (list.some((message) => message && message.role === 'user')) return { messages: list, created: false };
  const firstNonSystem = list.findIndex((message) => message && message.role !== 'system' && message.role !== 'developer');
  const carrier = { role: 'user', content: ARTIFACT_CARRIER_TEXT, files: [] };
  if (firstNonSystem < 0) return { messages: [...list, carrier], created: true };
  return {
    messages: [...list.slice(0, firstNonSystem), carrier, ...list.slice(firstNonSystem)],
    created: true
  };
}

/** 从消息中移除本流水线管理的附件（用于统一布局，避免旧位置残留）。 */
export function stripManagedPdfFiles(messages = [], managedNames = ['client-tools.pdf', 'conversation-context.pdf']) {
  const names = new Set(managedNames);
  return (Array.isArray(messages) ? messages : []).map((message) => {
    if (!message || !Array.isArray(message.files) || !message.files.length) return message;
    const kept = message.files.filter(
      (file) => file && !(names.has(file.filename) || file.artifactKind === 'client-tools' || file.artifactKind === 'context')
    );
    if (kept.length === message.files.length) return message;
    return { ...message, files: kept };
  });
}

/** 按 kind 查找已挂载 artifact（返回首个）。 */
export function findManagedPdfFile(messages = [], kind) {
  const list = Array.isArray(messages) ? messages : [];
  for (const message of list) {
    for (const file of Array.isArray(message?.files) ? message.files : []) {
      if (!file) continue;
      if (kind === 'client-tools' && (file.artifactKind === 'client-tools' || file.filename === 'client-tools.pdf')) return file;
      if (kind === 'context' && (file.artifactKind === 'context' || file.filename === 'conversation-context.pdf')) return file;
    }
  }
  return null;
}

export function stripSpillInstruction(text) {
  return String(text || '')
    .replace(/\s*\[系统提示\] 附件包含 client-tools\.pdf[\s\S]*$/, '')
    .replace(/\s*\[系统提示\] 附件 client-tools\.pdf 是本次会话的客户端工具说明[\s\S]*$/, '')
    .trim();
}

/** 历史只保存 PDF 元数据，不保存 base64/text 全文（context PDF 的旧对话文本不落历史；client-tools 协议文本保留供查看）。 */
export function sanitizeFileMetadata(files = []) {
  return (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file === 'object' && file.filename)
    .map((file) => ({
      filename: String(file.filename),
      mimeType: file.mimeType || 'application/pdf',
      ...(Number.isFinite(file.pages) ? { pages: file.pages } : {}),
      ...(Number.isFinite(file.bytes) ? { bytes: file.bytes } : {}),
      ...(Number.isFinite(file.textChars) ? { textChars: file.textChars } : {}),
      ...(typeof file.text === 'string' && file.text ? { text: file.text.slice(0, 200000) } : {})
    }));
}

export function messageTextChars(messages = []) {
  let total = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'system' || message?.role === 'developer') {
      total += String(message.content || '').length;
      continue;
    }
    if (typeof message?.content === 'string') total += message.content.length;
    else if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (part && (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text')) {
          total += String(part.text || '').length;
        }
      }
    }
  }
  return total;
}

function isSystem(message) {
  return message?.role === 'system' || message?.role === 'developer';
}

function lastUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

/**
 * @param {Array<Record<string, any>>} duckMessages 已构建的 duck 消息
 * @param {{inputCharLimit?: number, maxPages?: number, filename?: string}} options
 * @returns {Promise<{messages: any[], pdf: {pages: number, textChars: number, bytes: number}, movedMessages: number} | null>}
 */
export async function spillMessagesToPdf(duckMessages, options = {}) {
  const inputCharLimit = Number.isFinite(Number(options.inputCharLimit))
    ? Math.max(1000, Math.trunc(Number(options.inputCharLimit)))
    : DEFAULT_INPUT_CHAR_LIMIT;
  const maxPages = Number.isFinite(Number(options.maxPages))
    ? Math.max(1, Math.trunc(Number(options.maxPages)))
    : DEFAULT_MAX_PAGES;
  const messages = Array.isArray(duckMessages) ? duckMessages : [];
  const totalChars = messageTextChars(messages);
  if (totalChars <= inputCharLimit) return null;

  const keepIndex = lastUserIndex(messages);
  if (keepIndex < 0) return null;
  const history = messages.slice(0, keepIndex).filter((message) => !isSystem(message));
  if (!history.length) return null;
  const keep = messages.slice(keepIndex);
  const systemPrefix = messages.slice(0, keepIndex).filter(isSystem);

  const pdfResult = await createContextPdf({
    messages: history,
    maxPages,
    title: options.filename || 'DuckAI conversation context'
  });
  let toolsFile = null;
  if (options.toolProtocol || (Array.isArray(options.toolNames) && options.toolNames.length)) {
    const toolsPdf = await getOrCreateToolsPdf({
      toolProtocol: options.toolProtocol || '',
      toolNames: options.toolNames || [],
      maxPages: Number(options.toolsMaxPages) || 4
    });
    toolsFile = {
      mimeType: 'application/pdf',
      filename: 'client-tools.pdf',
      b64: toolsPdf.b64 || toolsPdf.buffer.toString('base64'),
      pages: toolsPdf.pages,
      bytes: toolsPdf.bytes || toolsPdf.buffer.length,
      textChars: toolsPdf.textChars,
      text: toolsPdf.text
    };
  }
  const filename = options.filename || 'conversation-context.pdf';
  const file = {
    mimeType: 'application/pdf',
    filename,
    b64: pdfResult.buffer.toString('base64'),
    pages: pdfResult.pages,
    text: history.map((message) => String(message.content || '')).join('\n'),
    textChars: pdfResult.textChars
  };

  const instruction = `\n\n[系统提示] ${PDF_PURPOSE_TEXT.replace(/^PDF 用途说明：/, '')}`;
  const keepWithFile = keep.map((message, index) => {
    if (index !== 0 || message.role !== 'user') return message;
    return {
      ...message,
      content: typeof message.content === 'string' ? message.content + instruction : message.content,
      files: [...(Array.isArray(message.files) ? message.files : []), ...(toolsFile ? [toolsFile] : []), file]
    };
  });
  if (keepWithFile.length === 0 || keepWithFile[0].role !== 'user') {
    keepWithFile.unshift({ role: 'user', content: '（较早的对话已放入附件 PDF，请结合 PDF 回答。）', files: [file] });
  }

  return {
    messages: [...systemPrefix, ...keepWithFile],
    pdf: { pages: pdfResult.pages, textChars: pdfResult.textChars, bytes: pdfResult.buffer.length },
    file,
    toolsFile,
    movedMessages: history.length,
    coveredCount: keepIndex,
    coveredHash: hashConversationPrefix(messages.slice(0, keepIndex))
  };
}

export { PdfCapacityError };
export { createToolsPdf, getOrCreateToolsPdf };
export default { spillMessagesToPdf, messageTextChars, messageTextOf, stripSpillInstruction, sanitizeFileMetadata, stableAutoSessionKey, pdfScopeKey, pdfFileFromState, attachPdfFile, attachManagedPdfFile, inspectManagedDelivery, stripManagedPdfFiles, findManagedPdfFile, withUpstreamArtifactCarrier, hashArtifact, createToolsPdf, getOrCreateToolsPdf, PdfCapacityError };
