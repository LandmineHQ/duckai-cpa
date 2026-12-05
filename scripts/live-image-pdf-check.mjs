/**
 * v2.71 真实上游验收：PDF 内嵌图片是否被模型真正读取？
 *
 * 方法（关键是避免假阳性 —— 模型常顺着文本编"看到了图"）：
 *  1. 用 pngjs 生成两张 128×128 **纯色** PNG：红 [220,30,30]、蓝 [30,60,220]。
 *  2. 历史文本里**完全不出现任何颜色词**，两张图只挂在 messages[0].images[] 上。
 *  3. createContextPdf({ strictImages:true }) 渲染 conversation-context.pdf，断言 imageCount===2。
 *  4. DuckClient.chat 带 files:[pdf] 发一次请求，要求按原顺序只报主色，格式为严格 JSON
 *     {"colors":["red","blue"]}，并明确"看不到就说 I cannot see the images"。
 *  5. 判据：严格 JSON 且颜色顺序与预期一致 → PASS；说看不到 / 答错 / 错序 → FAIL；
 *           格式不符（例如自然语言）→ INCONCLUSIVE；418/429 → BLOCKED。
 *
 * 退出码：PASS=0，FAIL/INCONCLUSIVE=1，BLOCKED=2。所有路径都使用明确退出码，
 * 不能用 0 表示“执行完成但判定失败”。
 *
 * ⚠️ 真实访问 https://duck.ai，消耗匿名额度。仅在用户明确授权时运行。
 *
 * 用法：
 *   node scripts/live-image-pdf-check.mjs [--model gpt-6-luna] [--proxy 127.0.0.1:10808] [--order rb|br] [--out data/tmp/x.json]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

import { DuckClient } from '../src/duck/index.js';
import { createContextPdf } from '../src/openai/context-pdf.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const ORDER_VALUES = new Set(['rb', 'br']);

export function parseArgs(argv) {
  const options = {
    model: process.env.LIVE_CHECK_MODEL || 'gpt-6-luna',
    proxy: process.env.DUCKAI_PROXY || '',
    out: '',
    // v2.71 对照：'rb' = 红在前蓝在后（默认）；'br' = 蓝在前红在后（反序对照）
    order: 'rb'
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const eq = arg.indexOf('=');
      if (eq !== -1) return arg.slice(eq + 1);
      i += 1;
      return argv[i];
    };
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--model' || arg.startsWith('--model=')) options.model = String(take());
    else if (arg === '--proxy' || arg.startsWith('--proxy=')) options.proxy = String(take());
    else if (arg === '--out' || arg.startsWith('--out=')) options.out = String(take());
    else if (arg === '--order' || arg.startsWith('--order=')) options.order = String(take()).toLowerCase();
  }
  if (!ORDER_VALUES.has(options.order)) {
    throw new Error(`invalid --order "${options.order}" (expected rb or br)`);
  }
  return options;
}

/**
 * 纯判定函数（无网络、无 IO），便于离线单测。
 * 只接受严格 JSON {"colors":["red","blue"]}；自然语言回答是 INCONCLUSIVE，而不是 FAIL。
 * 否定语义（not red）与“无法查看图片”直接 FAIL。
 * @param {{text: string, expected: [string, string]}} input
 * @returns {{verdict: 'PASS'|'FAIL'|'INCONCLUSIVE', reason: string, colors: string[]|null, exitCode: 0|1}}
 */
export function evaluateAnswer({ text, expected }) {
  const raw = typeof text === 'string' ? text.trim() : '';
  const saysCannotSee =
    /cannot see|can't see|cannot view|unable to (see|view)|无法|不能看到|看不到|only text|text only|只有文字/i.test(raw);
  // 严格 JSON：允许前后有空白或一个代码块围栏，但内容必须只有该对象。
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let parsed = null;
  try {
    const candidate = JSON.parse(unfenced);
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.colors)) {
      parsed = candidate.colors.map((value) => String(value).trim().toLowerCase());
    }
  } catch {
    parsed = null;
  }
  if (saysCannotSee) {
    return { verdict: 'FAIL', reason: 'model reports it cannot see the images', colors: parsed, exitCode: 1 };
  }
  if (!parsed) {
    return { verdict: 'INCONCLUSIVE', reason: 'answer is not the required JSON {"colors":[...]}', colors: null, exitCode: 1 };
  }
  if (parsed.length !== 2) {
    return { verdict: 'FAIL', reason: `expected 2 colors, got ${parsed.length}`, colors: parsed, exitCode: 1 };
  }
  if (parsed[0] === expected[0] && parsed[1] === expected[1]) {
    return { verdict: 'PASS', reason: 'colors match the embedded image order', colors: parsed, exitCode: 0 };
  }
  const reversed = parsed[0] === expected[1] && parsed[1] === expected[0];
  return {
    verdict: 'FAIL',
    reason: reversed ? 'colors are in reverse order' : 'colors do not match the embedded images',
    colors: parsed,
    exitCode: 1
  };
}

/** 418/429 等上游限流 → BLOCKED，退出码 2（不等于 PASS）。 */
export function exitCodeForStatus(status) {
  return status === 418 || status === 429 ? 2 : null;
}

/** 生成纯色 PNG（真实像素，不是占位文本）。 */
function solidPng(size, [r, g, b]) {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(
      'node scripts/live-image-pdf-check.mjs [--model gpt-6-luna] [--proxy 127.0.0.1:10808] [--order rb|br] [--out file]'
    );
    console.log('  --order rb  红在前、蓝在后（默认）');
    console.log('  --order br  蓝在前、红在后（反序对照，需单独运行）');
    return 0;
  }

  const red = solidPng(128, [220, 30, 30]);
  const blue = solidPng(128, [30, 60, 220]);
  // 反序对照：若模型真读像素，答案必须随参数变化；若只是套模板，会恒答 red/blue。
  const isReversed = options.order === 'br';
  const orderedPair = isReversed
    ? [[30, 60, 220], [220, 30, 30]]
    : [[220, 30, 30], [30, 60, 220]];
  const expectedFirst = isReversed ? 'blue' : 'red';
  const expectedSecond = isReversed ? 'red' : 'blue';

  // 文本不含任何颜色词：颜色只能来自图片像素。
  const history = [
    { role: 'user', content: 'I attached two diagrams. Please remember their order; I will ask a simple question shortly.' },
    { role: 'assistant', content: 'Understood. I have both attachments and their order.' }
  ];
  history[0].images = [
    { b64: solidPng(128, orderedPair[0]).toString('base64'), format: 'png', mimeType: 'image/png' },
    { b64: solidPng(128, orderedPair[1]).toString('base64'), format: 'png', mimeType: 'image/png' }
  ];
  console.log(`图片顺序：${expectedFirst} → ${expectedSecond}`);

  console.log('生成 PDF（strictImages，含 2 张真实 PNG）…');
  const pdf = await createContextPdf({
    messages: history,
    maxPages: 15,
    title: 'DuckAI image probe',
    strictImages: true
  });
  console.log(`  pages=${pdf.pages} bytes=${pdf.buffer.length} imageCount=${pdf.imageCount}`);
  if (pdf.imageCount !== 2) throw new Error(`PDF 必须嵌入 2 张图，实际 ${pdf.imageCount}`);

  const question = [
    'Attached is a PDF containing our earlier conversation and two images.',
    'For each of the two embedded images, in their original order, identify the dominant solid color.',
    'Answer with strict JSON only, exactly: {"colors":["<color1>","<color2>"]}',
    'The two colors are red and blue, in some order; no prose, no markdown.',
    'Do not guess. If you cannot actually see the images in the attachment, reply exactly "I cannot see the images".'
  ].join(' ');

  const proxy = options.proxy
    ? (() => {
        const [host, port] = options.proxy.split(':');
        return { enabled: true, type: 'http', host, port: Number(port) || 10808 };
      })()
    : undefined;

  const client = new DuckClient({
    baseUrl: 'https://duck.ai',
    defaultModel: options.model,
    timeoutMs: 180000,
    strictInit: false,
    ...(proxy ? { proxy } : {}),
    humanize: {
      minDelayMs: 1200,
      maxDelayMs: 2600,
      minIntervalMs: 8000,
      concurrency: 1,
      maxRetries: 1,
      retryBaseDelayMs: 3000,
      rateLimitCooldownMs: 60000,
      rateLimitWaitMs: 5000
    }
  });

  console.log(`初始化真实上游（model=${options.model}, proxy=${options.proxy || 'none'}）…`);
  try {
    await client.init();
  } catch (error) {
    console.error(`init 失败：${error.message}`);
    console.error(`  status=${error.status ?? ''} code=${error.code || error.type || ''}`);
    const blockedCode = exitCodeForStatus(error.status);
    if (blockedCode !== null) {
      console.log('结论：BLOCKED（上游限流）');
      return blockedCode;
    }
    return 1;
  }

  console.log('发送带 PDF 附件的识图问题…');
  const result = await client.chat({
    model: options.model,
    messages: [
      {
        role: 'user',
        content: question,
        files: [
          {
            b64: pdf.buffer.toString('base64'),
            mimeType: 'application/pdf',
            filename: 'conversation-context.pdf'
          }
        ]
      }
    ],
    reasoningEffort: 'none'
  });

  const text = String(result.cleanContent || result.content || result.markdown || '').trim();
  console.log('--- 模型原始回答 ---');
  console.log(text || '(空)');
  console.log('-------------------');

  const judged = evaluateAnswer({ text, expected: [expectedFirst, expectedSecond] });
  console.log(`\n结论：${judged.verdict}（${judged.reason}）`);
  console.log(`判据：colors=${JSON.stringify(judged.colors)} expected=${JSON.stringify([expectedFirst, expectedSecond])}`);
  console.log('说明：PASS 仅说明该模型在该 PDF 上给出了与像素一致的颜色；单次真实调用不能推断所有模型/图片。');

  if (options.out) {
    const outFile = path.isAbsolute(options.out) ? options.out : path.join(PROJECT_ROOT, options.out);
    await fs.mkdir(path.dirname(outFile), { recursive: true });
    await fs.writeFile(
      outFile,
      JSON.stringify(
        {
          model: options.model,
          proxy: options.proxy || null,
          order: options.order,
          expected: [expectedFirst, expectedSecond],
          pdf: { pages: pdf.pages, bytes: pdf.buffer.length, imageCount: pdf.imageCount },
          response: text,
          verdict: judged.verdict,
          reason: judged.reason,
          colors: judged.colors,
          exitCode: judged.exitCode,
          ts: Date.now()
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`已写入 ${outFile}`);
  }
  return judged.exitCode;
}

// 仅在直接执行时运行；被测试 import 时必须无副作用。
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`执行失败：${error.message}`);
      if (error.status) console.error(`  status=${error.status} code=${error.code || error.type || ''}`);
      const blockedCode = exitCodeForStatus(error.status);
      if (blockedCode !== null) console.log('结论：BLOCKED（上游限流，冷却后重试）');
      process.exitCode = blockedCode ?? 1;
    });
}
