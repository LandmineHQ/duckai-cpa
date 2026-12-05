/**
 * `/v1/tools/fetch` 的出网地址策略（v2.71）。
 *
 * Fetch 由网关**本地发起**，因此必须自己承担 SSRF 防护：
 *   1. 只允许 http/https，且 URL 不内嵌凭据；
 *   2. 解析主机名的**每一个** A/AAAA 记录，任一落在 loopback / 私有 / 链路本地 /
 *      运营商级 NAT / 组播 / 保留段即拒绝（防 DNS 多记录绕过）；
 *   3. 重定向的每一跳都重新过一遍本策略（见 fetch-document.js），否则 302 到
 *      `http://169.254.169.254/` 就能拿到云元数据。
 *
 * 内网访问默认关闭；`webTools.allowPrivateNetwork=true` 时跳过 DNS 检查
 * （仅用于受控内网部署与离线测试）。
 */
import dns from 'node:dns';
import { OpenAIError } from '../openai/errors.js';

/** 403：目标地址被策略拒绝（与「上游抓取失败」区分开，便于客户端定位）。 */
export function urlForbidden(message, { detail = null } = {}) {
  return new OpenAIError(message, {
    status: 403,
    type: 'permission_error',
    code: 'url_forbidden',
    param: 'url',
    ...(detail ? { detail } : {})
  });
}

function parseIPv4(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** 点分 IPv4 是否属于不可出网的段。 */
export function isPrivateIPv4(address) {
  const octets = parseIPv4(address);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 「本网络」
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local（含云元数据 169.254.169.254）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (octets[2] === 0 || octets[2] === 2)) return true; // 192.0.0.0/24 + 192.0.2.0/24 文档段
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51) return true; // 198.51.100.0/24 文档段
  if (a === 203 && b === 0) return true; // 203.0.113.0/24 文档段
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 运营商级 NAT
  if (a >= 224) return true; // 组播（224/4）+ 保留（240/4）+ 广播
  return false;
}

/** 把 `::ffff:1.2.3.4` 或 `::ffff:0102:0304` 归一成点分 IPv4。 */
function embeddedIPv4(address) {
  const lower = String(address).toLowerCase();
  const dotted = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  // ::1.2.3.4（IPv4-compatible）
  const compat = lower.match(/^::(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (compat) return compat[1];
  return null;
}

/**
 * 解出 6to4 / NAT64 里嵌入的 IPv4（只处理可无歧义还原的前缀）。
 *
 *  2002:AABB:CCDD::/48  →  AABB:CCDD 即 IPv4（6to4，RFC 3056）
 *  64:ff9b::AABB:CCDD  →  IPv4（NAT64 well-known prefix，RFC 6052）
 *
 * 其余过渡机制（Teredo 2001::/32 等）不做推断：它们的嵌入位置带位翻转，
 * 猜错会把公网地址误判成内网，反而造成误杀。
 */
function embeddedTransitionIPv4(address) {
  const toDotted = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/.exec(address);
  if (sixToFour) return toDotted(parseInt(sixToFour[1], 16), parseInt(sixToFour[2], 16));
  const nat64 = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (nat64) return toDotted(parseInt(nat64[1], 16), parseInt(nat64[2], 16));
  return null;
}

/** IPv6 地址是否属于不可出网的段。 */
export function isPrivateIPv6(address) {
  const lower = String(address).toLowerCase().split('%')[0]; // 去掉 zone id
  const mapped = embeddedIPv4(lower);
  if (mapped) return isPrivateIPv4(mapped);
  // 6to4（2002::/16）与 NAT64 well-known prefix（64:ff9b::/96）内嵌 IPv4，
  // 不解码就会成为绕过入口（如 64:ff9b::a9fe:a9fe → 169.254.169.254）。
  const v4 = embeddedTransitionIPv4(lower);
  if (v4) return isPrivateIPv4(v4);
  if (lower === '::' || lower === '::1') return true;
  // 展开首组，判断 fc00::/7 与 fe80::/10 与 ff00::/8
  const firstGroup = lower.split(':').find((group) => group.length > 0);
  if (!firstGroup) return true; // 全零压缩成 :: 的其它写法
  const prefix = parseInt(firstGroup.padEnd(4, '0').slice(0, 4), 16);
  if (!Number.isFinite(prefix)) return false;
  if ((prefix & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((prefix & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((prefix & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if ((prefix & 0xffc0) === 0xfec0) return true; // site-local（已废弃但仍不应出网）
  return false;
}

/** @param {string} address */
export function isPrivateAddress(address) {
  const value = String(address || '').trim();
  if (!value) return true;
  if (parseIPv4(value)) return isPrivateIPv4(value);
  return isPrivateIPv6(value);
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'broadcasthost']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function assertHostnameLiterallyAllowed(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) throw urlForbidden('URL 缺少主机名');
  if (BLOCKED_HOSTNAMES.has(host)) {
    throw urlForbidden(`拒绝抓取本机或内网地址：${host}`);
  }
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw urlForbidden(`拒绝抓取本地/内网域名：${host}`);
  }
  // URL 里的 IPv6 字面量带方括号
  const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (parseIPv4(literal) || literal.includes(':')) {
    if (isPrivateAddress(literal)) throw urlForbidden(`拒绝抓取本机或内网地址：${literal}`);
  }
}

/**
 * 校验一个待抓取 URL 是否允许出网。
 *
 * @param {string | URL} target
 * @param {{ allowPrivateNetwork?: boolean, lookup?: Function }} [options]
 * @returns {Promise<URL>} 规范化后的 URL（hash 已去掉）
 */
export async function assertUrlAllowed(target, options = {}) {
  let parsed;
  try {
    parsed = target instanceof URL ? new URL(target.href) : new URL(String(target));
  } catch {
    throw urlForbidden('URL 不是合法的绝对地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw urlForbidden('只支持 http:// 或 https:// 地址');
  }
  if (parsed.username || parsed.password) {
    throw urlForbidden('URL 不能内嵌用户名或密码');
  }
  parsed.hash = '';

  if (options.allowPrivateNetwork === true) return parsed;

  assertHostnameLiterallyAllowed(parsed.hostname);

  const bareHost = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  // IP 字面量不需要 DNS；上面已经判断过。
  if (parseIPv4(bareHost) || bareHost.includes(':')) return parsed;

  const lookup = options.lookup || dns.promises.lookup;
  let addresses;
  try {
    addresses = await lookup(bareHost, { all: true, verbatim: true });
  } catch (error) {
    throw urlForbidden(`无法解析主机名 ${bareHost}`, { detail: error?.code || null });
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (!list.length) throw urlForbidden(`无法解析主机名 ${bareHost}`);
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry : entry?.address;
    if (isPrivateAddress(address)) {
      throw urlForbidden(`拒绝抓取内网地址：${bareHost} → ${address}`);
    }
  }
  return parsed;
}

export default { assertUrlAllowed, isPrivateAddress, isPrivateIPv4, isPrivateIPv6, urlForbidden };
