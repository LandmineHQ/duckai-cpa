/**
 * v2.66：Chat / Responses 共享的上下文记忆规划。
 *
 * 之前 `chat.js` 与 `responses.js` 各自维护 `pdfSpillPlanned` / `pdfReuse` /
 * `pdfHot` / `reusablePrefix` 的条件组合，任一侧改动都会让工具与长上下文行为分叉。
 * 这里把「是否复用已存 context PDF」「是否移动到 PDF」「能否复用上游前缀」收敛为
 * 纯函数；两个 handler 只负责提供自己的 canonical 输入并消费结果。
 *
 * 注意：本模块不构造 duck 消息、不注入工具协议；这些由 context-assembly.js 统一完成。
 */
import { hashConversationPrefix, inspectManagedDelivery, messageTextChars, messageTextOf } from '../../openai/context-spill.js';
import { buildToolProtocol } from '../../openai/tool-protocol.js';
import { hashToolset } from '../../openai/tool-registry.js';

const DEFAULT_INPUT_CHAR_LIMIT = 20000;

function normalizeLimit(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : DEFAULT_INPUT_CHAR_LIMIT;
}

/**
 * 校验并决定是否复用已持久化的 context PDF。
 *
 * @param {{
 *   storedPdf: object|null,
 *   conversation: any[],
 *   systemPrompt?: string,
 *   inputCharLimit?: number
 * }} input
 * @returns {{reuse: boolean, hot: any[]|null, reason: string}}
 */
export function evaluateStoredContextPdf({ storedPdf, conversation, systemPrompt = '', inputCharLimit } = {}) {
  if (!storedPdf || !storedPdf.pdfB64) {
    return { reuse: false, hot: null, reason: 'no_stored_pdf' };
  }
  const messages = Array.isArray(conversation) ? conversation : [];
  const coveredCount = Number(storedPdf.coveredCount);
  if (!Number.isFinite(coveredCount) || coveredCount < 0 || coveredCount > messages.length) {
    return { reuse: false, hot: null, reason: 'covered_count_out_of_range' };
  }
  const expected = hashConversationPrefix(messages.slice(0, coveredCount));
  if (expected !== storedPdf.coveredHash) {
    return { reuse: false, hot: null, reason: 'covered_hash_mismatch' };
  }
  const hot = messages.slice(coveredCount);
  const limit = normalizeLimit(inputCharLimit);
  if (messageTextChars(hot) + String(systemPrompt || '').length > limit) {
    return { reuse: false, hot: null, reason: 'hot_context_too_large' };
  }
  return { reuse: true, hot, reason: 'covered_prefix_match' };
}

/**
 * 统一的上下文记忆计划。
 *
 * @param {{
 *   conversation: any[],
 *   systemPrompt?: string,
 *   promptChars?: number,
 *   pdfSpillConfig?: object,
 *   storedPdf?: object|null,
 *   compressionPdf?: object|null,
 *   manualCompaction?: object|null,
 *   allowPrefixReuse?: boolean,
 *   kind: 'chat'|'responses'
 * }} input
 * @returns {{
 *   pdfReuse: boolean,
 *   pdfHot: any[]|null,
 *   pdfSpillPlanned: boolean,
 *   storedPdf: object|null,
 *   inputCharLimit: number,
 *   reason: string
 * }}
 */
export function planContextMemory({
  conversation = [],
  systemPrompt = '',
  promptChars = null,
  pdfSpillConfig = {},
  storedPdf = null,
  compressionPdf = null,
  manualCompaction = null,
  allowPrefixReuse = false,
  kind = 'chat'
} = {}) {
  const messages = Array.isArray(conversation) ? conversation : [];
  const inputCharLimit = normalizeLimit(pdfSpillConfig.inputCharLimit);
  const enabled = pdfSpillConfig.enabled !== false;

  // 1) 手动压缩轮次：hot 文本就是压缩后 canonical，PDF 来自刚生成/复用的摘要 PDF。
  if (manualCompaction?.contextPdfState) {
    return {
      pdfReuse: true,
      pdfHot: messages,
      pdfSpillPlanned: false,
      storedPdf: manualCompaction.contextPdfState,
      inputCharLimit,
      reason: 'manual_compaction_pdf'
    };
  }

  // 2) 会话已有压缩摘要：同一 session 继续复用摘要 PDF（hot 即压缩后全部消息）。
  if (compressionPdf) {
    return {
      pdfReuse: true,
      pdfHot: messages,
      pdfSpillPlanned: false,
      storedPdf: compressionPdf,
      inputCharLimit,
      reason: 'compression_pdf'
    };
  }

  // 3) 已存 context PDF：覆盖前缀哈希一致且 hot 文本不超限才复用。
  if (!allowPrefixReuse && enabled && storedPdf) {
    const evaluated = evaluateStoredContextPdf({ storedPdf, conversation: messages, systemPrompt, inputCharLimit });
    if (evaluated.reuse) {
      return {
        pdfReuse: true,
        pdfHot: evaluated.hot,
        pdfSpillPlanned: false,
        storedPdf,
        inputCharLimit,
        reason: evaluated.reason
      };
    }
  }

  // 4) 需要新建 context PDF：文本超过输入上限且确有历史可移动。
  const chars =
    Number.isFinite(Number(promptChars)) && Number(promptChars) >= 0
      ? Number(promptChars)
      : messageTextChars(messages);
  const pdfSpillPlanned =
    !allowPrefixReuse && enabled && messages.length > 1 && chars + String(systemPrompt || '').length > inputCharLimit;

  return {
    pdfReuse: false,
    pdfHot: null,
    pdfSpillPlanned,
    storedPdf: null,
    inputCharLimit,
    reason: pdfSpillPlanned ? 'spill_required' : kind === 'chat' ? 'inline_chat' : 'inline_responses'
  };
}

/**
 * 判别上游快照的工具交付是否与当前工具集一致（恰好一次）。
 *
 * - 有工具：恰一份 client-tools.pdf（且无 inline）或恰好一份完整 inline 协议；
 * - 无工具：不得有工具 PDF，也不得有完整协议。
 * 仅检查标题会误判用户自己粘贴的 `[工具调用协议]`，因此 inline 必须匹配完整协议文本。
 */
export function inspectToolDelivery(messages = [], clientTools = []) {
  const delivery = inspectManagedDelivery(messages);
  const protocolText = Array.isArray(clientTools) && clientTools.length ? buildToolProtocol(clientTools) : '';
  const fullInlineCount = protocolText
    ? (Array.isArray(messages) ? messages : []).filter(
        (message) => message && message.role === 'user' && messageTextOf(message).includes(protocolText)
      ).length
    : 0;
  if (!Array.isArray(clientTools) || clientTools.length === 0) {
    return {
      ok: delivery.toolsPdf === 0 && fullInlineCount === 0,
      mode: 'none',
      toolsPdf: delivery.toolsPdf,
      inlineCount: fullInlineCount,
      protocolText
    };
  }
  const pdfMode = delivery.toolsPdf === 1 && fullInlineCount === 0;
  const inlineMode = delivery.toolsPdf === 0 && fullInlineCount === 1;
  return {
    ok: pdfMode || inlineMode,
    mode: pdfMode ? 'pdf' : inlineMode ? 'inline' : 'invalid',
    toolsPdf: delivery.toolsPdf,
    inlineCount: fullInlineCount,
    protocolText
  };
}

/**
 * 能否精确复用上一轮发给上游的前缀。
 *
 * 只有工具集、system prompt 与上游快照同时匹配时才允许 append；工具渲染器升级
 * 会改变 toolsHash，从而自动触发重建。
 */
export function canReuseUpstreamPrefix({
  previousRecord = null,
  toolsHash = null,
  systemPrompt = '',
  manualCompaction = null,
  stateRepaired = false,
  clientTools = null
} = {}) {
  if (manualCompaction) return { reuse: false, reason: 'manual_compaction' };
  if (stateRepaired) return { reuse: false, reason: 'state_repaired' };
  if (!previousRecord) return { reuse: false, reason: 'no_previous_record' };
  if (!Array.isArray(previousRecord.upstream) || previousRecord.upstream.length === 0) {
    return { reuse: false, reason: 'no_upstream_snapshot' };
  }
  if ((previousRecord.toolsHash || null) !== (toolsHash || null)) {
    return { reuse: false, reason: 'tools_changed' };
  }
  if ((previousRecord.systemPrompt || '') !== (systemPrompt || '')) {
    return { reuse: false, reason: 'system_prompt_changed' };
  }
  // 工具交付完整性：有工具时必须恰好一种交付（PDF 一份或完整 inline 一份）；
  // 无工具时不得残留工具 PDF/协议。不满足则自动 rebuild，不能把旧异常前缀发给上游。
  if (Array.isArray(clientTools)) {
    const delivery = inspectToolDelivery(previousRecord.upstream, clientTools);
    if (!delivery.ok) return { reuse: false, reason: 'tool_delivery_mismatch' };
  }
  return { reuse: true, reason: 'prefix_match' };
}

/** 判别工具集是否发生变化（供 epoch 计算使用）。 */
export function toolsChanged(previousHash, nextHash) {
  const before = previousHash || null;
  const after = nextHash || null;
  if (!before && !after) return false;
  if (!before || !after) return true;
  return before !== after;
}

export { hashToolset };

export default {
  evaluateStoredContextPdf,
  planContextMemory,
  canReuseUpstreamPrefix,
  inspectToolDelivery,
  toolsChanged,
  hashToolset
};
