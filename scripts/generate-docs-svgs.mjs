#!/usr/bin/env node
/**
 * Documentation SVG generator (zero dependencies).
 *
 * Renders the hero + feature figures used by README.md (English) and the
 * VitePress site (Chinese) as pure static SVG:
 *
 *   5 diagrams × 2 themes (light / dark) × 2 locales (en / zh) = 20 files
 *
 *   en → docs/assets/svg/<name>-<theme>.svg        (README, <picture> dark mode)
 *   zh → docs-site/public/assets/svg/<name>-<theme>.svg  (ThemedSvg component)
 *
 * Design rules (why the code looks like this):
 *   - No <script>, <foreignObject>, @import or web fonts: GitHub sanitises
 *     README SVGs and VitePress serves them as <img>, so anything that needs
 *     scripting or an external font would silently break.
 *   - No <style> blocks either: every colour is a presentation attribute, so
 *     the figure keeps its palette even when an embedder strips styles.
 *   - All glyph widths are estimated before a pill/card is sized, and `text()`
 *     refuses to draw a string wider than the space reserved for it. Layout
 *     regressions therefore fail the build instead of shipping clipped text.
 *   - Font stacks stay cross-platform; CJK strings are measured at 1.0em so the
 *     same coordinates work on Windows, macOS and Linux.
 *
 * Usage: node scripts/generate-docs-svgs.mjs [--check]
 *   --check  validate existing output instead of writing (well-formed + no
 *            forbidden elements). Implied by CI use.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')

const OUT_DIRS = {
  en: path.join(ROOT, 'docs', 'assets', 'svg'),
  zh: path.join(ROOT, 'docs-site', 'public', 'assets', 'svg')
}

const FONT_SANS =
  "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"
const FONT_MONO =
  "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Courier New', monospace"

/* ------------------------------------------------------------------ *
 * Palette — mirrors docs-site/.vitepress/theme/custom.css and webapp/src/index.css
 * ------------------------------------------------------------------ */

const PALETTES = {
  light: {
    canvasFrom: '#fffaf5',
    canvasTo: '#fdf4ea',
    grid: '#d8c5b6',
    surface: '#ffffff',
    surfaceSoft: '#fdf7f1',
    surfaceMuted: '#f5ede4',
    border: '#e8d8cc',
    borderStrong: '#d9c5b4',
    text: '#241a14',
    textSecondary: '#5f4f43',
    textMuted: '#8c7b6e',
    brand: '#f97316',
    brandDark: '#ea580c',
    brandSoft: '#fff1e6',
    brandBorder: '#fdba74',
    green: '#16a34a',
    greenSoft: '#eafaf0',
    greenBorder: '#bbf7d0',
    amber: '#d97706',
    amberSoft: '#fef6e6',
    amberBorder: '#fde68a',
    blue: '#0284c7',
    blueSoft: '#edf7fd',
    blueBorder: '#bae6fd',
    shadowColor: '#241a14',
    shadowOpacity: '0.14',
    glowOpacity: '0.20',
    dotOpacity: '0.30'
  },
  dark: {
    canvasFrom: '#14100d',
    canvasTo: '#1a1511',
    grid: '#4a3a2f',
    surface: '#1f1915',
    surfaceSoft: '#261f1a',
    surfaceMuted: '#2e251f',
    border: '#3a2d24',
    borderStrong: '#4d3c30',
    text: '#f6eee7',
    textSecondary: '#c5b6aa',
    textMuted: '#948477',
    brand: '#fb923c',
    brandDark: '#f97316',
    brandSoft: '#332116',
    brandBorder: '#7c3e16',
    green: '#4ade80',
    greenSoft: '#15291e',
    greenBorder: '#1f4a32',
    amber: '#fbbf24',
    amberSoft: '#2c2213',
    amberBorder: '#5c4319',
    blue: '#38bdf8',
    blueSoft: '#132634',
    blueBorder: '#1d4661',
    shadowColor: '#000000',
    shadowOpacity: '0.55',
    glowOpacity: '0.22',
    dotOpacity: '0.26'
  }
}

/* ------------------------------------------------------------------ *
 * Text measurement / escaping
 * ------------------------------------------------------------------ */

const esc = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const n = (value) => {
  const rounded = Math.round(Number(value) * 100) / 100
  return String(rounded)
}

const isWide = (code) =>
  (code >= 0x1100 && code <= 0x115f) ||
  (code >= 0x2e80 && code <= 0xa4cf) ||
  (code >= 0xac00 && code <= 0xd7a3) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0xfe30 && code <= 0xfe4f) ||
  (code >= 0xff00 && code <= 0xff60) ||
  (code >= 0xffe0 && code <= 0xffe6)

/** Conservative advance-width estimate, no canvas required. */
export function measure(text, size, mono = false) {
  let width = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)
    if (isWide(code)) width += size
    else if (mono) width += size * 0.62
    else if (ch === ' ') width += size * 0.32
    else if (ch === '·') width += size * 0.34
    else if (/[A-Z]/.test(ch)) width += size * 0.72
    else if (/[mwMW]/.test(ch)) width += size * 0.88
    else if (/[iIljtf.,:;'!|]/.test(ch)) width += size * 0.34
    else if (/[[\](){}]/.test(ch)) width += size * 0.42
    else width += size * 0.58
  }
  // Safety margin: per-glyph tables under-estimate some faces by up to ~7 %, so
  // reservations are padded instead of being tuned to one font build.
  return width * 1.08 + 1
}

const WARNINGS = []

/** Guarantee a string fits the space reserved for it. */
function fit(text, size, mono, max, where) {
  const width = measure(text, size, mono)
  // Sub-pixel slack: `max` is derived from rounded geometry, and the estimate
  // already carries a safety margin, so a fractional overshoot is not real.
  if (width > max + 1) {
    throw new Error(
      `text overflow at ${where}: "${text}" needs ${width.toFixed(1)}px, only ${max.toFixed(1)}px available ` +
        `(${size}px ${mono ? 'mono' : 'sans'})`
    )
  }
  return width
}

/* ------------------------------------------------------------------ *
 * Icons — Lucide-compatible 24×24 stroke geometry
 * ------------------------------------------------------------------ */

const ICONS = {
  globe:
    '<path d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Z"/><path d="M2.8 12h18.4"/><path d="M12 2.5c2.4 2.5 3.8 5.9 3.8 9.5S14.4 19 12 21.5c-2.4-2.5-3.8-5.9-3.8-9.5S9.6 5 12 2.5Z"/>',
  image:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.6"/><path d="M3.5 16.2l4.6-4.6 3.4 3.4 3-3 5 5"/><circle cx="8.8" cy="9.2" r="1.4"/>',
  send: '<path d="M12 19.4V5"/><path d="M5.9 11.1L12 5l6.1 6.1"/>',
  chevron: '<path d="M7 10l5 5 5-5"/>',
  terminal:
    '<rect x="3.5" y="5" width="17" height="14" rx="2.6"/><path d="M7.6 10.2l2.4 2-2.4 2"/><path d="M13 14.2h3.6"/>',
  sparkles:
    '<path d="M12 3.5l1.7 4.6 4.6 1.7-4.6 1.7L12 16.1l-1.7-4.6L5.7 9.8l4.6-1.7z"/><path d="M18.4 15.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z"/>',
  monitor:
    '<rect x="3.5" y="5" width="17" height="12" rx="2.2"/><path d="M9 21h6"/><path d="M12 17v4"/>',
  file: '<path d="M7 3.5h6.2L18 8.3V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M13 3.5V8.6h4.7"/><path d="M9.2 12.6h5.6"/><path d="M9.2 16.2h4"/>',
  lock: '<rect x="5.5" y="10.5" width="13" height="10" rx="2.3"/><path d="M8.6 10.5V8a3.4 3.4 0 0 1 6.8 0v2.5"/><path d="M12 14.6v2.2"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.5-5.8"/><path d="M20.5 4.2v5.4h-5.4"/>',
  eyeoff:
    '<path d="M3.5 3.5l17 17"/><path d="M10.7 6.3A9.6 9.6 0 0 1 12 6.2c5 0 9 4.3 9 5.8 0 .8-.9 2.4-2.5 3.7"/><path d="M6.2 8.4C4.3 9.6 3 11.2 3 12c0 1.5 4 5.8 9 5.8 1.4 0 2.7-.4 3.8-1"/><path d="M9.6 9.7a3.4 3.4 0 0 0 4.7 4.7"/>',
  database:
    '<ellipse cx="12" cy="6.2" rx="7.6" ry="2.9"/><path d="M4.4 6.2v11.6c0 1.6 3.4 2.9 7.6 2.9s7.6-1.3 7.6-2.9V6.2"/><path d="M4.4 12c0 1.6 3.4 2.9 7.6 2.9s7.6-1.3 7.6-2.9"/>',
  layers:
    '<path d="M12 3.6l8.4 4.3-8.4 4.3-8.4-4.3z"/><path d="M3.6 12.4L12 16.7l8.4-4.3"/><path d="M3.6 16.4L12 20.7l8.4-4.3"/>',
  route: '<path d="M5.5 4.5v7.3a3.5 3.5 0 0 0 3.5 3.5h9.5"/><path d="M15.4 12l3.4 3.3-3.4 3.3"/>',
  shield:
    '<path d="M12 3.2l7.2 2.9v5.6c0 4.6-3 7.7-7.2 9.1-4.2-1.4-7.2-4.5-7.2-9.1V6.1z"/>',
  check: '<path d="M5.2 12.6l4.4 4.4L18.8 7.2"/>',
  clock: '<circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3.1 2"/>',
  plus: '<path d="M12 5.5v13"/><path d="M5.5 12h13"/>',
  arrowright: '<path d="M4.5 12h15"/><path d="M13.6 6.1L19.5 12l-5.9 5.9"/>',
  sliders:
    '<path d="M4 7.5h7.4"/><path d="M16.6 7.5H20"/><path d="M4 16.5h3.4"/><path d="M12.6 16.5H20"/><circle cx="13.9" cy="7.5" r="2.1"/><circle cx="9.9" cy="16.5" r="2.1"/>',
  history: '<path d="M4 6.5h16"/><path d="M4 12h16"/><path d="M4 17.5h9.5"/>',
  key: '<circle cx="8.4" cy="8.4" r="3.8"/><path d="M11.2 11.2l8.3 8.3"/><path d="M16.9 16.9l2-2"/>',
  wallet:
    '<rect x="3.5" y="6.5" width="17" height="12" rx="2.4"/><path d="M3.5 10.6h17"/><path d="M16.2 15h1.7"/>',
  apps: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>'
}

function iconMark(name, x, y, size, color, strokeWidth = 1.7) {
  const inner = ICONS[name]
  if (!inner) throw new Error(`unknown icon: ${name}`)
  const scale = size / 24
  const compensated = strokeWidth / scale
  return (
    `<g transform="translate(${n(x)} ${n(y)}) scale(${n(scale)})" fill="none" stroke="${color}" ` +
    `stroke-width="${n(compensated)}" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`
  )
}

/** Brand duck mark (same geometry as docs-site/public/logo.svg). */
function duckMark(x, y, size, t) {
  const scale = size / 64
  return (
    `<g transform="translate(${n(x)} ${n(y)}) scale(${n(scale)})">` +
    `<rect width="64" height="64" rx="18" fill="${t.brand}"/>` +
    `<path d="M20 27c0-8.284 6.716-15 15-15 7.18 0 13.166 5.046 14.66 11.78L53 25.5c1.94 1.223 1.94 4.06 0 5.283l-3.34 2.106C48.83 39.748 42.9 45 36 45H20V27Z" fill="#FFF7ED"/>` +
    `<circle cx="41.5" cy="27.5" r="2.5" fill="#1C1917"/>` +
    `<path d="M20 37h16c2.761 0 5 2.239 5 5s-2.239 5-5 5H20V37Z" fill="#FED7AA"/>` +
    `<path d="M17 32h10c2.209 0 4 1.791 4 4v8c0 2.209-1.791 4-4 4H17V32Z" fill="#FDBA74"/>` +
    `<path d="M20 32c0-2.209 1.791-4 4-4h6v8H20v-4Z" fill="#F97316"/>` +
    `</g>`
  )
}

/* ------------------------------------------------------------------ *
 * Primitives
 * ------------------------------------------------------------------ */

function box(x, y, w, h, radius, fill, stroke, extra = '') {
  return `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${n(radius)}" fill="${fill}"${
    stroke ? ` stroke="${stroke}" stroke-width="1"` : ''
  }${extra ? ` ${extra}` : ''}/>`
}

function hairline(x1, y1, x2, y2, color, extra = '') {
  // Accepts either orientation: a horizontal-only implementation silently
  // degenerates to a zero-length path when asked for a vertical rule.
  const d = y1 === y2 ? `M${n(x1)} ${n(y1)}H${n(x2)}` : `M${n(x1)} ${n(y1)}V${n(y2)}`
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="1"${extra ? ` ${extra}` : ''}/>`
}

function text(x, y, value, options = {}) {
  const {
    size = 12,
    weight = 500,
    fill = '#000',
    anchor = 'start',
    mono = false,
    tracking = 0,
    opacity = 1,
    max = null,
    where = 'text'
  } = options
  if (max !== null) fit(value, size, mono, max, where)
  return (
    `<text x="${n(x)}" y="${n(y)}" font-family="${mono ? FONT_MONO : FONT_SANS}" font-size="${size}" ` +
    `font-weight="${weight}"${tracking ? ` letter-spacing="${tracking}"` : ''} fill="${fill}" ` +
    `text-anchor="${anchor}"${opacity !== 1 ? ` opacity="${opacity}"` : ''}>${esc(value)}</text>`
  )
}

function toneOf(t, name) {
  switch (name) {
    case 'brand':
      return { fill: t.brandSoft, stroke: t.brandBorder, color: t.brand }
    case 'green':
      return { fill: t.greenSoft, stroke: t.greenBorder, color: t.green }
    case 'amber':
      return { fill: t.amberSoft, stroke: t.amberBorder, color: t.amber }
    case 'blue':
      return { fill: t.blueSoft, stroke: t.blueBorder, color: t.blue }
    case 'surface':
      return { fill: t.surfaceSoft, stroke: t.border, color: t.textSecondary }
    case 'plain':
    default:
      return { fill: t.surfaceSoft, stroke: t.border, color: t.textSecondary }
  }
}

/**
 * Rounded pill with optional leading icon or status dot.
 * Width is derived from the measured label, so callers never hand-tune it.
 */
function chip(options) {
  const {
    t,
    label,
    size = 10,
    mono = false,
    weight = 600,
    tone = 'plain',
    icon = null,
    dot = false,
    h = 24,
    y = 0,
    padX = 10,
    padRight = null,
    dash = false,
    minW = 0,
    iconSize = null,
    where = 'chip'
  } = options
  const colors = toneOf(t, tone)
  const glyph = iconSize ?? size + 2
  const leading = icon ? glyph + 6 : dot ? 12 : 0
  const labelWidth = measure(label, size, mono)
  const width = Math.max(minW, Math.ceil(padX + leading + labelWidth + (padRight ?? padX)))
  const x = options.anchorRight != null ? options.anchorRight - width : options.x
  const radius = h / 2
  const parts = [
    box(x, y, width, h, radius, colors.fill, colors.stroke, dash ? 'stroke-dasharray="4 3"' : '')
  ]
  if (icon) parts.push(iconMark(icon, x + padX, y + (h - glyph) / 2, glyph, colors.color))
  if (dot) {
    parts.push(`<circle cx="${n(x + padX + 3)}" cy="${n(y + h / 2)}" r="3" fill="${colors.color}"/>`)
  }
  const textX = x + padX + leading
  const maxLabel = width - padX - leading - (padRight ?? padX)
  parts.push(
    text(textX, y + h / 2 + size * 0.36, label, {
      size,
      mono,
      weight,
      fill: colors.color,
      max: maxLabel,
      where
    })
  )
  return { svg: parts.join(''), x, y, w: width, h }
}

/* ------------------------------------------------------------------ *
 * Locale copy
 * ------------------------------------------------------------------ */

const COPY = {
  en: {
    brandTag: 'OpenAI-compatible gateway for Duck.ai',
    badgeA: 'SSE STREAM',
    badgeB: 'SELF-HOSTED',
    clients: [
      { title: 'OpenAI SDK', sub: 'chat · responses', icon: 'terminal' },
      { title: 'Agents & CLI', sub: 'tools · streaming', icon: 'sparkles' },
      { title: 'Desktop Apps', sub: 'Chatbox · Cherry', icon: 'monitor' }
    ],
    model: 'gpt-6-luna',
    modelsHint: '+9 models',
    sse: 'SSE Live',
    userMsg: 'Summarize this repo and generate a cover image.',
    placeholder: 'Ask anything, or attach a file…',
    attach: 'context.pdf',
    webSearch: 'Web Search',
    imageGen: 'Image',
    send: 'Send',
    engines: [
      { title: 'Identity Pool', sub: 'free · paid · cooldown' },
      { title: 'Session & PDF', sub: 'byte-stable prefix' },
      { title: 'Native Protocol', sub: 'challenge · SSE · tools' }
    ],
    upstream: 'duck.ai',
    upstreamSub: '/duckchat/v1',
    strip: ['OpenAI-compatible API', 'Dual-pool routing', 'Client tools + PDF', 'SQLite · Admin console'],
    stripIcons: ['terminal', 'layers', 'file', 'database'],
    footer: {
      bridge: 'stream + non-stream · usage chunks · annotations[].url_citation',
      identity: 'per-identity RPS=1 · binding TTL 7d · cooldown 1440m · 429 when all cool',
      session: 'byte-stable prefix · epoch isolation · 413 instead of silent truncation',
      admin: 'overview · playground · identities · subscriptions · history · logs · proxy · keys'
    }
  },
  zh: {
    brandTag: 'Duck.ai 的 OpenAI 兼容网关',
    badgeA: 'SSE STREAM',
    badgeB: 'SELF-HOSTED',
    clients: [
      { title: 'OpenAI SDK', sub: 'chat · responses', icon: 'terminal' },
      { title: 'Agent 与 CLI', sub: 'tools · 流式', icon: 'sparkles' },
      { title: '桌面客户端', sub: 'Chatbox · Cherry', icon: 'monitor' }
    ],
    model: 'gpt-6-luna',
    modelsHint: '+9 个模型',
    sse: 'SSE 流式',
    userMsg: '总结这个仓库，并生成一张封面图。',
    placeholder: '输入任意问题，或添加附件…',
    attach: 'context.pdf',
    webSearch: '联网搜索',
    imageGen: '生图',
    send: '发送',
    engines: [
      { title: '多身份池与订阅', sub: '免费 · 付费 · 冷却' },
      { title: '会话与双 PDF', sub: '前缀逐字节稳定' },
      { title: '原生协议层', sub: '挑战 · SSE · 续传' }
    ],
    upstream: 'duck.ai',
    upstreamSub: '/duckchat/v1',
    strip: ['OpenAI 兼容 API', '双池身份路由', '客户端工具与 PDF', 'SQLite · 管理控制台'],
    stripIcons: ['terminal', 'layers', 'file', 'database'],
    footer: {
      bridge: '流式 + 非流式 · usage 帧 · annotations[].url_citation',
      identity: '每身份 RPS=1 · 绑定 TTL 7 天 · 冷却 1440 分钟 · 全部冷却返回 429',
      session: '前缀逐字节稳定 · Epoch 隔离 · 超限显式 413，不静默丢内容',
      admin: '概览 · 连接测试 · 身份池 · 订阅 · 历史 · 日志 · 代理 · 模型 · Key'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Defs
 * ------------------------------------------------------------------ */

function defs(t) {
  return `<defs>
  <linearGradient id="canvas" x1="0" y1="0" x2="0.35" y2="1">
    <stop offset="0" stop-color="${t.canvasFrom}"/>
    <stop offset="1" stop-color="${t.canvasTo}"/>
  </linearGradient>
  <radialGradient id="glow" cx="50%" cy="50%" r="50%">
    <stop offset="0" stop-color="${t.brand}" stop-opacity="${t.glowOpacity}"/>
    <stop offset="0.55" stop-color="${t.brand}" stop-opacity="${Number(t.glowOpacity) / 3}"/>
    <stop offset="1" stop-color="${t.brand}" stop-opacity="0"/>
  </radialGradient>
  <pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse">
    <circle cx="2" cy="2" r="1.05" fill="${t.grid}" fill-opacity="${t.dotOpacity}"/>
  </pattern>
  <linearGradient id="sendFill" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="${t.brand}"/>
    <stop offset="1" stop-color="${t.brandDark}"/>
  </linearGradient>
  <filter id="softShadow" x="-12%" y="-12%" width="124%" height="130%">
    <feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="${t.shadowColor}" flood-opacity="${t.shadowOpacity}"/>
  </filter>
  <marker id="arrowBrand" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="5.4" markerHeight="5.4" orient="auto-start-reverse">
    <path d="M1.6 1.6L8.4 5l-6.8 3.4" fill="none" stroke="${t.brand}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
  </marker>
  <marker id="arrowMuted" viewBox="0 0 10 10" refX="8.6" refY="5" markerWidth="4.8" markerHeight="4.8" orient="auto-start-reverse">
    <path d="M1.8 1.8L8.2 5l-6.4 3.2" fill="none" stroke="${t.borderStrong}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  </marker>
</defs>`
}

/* ------------------------------------------------------------------ *
 * Figure 1 — hero-gateway (1200 × 520)
 * ------------------------------------------------------------------ */

function heroGateway(t, L) {
  const W = 1200
  const H = 520
  const out = []

  out.push(`<rect width="${W}" height="${H}" fill="url(#canvas)"/>`)
  out.push(`<rect width="${W}" height="${H}" fill="url(#dots)"/>`)
  out.push(`<ellipse cx="608" cy="252" rx="330" ry="205" fill="url(#glow)"/>`)

  /* header */
  out.push(duckMark(36, 22, 26, t))
  out.push(text(74, 37, 'DuckAI CPA', { size: 19, weight: 800, fill: t.text, tracking: -0.4 }))
  out.push(text(74, 54, L.brandTag, { size: 11, weight: 500, fill: t.textMuted, max: 420, where: 'hero.tag' }))
  const badgeB = chip({ t, label: L.badgeB, size: 9, mono: true, weight: 700, h: 22, y: 26, anchorRight: 1164, tone: 'plain', where: 'hero.badgeB' })
  const badgeA = chip({ t, label: L.badgeA, size: 9, mono: true, weight: 700, h: 22, y: 26, anchorRight: badgeB.x - 8, tone: 'brand', dot: true, where: 'hero.badgeA' })
  out.push(badgeA.svg, badgeB.svg)

  /* left: clients */
  L.clients.forEach((client, index) => {
    const y = 132 + index * 88
    out.push(box(36, y, 212, 72, 14, t.surface, t.border))
    out.push(box(52, y + 20, 32, 32, 10, index === 0 ? t.brandSoft : t.surfaceMuted, null))
    out.push(iconMark(client.icon, 60, y + 28, 16, t.brand))
    out.push(text(96, y + 33, client.title, { size: 13, weight: 650, fill: t.text, max: 138, where: `hero.client.${index}` }))
    out.push(text(96, y + 51, client.sub, { size: 10, weight: 500, fill: t.textMuted, max: 138, where: `hero.clientSub.${index}` }))
  })

  /* converge into the gateway */
  out.push(
    `<path d="M248 168H272M248 256H272M248 340H272M272 168V340" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" stroke-linecap="round"/>`
  )
  out.push(
    `<path d="M272 256H378" fill="none" stroke="${t.brand}" stroke-width="1.6" stroke-linecap="round" marker-end="url(#arrowBrand)"/>`
  )
  out.push(text(325, 243, 'POST /v1/*', { size: 9.5, mono: true, weight: 600, fill: t.textMuted, anchor: 'middle', max: 100, where: 'hero.post' }))

  /* centre: the chat dialog */
  out.push(
    `<rect x="386" y="112" width="444" height="288" rx="20" fill="${t.surface}" stroke="${t.border}" stroke-width="1" filter="url(#softShadow)"/>`
  )
  out.push(duckMark(406, 127, 24, t))

  const modelWidth = Math.ceil(measure(L.model, 11, true) + 46)
  out.push(box(440, 124, modelWidth, 30, 15, t.surfaceSoft, t.border))
  out.push(text(452, 143, L.model, { size: 11, mono: true, weight: 600, fill: t.text, max: modelWidth - 34, where: 'hero.model' }))
  out.push(iconMark('chevron', 440 + modelWidth - 24, 133, 12, t.textMuted))
  out.push(text(440 + modelWidth + 12, 143, L.modelsHint, { size: 9.5, mono: true, weight: 500, fill: t.textMuted, max: 90, where: 'hero.modelsHint' }))
  out.push(chip({ t, label: L.sse, size: 9.5, weight: 700, h: 24, y: 127, anchorRight: 810, tone: 'green', dot: true, where: 'hero.sse' }).svg)
  out.push(hairline(386, 166, 830, 166, t.border))

  /* user turn */
  const userWidth = Math.min(372, Math.ceil(measure(L.userMsg, 12.5) + 30))
  const userX = 810 - userWidth
  out.push(box(userX, 180, userWidth, 36, 12, t.brandSoft, t.brandBorder))
  out.push(text(userX + 15, 203, L.userMsg, { size: 12.5, weight: 500, fill: t.text, max: userWidth - 30, where: 'hero.userMsg' }))

  /* assistant (streaming) turn */
  out.push(box(406, 228, 366, 64, 12, t.surfaceSoft, t.border))
  const shimmer = [
    { w: 300, color: t.border },
    { w: 330, color: t.border },
    { w: 196, color: t.brandBorder }
  ]
  shimmer.forEach((line, index) => {
    out.push(box(422, 244 + index * 14, line.w, 7, 3.5, line.color, null))
  })
  out.push(box(626, 269, 3, 15, 1.5, t.brand, null))

  /* composer */
  out.push(box(406, 304, 404, 80, 16, t.surface, t.borderStrong))
  out.push(text(422, 330, L.placeholder, { size: 12, weight: 500, fill: t.textMuted, max: 250, where: 'hero.placeholder' }))
  out.push(chip({ t, label: L.attach, size: 9, mono: true, h: 24, y: 314, anchorRight: 794, tone: 'plain', icon: 'file', padX: 8, where: 'hero.attach' }).svg)
  out.push(hairline(418, 348, 798, 348, t.border))

  const web = chip({ t, label: L.webSearch, size: 11, weight: 650, h: 26, y: 352, x: 418, tone: 'brand', icon: 'globe', where: 'hero.webSearch' })
  out.push(web.svg)
  const image = chip({ t, label: L.imageGen, size: 11, weight: 650, h: 26, y: 352, x: web.x + web.w + 8, tone: 'surface', icon: 'image', where: 'hero.imageGen' })
  out.push(image.svg)

  const sendWidth = Math.ceil(13 + 13 + 7 + measure(L.send, 11.5) + 14)
  const sendX = 798 - sendWidth
  out.push(box(sendX, 350, sendWidth, 28, 14, 'url(#sendFill)', null))
  out.push(iconMark('send', sendX + 13, 356, 14, '#ffffff', 1.9))
  out.push(text(sendX + 33, 368, L.send, { size: 11.5, weight: 700, fill: '#ffffff', max: sendWidth - 44, where: 'hero.send' }))

  /* right: gateway engines */
  L.engines.forEach((engine, index) => {
    const y = 130 + index * 66
    out.push(box(886, y, 278, 52, 12, t.surface, t.border))
    out.push(box(886, y + 14, 3, 24, 1.5, t.brand, null, 'opacity="0.7"'))
    out.push(text(902, y + 23, engine.title, { size: 12.5, weight: 650, fill: t.text, max: 246, where: `hero.engine.${index}` }))
    out.push(text(902, y + 39, engine.sub, { size: 9.5, mono: true, weight: 500, fill: t.textMuted, max: 246, where: `hero.engineSub.${index}` }))
  })

  out.push(
    `<path d="M830 256H858M858 156V288" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" stroke-linecap="round"/>`
  )
  for (const y of [156, 222, 288]) {
    out.push(
      `<path d="M858 ${y}H882" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" stroke-linecap="round" marker-end="url(#arrowMuted)"/>`
    )
  }

  /* funnel into the upstream */
  out.push(
    `<path d="M940 314V322M1025 314V322M1110 314V322M940 322H1110" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" stroke-linecap="round"/>`
  )
  out.push(`<path d="M1025 322V326" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" marker-end="url(#arrowMuted)"/>`)
  out.push(box(940, 330, 170, 56, 16, t.surface, t.brandBorder))
  out.push(duckMark(954, 346, 24, t))
  out.push(text(986, 356, L.upstream, { size: 13, weight: 700, fill: t.text, max: 112, where: 'hero.upstream' }))
  out.push(text(986, 371, L.upstreamSub, { size: 9, mono: true, weight: 500, fill: t.textMuted, max: 112, where: 'hero.upstreamSub' }))

  /* status strip */
  out.push(hairline(36, 428, 1164, 428, t.border))
  const columns = [44, 326, 608, 890]
  L.strip.forEach((item, index) => {
    out.push(iconMark(L.stripIcons[index], columns[index], 452, 14, t.brand))
    out.push(
      text(columns[index] + 22, 464, item, { size: 11.5, weight: 550, fill: t.textSecondary, max: 232, where: `hero.strip.${index}` })
    )
  })
  for (const divider of [318, 600, 882]) {
    out.push(`<path d="M${divider} 446V474" stroke="${t.border}" stroke-width="1"/>`)
  }

  return {
    body: out.join('\n  '),
    title: {
      en: 'DuckAI CPA — a minimal chat dialog speaking the OpenAI protocol to Duck.ai',
      zh: 'DuckAI CPA — 极简对话框，把 Duck.ai 暴露为 OpenAI 兼容接口'
    },
    desc: {
      en: 'Left: any OpenAI client. Centre: a dialog with web search, image generation and send controls. Right: identity, session and protocol layers feeding duck.ai.',
      zh: '左侧为任意 OpenAI 客户端，中间为含联网搜索、生图与发送按钮的对话框，右侧经身份、会话与协议层接入 duck.ai。'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Figure 2 — feature-openai-bridge (640 × 360)
 * ------------------------------------------------------------------ */

function featureOpenaiBridge(t, L) {
  const out = []
  out.push(`<rect width="640" height="360" fill="url(#canvas)"/>`)
  out.push(`<rect width="640" height="360" fill="url(#dots)"/>`)

  out.push(text(32, 40, L.eyebrow.bridge, { size: 9.5, mono: true, weight: 600, fill: t.textMuted, tracking: 1.1, max: 260, where: 'bridge.eyebrow' }))
  out.push(chip({ t, label: L.tags.bridge, size: 8.5, mono: true, h: 20, y: 26, anchorRight: 608, tone: 'plain', padX: 9, where: 'bridge.tag' }).svg)

  const endpoints = L.bridge.endpoints
  const pillY = [106, 152, 198, 244]
  endpoints.forEach((endpoint, index) => {
    const y = pillY[index]
    out.push(box(32, y, 182, 30, 9, t.surface, t.border))
    out.push(text(44, y + 19, 'POST', { size: 7.5, mono: true, weight: 700, fill: t.blue, max: 30, where: `bridge.method.${index}` }))
    out.push(text(74, y + 19, endpoint, { size: 9.5, mono: true, weight: 500, fill: t.text, max: 132, where: `bridge.path.${index}` }))
  })

  out.push(`<path d="M214 121H232M214 167H232M214 213H232M214 259H232M232 121V259" fill="none" stroke="${t.borderStrong}" stroke-width="1.2" stroke-linecap="round"/>`)
  out.push(`<path d="M232 190H246" fill="none" stroke="${t.brand}" stroke-width="1.5" marker-end="url(#arrowBrand)"/>`)

  out.push(box(252, 160, 136, 60, 16, t.brandSoft, t.brandBorder))
  out.push(text(320, 186, L.bridge.hub, { size: 13, weight: 700, fill: t.brand, anchor: 'middle', max: 112, where: 'bridge.hub' }))
  out.push(text(320, 202, L.bridge.hubSub, { size: 8.5, mono: true, weight: 500, fill: t.textMuted, anchor: 'middle', max: 112, where: 'bridge.hubSub' }))

  out.push(`<path d="M388 190H400" fill="none" stroke="${t.brand}" stroke-width="1.5" marker-end="url(#arrowBrand)"/>`)
  out.push(`<path d="M406 121H424M406 167H424M406 213H424M406 259H424M406 121V259" fill="none" stroke="${t.borderStrong}" stroke-width="1.2" stroke-linecap="round"/>`)

  L.bridge.outputs.forEach((output, index) => {
    const y = [101, 147, 193, 239][index]
    out.push(box(424, y, 184, 40, 10, t.surface, t.border))
    out.push(iconMark(output.icon, 436, y + 13, 14, t.brand))
    out.push(text(458, y + 17, output.title, { size: 11, weight: 650, fill: t.text, max: 96, where: `bridge.out.${index}` }))
    out.push(text(458, y + 31, output.sub, { size: 8, mono: true, weight: 500, fill: t.textMuted, max: 96, where: `bridge.outSub.${index}` }))
    out.push(output.badge(560, y))
  })

  out.push(hairline(32, 300, 608, 300, t.border))
  out.push(text(320, 322, L.footer.bridge, { size: 8.5, mono: true, weight: 500, fill: t.textMuted, anchor: 'middle', max: 566, where: 'bridge.footer' }))
  out.push(text(320, 338, L.bridge.note, { size: 9.5, weight: 500, fill: t.textSecondary, anchor: 'middle', max: 566, where: 'bridge.note' }))

  return {
    body: out.join('\n  '),
    title: { en: 'OpenAI protocol bridge', zh: 'OpenAI 协议转换桥' },
    desc: {
      en: 'Four OpenAI endpoints converge on one normaliser that emits streaming deltas, citations, image context and client tool calls.',
      zh: '四个 OpenAI 端点汇入统一归一化层，输出流式增量、搜索引用、图片上下文与客户端工具调用。'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Figure 3 — feature-identity-pool (640 × 360)
 * ------------------------------------------------------------------ */

function featureIdentityPool(t, L) {
  const out = []
  out.push(`<rect width="640" height="360" fill="url(#canvas)"/>`)
  out.push(`<rect width="640" height="360" fill="url(#dots)"/>`)

  out.push(text(32, 40, L.eyebrow.identity, { size: 9.5, mono: true, weight: 600, fill: t.textMuted, tracking: 1.1, max: 260, where: 'pool.eyebrow' }))
  out.push(chip({ t, label: L.tags.identity, size: 8.5, mono: true, h: 20, y: 26, anchorRight: 608, tone: 'plain', padX: 9, where: 'pool.tag' }).svg)

  /* session node */
  out.push(box(32, 116, 120, 64, 14, t.surface, t.border))
  out.push(text(46, 142, L.pool.session, { size: 12.5, weight: 650, fill: t.text, max: 92, where: 'pool.session' }))
  out.push(text(46, 160, L.pool.sessionKey, { size: 9, mono: true, weight: 500, fill: t.textMuted, max: 92, where: 'pool.sessionKey' }))

  out.push(`<path d="M152 148H166M166 136V220" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" stroke-linecap="round"/>`)
  out.push(`<path d="M166 136H172" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" marker-end="url(#arrowMuted)"/>`)
  out.push(`<path d="M166 220H172" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" marker-end="url(#arrowMuted)"/>`)

  /* free pool band */
  out.push(box(178, 96, 430, 68, 14, t.surfaceSoft, t.border))
  out.push(box(178, 110, 3, 40, 1.5, t.green, null, 'opacity="0.75"'))
  out.push(text(192, 115, L.pool.freeLabel, { size: 8.5, mono: true, weight: 700, fill: t.green, tracking: 0.9, max: 240, where: 'pool.freeLabel' }))
  const freeChips = [
    { id: 'ID #1', meta: 'RPS 1', tone: 'plain', dotColor: t.green },
    { id: 'ID #2', meta: 'RPS 1', tone: 'plain', dotColor: t.green },
    { id: 'ID #3', meta: L.pool.cooling, tone: 'amber', dotColor: t.amber, dash: true }
  ]
  freeChips.forEach((item, index) => {
    const x = 190 + index * 140
    const colors = toneOf(t, item.tone)
    // Cards sit on a tinted band, so they must use the plain surface colour;
    // `plain`/`surface` tones are the band's own tint and would vanish into it.
    out.push(box(x, 124, 132, 30, 8, t.surface, colors.stroke, item.dash ? 'stroke-dasharray="4 3"' : ''))
    out.push(`<circle cx="${n(x + 13)}" cy="139" r="3" fill="${item.dotColor}"/>`)
    out.push(text(x + 24, 143, item.id, { size: 10.5, weight: 650, fill: t.text, max: index === 2 ? 34 : 40, where: `pool.free.${index}` }))
    out.push(text(x + 124, 143, item.meta, { size: 8, mono: true, weight: 600, fill: item.tone === 'amber' ? t.amber : t.textMuted, anchor: 'end', max: index === 2 ? 64 : 52, where: `pool.freeMeta.${index}` }))
  })

  /* paid pool band */
  out.push(box(178, 180, 430, 68, 14, t.surfaceSoft, t.border))
  out.push(box(178, 194, 3, 40, 1.5, t.brand, null, 'opacity="0.8"'))
  out.push(text(192, 199, L.pool.paidLabel, { size: 8.5, mono: true, weight: 700, fill: t.brand, tracking: 0.9, max: 240, where: 'pool.paidLabel' }))

  out.push(box(192, 208, 150, 30, 8, t.surface, t.border))
  out.push(`<circle cx="205" cy="223" r="3" fill="${t.green}"/>`)
  out.push(text(216, 227, 'ID #4', { size: 10.5, weight: 650, fill: t.text, max: 40, where: 'pool.paidId' }))
  out.push(text(334, 227, L.pool.subscribed, { size: 8, mono: true, weight: 600, fill: t.brand, anchor: 'end', max: 60, where: 'pool.paidTag' }))

  out.push(`<path d="M348 223H360" fill="none" stroke="${t.borderStrong}" stroke-width="1.3" marker-end="url(#arrowMuted)"/>`)
  out.push(box(366, 208, 226, 34, 8, t.surface, t.border))
  out.push(iconMark('refresh', 378, 214, 15, t.brand))
  out.push(text(400, 221, L.pool.autoRenew, { size: 10, weight: 650, fill: t.text, max: 92, where: 'pool.autoRenew' }))
  out.push(text(400, 234, L.pool.autoRenewSub, { size: 8, mono: true, weight: 500, fill: t.textMuted, max: 176, where: 'pool.autoRenewSub' }))

  /* legend + footer */
  const legend = [
    { color: t.green, label: L.pool.legendHealthy },
    { color: t.amber, label: L.pool.legendCooling, dash: true },
    { color: t.brand, label: L.pool.legendPaid }
  ]
  const legendColumns = [192, 330, 468]
  legend.forEach((item, index) => {
    const legendX = legendColumns[index]
    if (item.dash) {
      out.push(`<circle cx="${n(legendX + 4)}" cy="268" r="4" fill="none" stroke="${item.color}" stroke-width="1.2" stroke-dasharray="2 2"/>`)
    } else {
      out.push(`<circle cx="${n(legendX + 4)}" cy="268" r="4" fill="${item.color}"/>`)
    }
    out.push(text(legendX + 16, 272, item.label, { size: 8.5, weight: 500, fill: t.textMuted, max: 118, where: `pool.legend.${index}` }))
  })

  out.push(hairline(32, 300, 608, 300, t.border))
  out.push(text(320, 322, L.footer.identity, { size: 8.5, mono: true, weight: 500, fill: t.textMuted, anchor: 'middle', max: 566, where: 'pool.footer' }))

  return {
    body: out.join('\n  '),
    title: { en: 'Identity pool and dual-pool routing', zh: '多身份池与双池路由' },
    desc: {
      en: 'A session binds once: free models route to anonymous identities, paid models to subscribed ones, cooling identities are skipped and subscriptions renew automatically.',
      zh: '会话只绑定一次：免费模型路由到匿名身份，付费模型路由到订阅身份，冷却身份自动跳过，订阅 token 自动续期。'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Figure 4 — feature-session-pdf (640 × 360)
 * ------------------------------------------------------------------ */

function featureSessionPdf(t, L) {
  const out = []
  out.push(`<rect width="640" height="360" fill="url(#canvas)"/>`)
  out.push(`<rect width="640" height="360" fill="url(#dots)"/>`)

  out.push(text(32, 40, L.eyebrow.session, { size: 9.5, mono: true, weight: 600, fill: t.textMuted, tracking: 1.1, max: 260, where: 'pdf.eyebrow' }))
  out.push(chip({ t, label: L.tags.session, size: 8.5, mono: true, h: 20, y: 26, anchorRight: 608, tone: 'plain', padX: 9, where: 'pdf.tag' }).svg)

  /* char meter */
  out.push(text(32, 74, L.pdf.meter, { size: 8.5, mono: true, weight: 600, fill: t.textMuted, max: 160, where: 'pdf.meter' }))
  out.push(text(246, 74, L.pdf.meterState, { size: 8.5, mono: true, weight: 600, fill: t.brand, anchor: 'end', max: 80, where: 'pdf.meterState' }))
  out.push(box(32, 82, 214, 7, 3.5, t.surfaceMuted, null))
  out.push(box(32, 82, 178, 7, 3.5, t.brand, null))

  /* conversation stack */
  const turns = L.pdf.turns
  turns.forEach((turn, index) => {
    const y = 104 + index * 46
    const current = index === turns.length - 1
    out.push(box(32, y, 214, 36, 9, current ? t.brandSoft : t.surface, current ? t.brandBorder : t.border))
    out.push(text(44, y + 14, turn, { size: 8, mono: true, weight: 600, fill: current ? t.brand : t.textMuted, max: 110, where: `pdf.turn.${index}` }))
    out.push(box(44, y + 20, current ? 150 : 156, 4, 2, current ? t.brandBorder : t.border, null))
    out.push(box(44, y + 28, current ? 96 : 104, 4, 2, current ? t.brandBorder : t.border, null))
  })

  /* spill arrow */
  out.push(`<path d="M262 194H300" fill="none" stroke="${t.brand}" stroke-width="1.6" stroke-linecap="round" marker-end="url(#arrowBrand)"/>`)
  out.push(text(281, 182, L.pdf.spill, { size: 8.5, mono: true, weight: 600, fill: t.brand, anchor: 'middle', max: 52, where: 'pdf.spill' }))

  /* upstream payload */
  out.push(box(320, 76, 288, 224, 16, t.surfaceSoft, t.border))
  out.push(text(336, 96, L.pdf.payloadTitle, { size: 8.5, mono: true, weight: 700, fill: t.textMuted, max: 150, where: 'pdf.payloadTitle' }))
  out.push(text(592, 96, L.pdf.payloadMeta, { size: 8, mono: true, weight: 500, fill: t.textMuted, anchor: 'end', max: 110, where: 'pdf.payloadMeta' }))
  out.push(hairline(336, 106, 592, 106, t.border))

  out.push(box(336, 116, 256, 38, 9, t.surface, t.border))
  out.push(iconMark('file', 346, 127, 16, t.brand))
  out.push(text(370, 133, L.pdf.doc1, { size: 8.5, mono: true, weight: 600, fill: t.text, max: 176, where: 'pdf.doc1' }))
  out.push(text(370, 146, L.pdf.doc1Sub, { size: 7.5, mono: true, weight: 500, fill: t.textMuted, max: 176, where: 'pdf.doc1Sub' }))
  out.push(text(582, 133, '≤15p', { size: 8, mono: true, weight: 600, fill: t.brand, anchor: 'end', max: 30, where: 'pdf.doc1Meta' }))

  out.push(box(336, 160, 256, 38, 9, t.surface, t.border))
  out.push(iconMark('terminal', 346, 171, 16, t.brand))
  out.push(text(370, 177, L.pdf.doc2, { size: 8.5, mono: true, weight: 600, fill: t.text, max: 176, where: 'pdf.doc2' }))
  out.push(text(370, 190, L.pdf.doc2Sub, { size: 7.5, mono: true, weight: 500, fill: t.textMuted, max: 176, where: 'pdf.doc2Sub' }))
  out.push(text(582, 177, '1p', { size: 8, mono: true, weight: 600, fill: t.brand, anchor: 'end', max: 30, where: 'pdf.doc2Meta' }))

  out.push(`<path d="M452 202V214" fill="none" stroke="${t.borderStrong}" stroke-width="1.2" stroke-linecap="round"/>`)
  out.push(iconMark('plus', 444, 206, 14, t.textMuted))

  out.push(box(336, 218, 256, 62, 10, t.brandSoft, t.brandBorder))
  out.push(text(350, 242, L.pdf.hotTitle, { size: 11, weight: 700, fill: t.text, max: 228, where: 'pdf.hotTitle' }))
  out.push(text(350, 259, L.pdf.hotSub, { size: 8, mono: true, weight: 500, fill: t.textMuted, max: 228, where: 'pdf.hotSub' }))
  out.push(box(350, 266, 3, 10, 1.5, t.brand, null))

  out.push(hairline(32, 312, 608, 312, t.border))
  out.push(text(320, 332, L.footer.session, { size: 8.5, mono: true, weight: 500, fill: t.textMuted, anchor: 'middle', max: 566, where: 'pdf.footer' }))

  return {
    body: out.join('\n  '),
    title: { en: 'Authoritative session and PDF context spill', zh: '会话所有权与 PDF 上下文溢出' },
    desc: {
      en: 'When input passes the 20k character limit, older turns become conversation-context.pdf, the tool protocol becomes client-tools.pdf, and the current turn stays hot text.',
      zh: '输入超过 20k 字符后，旧对话渲染为 conversation-context.pdf，工具协议渲染为 client-tools.pdf，当前轮次保留为热文本。'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Figure 5 — feature-admin-console (640 × 360)
 * ------------------------------------------------------------------ */

function featureAdminConsole(t, L) {
  const out = []
  out.push(`<rect width="640" height="360" fill="url(#canvas)"/>`)
  out.push(`<rect width="640" height="360" fill="url(#dots)"/>`)

  out.push(text(32, 40, L.eyebrow.admin, { size: 9.5, mono: true, weight: 600, fill: t.textMuted, tracking: 1.1, max: 260, where: 'admin.eyebrow' }))
  out.push(chip({ t, label: L.tags.admin, size: 8.5, mono: true, h: 20, y: 26, anchorRight: 608, tone: 'plain', padX: 9, where: 'admin.tag' }).svg)

  /* window */
  out.push(`<rect x="32" y="64" width="576" height="236" rx="16" fill="${t.surface}" stroke="${t.border}" stroke-width="1" filter="url(#softShadow)"/>`)
  out.push(hairline(32, 96, 608, 96, t.border))
  for (const [index, cx] of [48, 60, 72].entries()) {
    out.push(`<circle cx="${cx}" cy="80" r="3" fill="${t.borderStrong}" opacity="${index === 0 ? 0.85 : 0.45}"/>`)
  }
  out.push(box(88, 70, 150, 20, 10, t.surfaceMuted, null))
  out.push(text(98, 84, L.admin.address, { size: 8.5, mono: true, weight: 500, fill: t.textSecondary, max: 128, where: 'admin.address' }))
  out.push(`<circle cx="516" cy="80" r="3.2" fill="${t.green}"/>`)
  out.push(text(526, 84, L.admin.healthy, { size: 8.5, mono: true, weight: 600, fill: t.green, max: 66, where: 'admin.healthy' }))

  /* sidebar */
  out.push(box(32, 96, 88, 204, 0, t.surfaceSoft, null))
  out.push(hairline(120, 96, 120, 300, t.border))
  out.push(duckMark(44, 108, 18, t))
  L.admin.nav.forEach((item, index) => {
    const y = 144 + index * 24
    if (index === 0) out.push(box(40, y - 13, 72, 20, 6, t.brandSoft, null))
    out.push(iconMark(item.icon, 46, y - 7, 11, index === 0 ? t.brand : t.textMuted))
    out.push(text(62, y + 1, item.label, { size: 8.5, weight: index === 0 ? 700 : 500, fill: index === 0 ? t.brand : t.textMuted, max: 46, where: `admin.nav.${index}` }))
  })
  out.push(iconMark('lock', 46, 268, 11, t.textMuted))

  /* bento cells */
  const cells = [
    { x: 132, y: 108, w: 227, h: 85 },
    { x: 369, y: 108, w: 227, h: 85 },
    { x: 132, y: 203, w: 227, h: 85 },
    { x: 369, y: 203, w: 227, h: 85 }
  ]
  cells.forEach((cell) => {
    out.push(box(cell.x, cell.y, cell.w, cell.h, 10, t.surfaceSoft, t.border))
  })

  /* cell 1 — upstream health */
  out.push(text(144, 126, L.admin.healthTitle, { size: 8.5, mono: true, weight: 600, fill: t.textMuted, max: 100, where: 'admin.healthTitle' }))
  out.push(chip({ t, label: L.admin.online, size: 7.5, mono: true, h: 16, y: 116, anchorRight: 347, tone: 'green', dot: true, padX: 7, where: 'admin.online' }).svg)
  out.push(text(144, 152, L.admin.rps, { size: 15, mono: true, weight: 700, fill: t.text, max: 120, where: 'admin.rps' }))
  out.push(text(144, 180, L.admin.queue, { size: 8, mono: true, weight: 500, fill: t.textMuted, max: 200, where: 'admin.queue' }))
  for (let index = 0; index < 3; index += 1) {
    out.push(box(250 + index * 26, 146, 18, 6, 3, index === 0 ? t.brand : t.border, null))
  }

  /* cell 2 — token usage */
  out.push(text(381, 126, L.admin.usageTitle, { size: 8.5, mono: true, weight: 600, fill: t.textMuted, max: 120, where: 'admin.usageTitle' }))
  const bars = [12, 20, 9, 26, 18, 30, 22, 14]
  bars.forEach((height, index) => {
    out.push(box(381 + index * 15, 184 - height, 8, height, 2.5, index === 5 ? t.brand : t.brandBorder, null, index === 5 ? '' : 'opacity="0.55"'))
  })
  out.push(hairline(381, 186, 584, 186, t.border))

  /* cell 3 — history */
  out.push(text(144, 221, L.admin.historyTitle, { size: 8.5, mono: true, weight: 600, fill: t.textMuted, max: 120, where: 'admin.historyTitle' }))
  out.push(box(144, 230, 190, 20, 6, t.surface, t.border))
  out.push(text(152, 244, L.admin.historyUser, { size: 7.5, mono: true, weight: 500, fill: t.textSecondary, max: 120, where: 'admin.historyUser' }))
  out.push(box(144, 254, 190, 20, 6, t.brandSoft, t.brandBorder))
  out.push(text(152, 268, L.admin.historyReply, { size: 7.5, mono: true, weight: 500, fill: t.brand, max: 96, where: 'admin.historyReply' }))
  out.push(chip({ t, label: 'PDF', size: 7, mono: true, h: 14, y: 257, x: 246, tone: 'plain', padX: 5, where: 'admin.pdfChip' }).svg)
  out.push(chip({ t, label: '{ }', size: 7, mono: true, h: 14, y: 257, x: 282, tone: 'plain', padX: 5, where: 'admin.toolChip' }).svg)

  /* cell 4 — security */
  out.push(text(381, 221, L.admin.securityTitle, { size: 8.5, mono: true, weight: 600, fill: t.textMuted, max: 120, where: 'admin.securityTitle' }))
  out.push(text(381, 242, '70.***.***.***', { size: 10, mono: true, weight: 600, fill: t.text, max: 150, where: 'admin.maskedIp' }))
  out.push(iconMark('eyeoff', 566, 232, 14, t.textMuted))
  out.push(chip({ t, label: 'SQLite WAL', size: 7.5, mono: true, h: 18, y: 254, x: 381, tone: 'plain', icon: 'database', padX: 7, where: 'admin.sqlite' }).svg)

  out.push(hairline(32, 312, 608, 312, t.border))
  out.push(text(320, 332, L.footer.admin, { size: 8.5, mono: true, weight: 500, fill: t.textMuted, anchor: 'middle', max: 566, where: 'admin.footer' }))

  return {
    body: out.join('\n  '),
    title: { en: 'Self-hosted admin console', zh: '自托管管理控制台' },
    desc: {
      en: 'A minimal control plane: upstream health and queue, token usage, session history with PDF and tool entries, masked proxy address and SQLite storage.',
      zh: '极简控制面：上游健康与队列、token 用量、含 PDF 与工具条目的会话历史、脱敏代理地址与 SQLite 存储。'
    }
  }
}

/* ------------------------------------------------------------------ *
 * Feature copy (kept next to the drawing that consumes it)
 * ------------------------------------------------------------------ */

const FEATURE_COPY = {
  en: {
    eyebrow: {
      bridge: '01 · OPENAI SURFACE',
      identity: '02 · IDENTITY ROUTING',
      session: '03 · CONTEXT SPILL',
      admin: '04 · CONTROL PLANE'
    },
    tags: {
      bridge: 'chat · responses · images · compact',
      identity: 'free · paid · ttl · cooldown',
      session: 'context.pdf · client-tools.pdf',
      admin: '127.0.0.1:8787/admin'
    },
    bridge: {
      endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/images/*', '/v1/compact'],
      hub: 'Bridge',
      hubSub: 'normalize',
      note: 'one shape in, one shape out — tools never leak upstream',
      outputs: [
        {
          title: 'SSE deltas',
          sub: 'delta.content',
          icon: 'route',
          badge: (x, y) => `<path d="M${x} ${y + 15}h14M${x} ${y + 21}h10M${x} ${y + 27}h6" stroke="${'CURRENT'}" stroke-width="2.2" stroke-linecap="round" fill="none"/>`
        },
        {
          title: 'Web citations',
          sub: 'url_citation',
          icon: 'globe',
          badge: (x, y) => `<circle cx="${x + 8}" cy="${y + 20}" r="7.5" fill="none" stroke="CURRENT" stroke-width="1.2"/><circle cx="${x + 24}" cy="${y + 20}" r="7.5" fill="none" stroke="CURRENT" stroke-width="1.2"/>`
        },
        {
          title: 'Image context',
          sub: 'image_generation',
          icon: 'image',
          badge: (x, y) => `<rect x="${x}" y="${y + 11}" width="18" height="18" rx="4" fill="none" stroke="CURRENT" stroke-width="1.2"/><path d="M${x + 3} ${y + 25}l5-5 3 3 3-3 4 4" fill="none" stroke="CURRENT" stroke-width="1.2" stroke-linecap="round"/>`
        },
        {
          title: 'Client tools',
          sub: 'tool_calls',
          icon: 'terminal',
          badge: (x, y) => `<rect x="${x - 2}" y="${y + 12}" width="26" height="16" rx="5" fill="none" stroke="CURRENT" stroke-width="1.2"/><text x="${x + 11}" y="${y + 24}" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="CURRENT" text-anchor="middle">{ }</text>`
        }
      ]
    },
    pool: {
      session: 'Session',
      sessionKey: 'abc-42',
      freeLabel: 'FREE POOL · ANONYMOUS',
      paidLabel: 'PAID POOL · SUBSCRIPTION',
      cooling: 'cooling 12m',
      subscribed: 'subscribed',
      autoRenew: 'Auto-renew',
      autoRenewSub: 'refresh token · 5m sweep',
      legendHealthy: 'healthy identity',
      legendCooling: 'cooling · auto-skip',
      legendPaid: 'subscription bound'
    },
    pdf: {
      meter: 'input chars',
      meterState: '18.4k / 20k',
      turns: ['turn 1', 'turn 2', 'turn 3', 'current turn'],
      spill: 'spill',
      payloadTitle: 'duck.ai payload',
      payloadMeta: 'file parts ×2',
      doc1: 'conversation-context.pdf',
      doc1Sub: 'old turns · images embedded',
      doc2: 'client-tools.pdf',
      doc2Sub: 'tool protocol · 1 page',
      hotTitle: 'Current user turn',
      hotSub: 'kept as text · not inside the PDF'
    },
    admin: {
      address: '127.0.0.1:8787/admin',
      healthy: 'healthy',
      nav: [
        { label: 'Overview', icon: 'apps' },
        { label: 'Pool', icon: 'layers' },
        { label: 'Subs', icon: 'wallet' },
        { label: 'Logs', icon: 'history' },
        { label: 'Keys', icon: 'key' }
      ],
      healthTitle: 'UPSTREAM',
      online: 'online',
      rps: 'RPS 1',
      queue: 'queue 0 / 8 · challenge ok',
      usageTitle: 'TOKEN USAGE',
      historyTitle: 'SESSION HISTORY',
      historyUser: 'user · turn 1',
      historyReply: 'assistant · [1]',
      securityTitle: 'EGRESS',
      maskedIpPlaceholder: ''
    }
  },
  zh: {
    eyebrow: {
      bridge: '01 · OPENAI 接口面',
      identity: '02 · 身份路由',
      session: '03 · 上下文溢出',
      admin: '04 · 控制平面'
    },
    tags: {
      bridge: 'chat · responses · images · compact',
      identity: '免费 · 付费 · TTL · 冷却',
      session: 'context.pdf · client-tools.pdf',
      admin: '127.0.0.1:8787/admin'
    },
    bridge: {
      endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/images/*', '/v1/compact'],
      hub: '协议转换',
      hubSub: 'normalize',
      note: '统一入口与出口：工具调用不会泄漏到上游',
      outputs: [
        {
          title: '流式增量',
          sub: 'delta.content',
          icon: 'route',
          badge: (x, y) => `<path d="M${x} ${y + 15}h14M${x} ${y + 21}h10M${x} ${y + 27}h6" stroke="CURRENT" stroke-width="2.2" stroke-linecap="round" fill="none"/>`
        },
        {
          title: '搜索引用',
          sub: 'url_citation',
          icon: 'globe',
          badge: (x, y) => `<circle cx="${x + 8}" cy="${y + 20}" r="7.5" fill="none" stroke="CURRENT" stroke-width="1.2"/><circle cx="${x + 24}" cy="${y + 20}" r="7.5" fill="none" stroke="CURRENT" stroke-width="1.2"/>`
        },
        {
          title: '图片上下文',
          sub: 'image_generation',
          icon: 'image',
          badge: (x, y) => `<rect x="${x}" y="${y + 11}" width="18" height="18" rx="4" fill="none" stroke="CURRENT" stroke-width="1.2"/><path d="M${x + 3} ${y + 25}l5-5 3 3 3-3 4 4" fill="none" stroke="CURRENT" stroke-width="1.2" stroke-linecap="round"/>`
        },
        {
          title: '客户端工具',
          sub: 'tool_calls',
          icon: 'terminal',
          badge: (x, y) => `<rect x="${x - 2}" y="${y + 12}" width="26" height="16" rx="5" fill="none" stroke="CURRENT" stroke-width="1.2"/><text x="${x + 11}" y="${y + 24}" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="CURRENT" text-anchor="middle">{ }</text>`
        }
      ]
    },
    pool: {
      session: '会话',
      sessionKey: 'abc-42',
      freeLabel: '免费池 · 匿名身份',
      paidLabel: '付费池 · 订阅身份',
      cooling: '冷却 12 分',
      subscribed: '已订阅',
      autoRenew: '自动续期',
      autoRenewSub: 'refresh token · 5 分钟巡检',
      legendHealthy: '健康身份',
      legendCooling: '冷却 · 自动跳过',
      legendPaid: '已绑定订阅'
    },
    pdf: {
      meter: '输入字符',
      meterState: '18.4k / 20k',
      turns: ['第 1 轮', '第 2 轮', '第 3 轮', '当前轮'],
      spill: '溢出',
      payloadTitle: '上游请求载荷',
      payloadMeta: '附件 ×2',
      doc1: 'conversation-context.pdf',
      doc1Sub: '旧对话 · 图片内嵌',
      doc2: 'client-tools.pdf',
      doc2Sub: '工具协议 · 1 页',
      hotTitle: '当前 user 轮次',
      hotSub: '保留为热文本 · 不写入 PDF'
    },
    admin: {
      address: '127.0.0.1:8787/admin',
      healthy: '健康',
      nav: [
        { label: '概览', icon: 'apps' },
        { label: '身份池', icon: 'layers' },
        { label: '订阅', icon: 'wallet' },
        { label: '日志', icon: 'history' },
        { label: 'Key', icon: 'key' }
      ],
      healthTitle: '上游健康',
      online: '在线',
      rps: 'RPS 1',
      queue: '队列 0 / 8 · 挑战正常',
      usageTitle: 'TOKEN 用量',
      historyTitle: '会话历史',
      historyUser: 'user · 第 1 轮',
      historyReply: 'assistant · 引用',
      securityTitle: '出口代理',
      maskedIpPlaceholder: ''
    }
  }
}

/* ------------------------------------------------------------------ *
 * Assembly
 * ------------------------------------------------------------------ */

const BRIDGE_BADGE_COLORS = (t) => ({ muted: t.borderStrong, brand: t.brand })

function buildDiagram(name, theme, locale) {
  const t = PALETTES[theme]
  const base = COPY[locale]
  const feature = FEATURE_COPY[locale]
  // Feature figures read their strings from a merged view so one locale object
  // can serve both the hero and the four feature drawings.
  const L = { ...base, ...feature }

  if (name === 'feature-openai-bridge') {
    // Inject the badge renderer with the palette resolved.
    L.bridge.outputs = feature.bridge.outputs.map((output) => ({
      ...output,
      badge: (x, y) => output.badge(x, y).split('CURRENT').join(t.borderStrong)
    }))
  }

  let result
  let size
  switch (name) {
    case 'hero-gateway':
      result = heroGateway(t, L)
      size = { w: 1200, h: 520 }
      break
    case 'feature-openai-bridge':
      result = featureOpenaiBridge(t, L)
      size = { w: 640, h: 360 }
      break
    case 'feature-identity-pool':
      result = featureIdentityPool(t, L)
      size = { w: 640, h: 360 }
      break
    case 'feature-session-pdf':
      result = featureSessionPdf(t, L)
      size = { w: 640, h: 360 }
      break
    case 'feature-admin-console':
      result = featureAdminConsole(t, L)
      size = { w: 640, h: 360 }
      break
    default:
      throw new Error(`unknown diagram: ${name}`)
  }

  const title = result.title[locale]
  const desc = result.desc[locale]
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size.w}" height="${size.h}" viewBox="0 0 ${size.w} ${size.h}" role="img" aria-labelledby="t d">
  <title id="t">${esc(title)}</title>
  <desc id="d">${esc(desc)}</desc>
${defs(t)}
  ${result.body}
</svg>
`
  return { svg, title, desc, size }
}

async function main() {
  const checkOnly = process.argv.includes('--check')
  const names = [
    'hero-gateway',
    'feature-openai-bridge',
    'feature-identity-pool',
    'feature-session-pdf',
    'feature-admin-console'
  ]
  const written = []

  for (const locale of ['en', 'zh']) {
    const dir = OUT_DIRS[locale]
    if (!checkOnly) await fs.mkdir(dir, { recursive: true })
    for (const name of names) {
      for (const theme of ['light', 'dark']) {
        const { svg } = buildDiagram(name, theme, locale)
        if (/<script|<foreignObject|@import|https?:\/\/[^"'\s]+\.(?:woff2?|ttf)/i.test(svg)) {
          throw new Error(`forbidden element in ${name}-${theme} (${locale})`)
        }
        const file = path.join(dir, `${name}-${theme}.svg`)
        if (!checkOnly) await fs.writeFile(file, svg, 'utf8')
        written.push(file)
      }
    }
  }

  const bytes = (
    await Promise.all(
      written.map(async (file) => {
        const stat = await fs.stat(file).catch(() => null)
        return stat ? stat.size : 0
      })
    )
  ).reduce((sum, value) => sum + value, 0)

  console.log(`docs svg: ${written.length} files, ${(bytes / 1024).toFixed(1)} KiB`)
  console.log(`  en → ${path.relative(ROOT, OUT_DIRS.en)}`)
  console.log(`  zh → ${path.relative(ROOT, OUT_DIRS.zh)}`)
  if (WARNINGS.length) {
    console.log(`  warnings: ${WARNINGS.length}`)
    for (const warning of WARNINGS) console.log(`   - ${warning}`)
  }
}

main().catch((error) => {
  console.error(`✖ ${error.message}`)
  process.exitCode = 1
})
