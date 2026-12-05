/**
 * v2.66：客户端工具集注册表（内容寻址 + 跨轮继承）。
 *
 * 目标（解决 tools 偶发丢失）：
 *   - 工具定义只在本请求显式提供 `tools` 时替换；`tools === undefined` 继承上一轮，
 *     `tools: []` 显式清空。
 *   - 工具集按内容哈希持久化（`toolsets` 表），重启后仍能恢复完整定义与协议，
 *     不再只保存一个无法还原定义的 `tools_hash`。
 *   - 哈希使用稳定键序序列化 + 渲染器版本，避免对象键序变化制造无意义的新 epoch。
 *   - 协议文本不再静默截断；超过明确上限直接 413，绝不发送部分工具。
 *
 * 边界：这里只处理 OpenAI `type:"function"` 的客户端工具；`web_search` /
 * `image_generation` 等内置工具仍由 `src/openai/models.js#parseTools` 与
 * `resolveToolFlags` 处理。
 */
import crypto from 'node:crypto';
import { OpenAIError, badRequest, conflict } from './errors.js';
import { MAX_TOOL_DEFINITIONS, normalizeToolDefinitions } from './tool-protocol.js';

/** 协议/Pdf 渲染器版本；改变协议排版时必须递增，以便旧前缀自动重建。 */
export const TOOLSET_RENDERER_VERSION = 'toolset-v3';

/** 完整工具协议上限（字符）。低于 4MB HTTP body 限制，且远大于正常客户端工具集。 */
export const MAX_TOOLSET_PROTOCOL_CHARS = 1024 * 1024;

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const MAX_TOOL_DESCRIPTION_CHARS = 2000;

const LEGACY_EMPTY_TOOLSET_HASH = crypto.createHash('sha1').update(JSON.stringify([])).digest('hex');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 递归稳定键序：同一语义的 JSON 对象不同键序也得到同一哈希。 */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

/**
 * 工具集哈希：包含协议渲染器版本，渲染器升级会自然触发新前缀/新 epoch。
 * 前缀 `t1-` 与旧版裸 SHA-1 明确区分。
 */
export function hashToolset(tools = []) {
  const canonical = (Array.isArray(tools) ? tools : []).map((tool) => ({
    name: tool.name,
    description: tool.description || '',
    parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} }
  }));
  return `t1-${sha256(stableJson({ renderer: TOOLSET_RENDERER_VERSION, tools: canonical }))}`;
}

export function emptyToolsetHash() {
  return hashToolset([]);
}

export function isLegacyEmptyToolsetHash(hash) {
  return typeof hash === 'string' && hash === LEGACY_EMPTY_TOOLSET_HASH;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 严格校验并归一化请求里的客户端工具定义。
 * 任何会导致“工具静默消失/被改写”的输入都直接报错，而不是继续。
 */
export function normalizeRequestedTools(rawTools, { param = 'tools' } = {}) {
  if (rawTools === undefined) return [];
  if (!Array.isArray(rawTools)) {
    throw badRequest(`"${param}" must be an array`, param, 'invalid_tools');
  }
  let functionCount = 0;
  const functionNames = new Set();
  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw badRequest(`Each entry of "${param}" must be an object`, param, 'invalid_tools');
    }
    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    if (type !== 'function') continue; // 内置工具交给 resolveToolFlags
    functionCount += 1;
    const fn = isPlainObject(raw.function) ? raw.function : raw;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) {
      throw badRequest(`Each client function tool needs a non-empty "name" (${param})`, param, 'invalid_tools');
    }
    if (!TOOL_NAME_RE.test(name)) {
      throw badRequest(
        `Tool name "${name}" is invalid; use 1-64 characters from [a-zA-Z0-9_-] (${param})`,
        param,
        'invalid_tools'
      );
    }
    if (functionNames.has(name)) {
      throw badRequest(`Duplicate client function tool name "${name}" (${param})`, param, 'invalid_tools');
    }
    functionNames.add(name);
    if (fn.description !== undefined && typeof fn.description !== 'string') {
      throw badRequest(`Tool "${name}" has a non-string description`, param, 'invalid_tools');
    }
    if (typeof fn.description === 'string' && fn.description.length > MAX_TOOL_DESCRIPTION_CHARS) {
      throw badRequest(
        `Tool "${name}" description is too long (${fn.description.length} chars, limit ${MAX_TOOL_DESCRIPTION_CHARS})`,
        param,
        'invalid_tools'
      );
    }
    if (fn.parameters !== undefined && fn.parameters !== null && !isPlainObject(fn.parameters)) {
      throw badRequest(`Tool "${name}" has a non-object parameters schema`, param, 'invalid_tools');
    }
    if (fn.input_schema !== undefined && fn.input_schema !== null && !isPlainObject(fn.input_schema)) {
      throw badRequest(`Tool "${name}" has a non-object input_schema`, param, 'invalid_tools');
    }
    try {
      JSON.stringify(fn.parameters ?? fn.input_schema ?? {});
    } catch (error) {
      throw badRequest(`Tool "${name}" schema is not JSON-serializable: ${error.message}`, param, 'invalid_tools');
    }
  }
  if (functionCount > MAX_TOOL_DEFINITIONS) {
    throw badRequest(
      `Too many client function tools (${functionCount}); maximum is ${MAX_TOOL_DEFINITIONS}`,
      param,
      'invalid_tools'
    );
  }
  return normalizeToolDefinitions(rawTools);
}

/**
 * 严格校验从 `toolsets` 表恢复的定义。
 *
 * v2.66：存储记录不是可信输入 —— 旧行错配、手工修改或渲染器升级都可能让记录里的
 * 定义与 `previousToolsHash` 不再对应。此时必须按“定义不可恢复”返回 409，
 * 绝不能把另一套工具静默当成客户端工具发给上游。
 *
 * @param {object|null} record
 * @param {string} expectedHash
 * @returns {Array<{name:string, description:string, parameters:object}>|null}
 */
function toolsFromStoredRecord(record, expectedHash) {
  if (!record || !Array.isArray(record.tools)) return null;
  if (typeof record.toolsHash === 'string' && record.toolsHash && record.toolsHash !== expectedHash) return null;
  let tools;
  try {
    // 存储的是 CanonicalTool（无 type 字段）；包成 Responses 形状后复用同一套严格校验
    // （名称字符集、重复名、描述长度、schema 为对象、可 JSON 序列化）。
    tools = normalizeRequestedTools(
      record.tools.map((tool) => ({ type: 'function', ...(tool && typeof tool === 'object' ? tool : {}) })),
      { param: 'tools' }
    );
  } catch {
    return null;
  }
  if (!tools.length) return null;
  if (hashToolset(tools) !== expectedHash) return null;
  return tools;
}

/**
 * 解析本轮真正生效的工具集。
 *
 * @param {{
 *   rawTools: any,
 *   toolsProvided?: boolean,
 *   enabled?: boolean,
 *   previousToolsHash?: string|null,
 *   lookupToolset?: ((hash:string)=>Promise<object|null>)|null,
 *   param?: string
 * }} input
 * @returns {Promise<{
 *   tools: Array<object>,
 *   toolsHash: string,
 *   source: 'request'|'inherited'|'none'|'disabled'|'legacy-empty',
 *   storedPdf: object|null
 * }>}
 */
export async function resolveEffectiveToolset({
  rawTools,
  toolsProvided = rawTools !== undefined,
  enabled = true,
  previousToolsHash = null,
  lookupToolset = null,
  param = 'tools'
} = {}) {
  if (!enabled) {
    return {
      tools: [],
      toolsHash: emptyToolsetHash(),
      source: 'disabled',
      storedPdf: null
    };
  }

  if (toolsProvided) {
    const tools = normalizeRequestedTools(rawTools, { param });
    const toolsHash = hashToolset(tools);
    let storedPdf = null;
    if (typeof lookupToolset === 'function') {
      const record = await lookupToolset(toolsHash).catch(() => null);
      if (record?.pdfB64) {
        storedPdf = {
          pdfB64: record.pdfB64,
          pages: record.pages ?? null,
          bytes: record.bytes ?? null,
          layout: record.pdfLayout || null,
          toolsetHash: toolsHash
        };
      }
    }
    return { tools, toolsHash, source: 'request', storedPdf };
  }

  if (!previousToolsHash) {
    return { tools: [], toolsHash: emptyToolsetHash(), source: 'none', storedPdf: null };
  }

  // 空集是确定值：上一轮本来就没有客户端工具，无需查库、也不该触发 409。
  if (previousToolsHash === emptyToolsetHash() || isLegacyEmptyToolsetHash(previousToolsHash)) {
    return { tools: [], toolsHash: emptyToolsetHash(), source: 'none', storedPdf: null };
  }

  if (typeof lookupToolset !== 'function') {
    throw conflict(
      'This session previously used client tools, but tool definitions are unavailable. Resend "tools" or start a new session.',
      'session_tools_unavailable'
    );
  }
  const record = await lookupToolset(previousToolsHash);
  const tools = toolsFromStoredRecord(record, previousToolsHash);
  if (!tools) {
    throw conflict(
      'This session previously used client tools, but the stored tool definitions are missing or invalid. Resend "tools" or start a new session.',
      'session_tools_unavailable'
    );
  }
  const toolsHash = hashToolset(tools);
  return {
    tools,
    toolsHash,
    source: 'inherited',
    storedPdf:
      record?.pdfB64
        ? {
            pdfB64: record.pdfB64,
            pages: record.pages ?? null,
            bytes: record.bytes ?? null,
            layout: record.pdfLayout || null,
            toolsetHash: record.toolsHash || previousToolsHash
          }
        : null
  };
}

/** 供日志/管理接口使用的脱敏摘要。 */
export function describeToolset(toolset) {
  if (!toolset) return null;
  return {
    hash: toolset.toolsHash || null,
    source: toolset.source || null,
    count: Array.isArray(toolset.tools) ? toolset.tools.length : 0,
    names: Array.isArray(toolset.tools) ? toolset.tools.map((tool) => tool.name) : []
  };
}

/** 413 构造器，供协议构造方复用。 */
export function toolsSchemaTooLarge({ chars, limit, param = 'tools' } = {}) {
  return new OpenAIError(
    `Client tools protocol is too large (${chars} chars, limit ${limit}). Reduce tool descriptions/schemas.`,
    {
      status: 413,
      type: 'invalid_request_error',
      code: 'tools_schema_too_large',
      param
    }
  );
}

export default {
  TOOLSET_RENDERER_VERSION,
  MAX_TOOLSET_PROTOCOL_CHARS,
  stableJson,
  hashToolset,
  emptyToolsetHash,
  isLegacyEmptyToolsetHash,
  normalizeRequestedTools,
  resolveEffectiveToolset,
  describeToolset,
  toolsSchemaTooLarge
};
