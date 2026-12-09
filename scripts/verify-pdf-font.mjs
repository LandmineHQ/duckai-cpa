#!/usr/bin/env node
/**
 * CJK 字体可用性验证（scripts/verify-pdf-font.mjs）
 *
 * 上下文 PDF / client tools PDF 通过 pdf-lib 嵌入系统 CJK 字体渲染中文。pdf-lib 的
 * `embedFont` 只接受单一 TTF/OTF，不能直接嵌入 `.ttc` 字体集合；因此镜像里必须放
 * 转换后的单字体 TTF。本脚本在构建镜像前验证该字体文件确实可用：
 *   1. 字体文件存在且非空；
 *   2. `embedFont` 不抛错（说明是 pdf-lib 能解析的单字体）；
 *   3. 能渲染含中文的文本，输出的 PDF 字节数在合理范围。
 *
 * 用法：
 *   node scripts/verify-pdf-font.mjs --font /tmp/wqy-zenhei.ttf
 *   node scripts/verify-pdf-font.mjs --font C:/Windows/Fonts/simhei.ttf --text "中文渲染验证"
 *   node scripts/verify-pdf-font.mjs --font <path> --out /tmp/cjk-check.pdf
 *
 * 退出码：0 = PASS；1 = FAIL；2 = 用法错误。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const DEFAULT_TEXT = '中文渲染验证：上下文压缩与会话摘要。';
const MIN_PDF_BYTES = 1000;

function parseArgs(argv) {
  const options = { font: null, text: DEFAULT_TEXT, out: null, help: false };
  const splitEq = (arg) => {
    const index = arg.indexOf('=');
    return index === -1 ? [arg, undefined] : [arg.slice(0, index), arg.slice(index + 1)];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    const [name, inline] = splitEq(arg);
    const takeValue = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (i >= argv.length) throw new Error(`${name} 缺少参数值`);
      return argv[i];
    };
    switch (name) {
      case '--font':
        options.font = takeValue();
        break;
      case '--text':
        options.text = takeValue();
        break;
      case '--out':
        options.out = takeValue();
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`CJK 字体可用性验证（pdf-lib 嵌入 → 生成含中文的 PDF）

用法:
  node scripts/verify-pdf-font.mjs --font <path> [--text <文本>] [--out <pdf 路径>]

选项:
  --font <path>   必填：单字体 TTF/OTF（不能是 .ttc 集合）
  --text <text>   渲染文本，默认含中文
  --out <path>    输出 PDF 路径；默认写入系统临时目录并在成功后删除
  -h, --help      显示帮助

退出码: 0 = PASS；1 = FAIL；2 = 用法错误。
`);
}

function formatBytes(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${size} B`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`错误: ${error.message}\n`);
    printHelp();
    return 2;
  }
  if (options.help) {
    printHelp();
    return 0;
  }
  if (!options.font) {
    console.error('错误: 必须指定 --font <path>\n');
    printHelp();
    return 2;
  }

  const fontPath = path.resolve(options.font);
  if (!fs.existsSync(fontPath)) {
    console.error(`FAIL: 字体文件不存在: ${fontPath}`);
    return 1;
  }
  const stat = fs.statSync(fontPath);
  if (!stat.isFile() || stat.size === 0) {
    console.error(`FAIL: 字体不是非空文件: ${fontPath}`);
    return 1;
  }
  if (fontPath.toLowerCase().endsWith('.ttc')) {
    console.error(`FAIL: ${path.basename(fontPath)} 是 TTC 字体集合，pdf-lib 无法直接嵌入；请先转成单字体 TTF`);
    return 1;
  }

  console.log(`字体: ${fontPath}（${formatBytes(stat.size)}）`);
  console.log(`文本: ${options.text}`);

  const bytes = fs.readFileSync(fontPath);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);

  let font;
  try {
    font = await doc.embedFont(bytes, { subset: true });
  } catch (error) {
    console.error(`FAIL: pdf-lib 无法嵌入该字体（${error?.message || error}）`);
    return 1;
  }

  const page = doc.addPage([595.28, 841.89]);
  page.drawText(options.text, { x: 40, y: 760, size: 14, font, color: rgb(0.1, 0.1, 0.1) });
  page.drawText(`glyph width check: ${font.widthOfTextAtSize(options.text, 14).toFixed(1)}pt`, {
    x: 40,
    y: 730,
    size: 9,
    font,
    color: rgb(0.4, 0.4, 0.4)
  });

  let pdf;
  try {
    pdf = await doc.save();
  } catch (error) {
    console.error(`FAIL: 保存 PDF 失败（${error?.message || error}）`);
    return 1;
  }

  if (!pdf || pdf.length < MIN_PDF_BYTES) {
    console.error(`FAIL: 生成 PDF 过小（${pdf ? pdf.length : 0} B < ${MIN_PDF_BYTES} B），字体可能未生效`);
    return 1;
  }

  const outPath = options.out
    ? path.resolve(options.out)
    : path.join(os.tmpdir(), `duckai-cpa-cjk-font-check-${process.pid}.pdf`);
  fs.writeFileSync(outPath, pdf);
  console.log(`PASS: pdf-lib 嵌入并渲染成功（${formatBytes(pdf.length)}）`);
  console.log(`输出: ${outPath}`);

  if (!options.out) {
    try {
      fs.rmSync(outPath, { force: true });
    } catch {
      /* ignore */
    }
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`FAIL: ${error?.stack || error}`);
    process.exitCode = 1;
  });
