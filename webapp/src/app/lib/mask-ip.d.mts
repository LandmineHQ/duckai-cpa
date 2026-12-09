/**
 * `mask-ip.mjs` 的类型声明（实现见同名 .mjs，供 node:test 直接单测）。
 *
 * 前端只需展示脱敏后的文本，因此这里不导出内部辅助函数。
 */

/** 把 IP 变成脱敏展示文本；空值返回 `—`，非 IP 文本返回 `***`。 */
export function maskIp(value: string | null | undefined): string;

export default maskIp;
