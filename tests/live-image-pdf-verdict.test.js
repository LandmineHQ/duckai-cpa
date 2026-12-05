/**
 * v2.71 真实上游验收脚本的**离线**判定单元测试。
 *
 * 只测 `scripts/live-image-pdf-check.mjs` 导出的纯函数（verdict / exit code），
 * 不触发 `main()`，不访问 duck.ai。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateAnswer, exitCodeForStatus, parseArgs } from '../scripts/live-image-pdf-check.mjs';

test('evaluateAnswer：严格 JSON 且顺序正确 → PASS(0)', () => {
  const result = evaluateAnswer({ text: '{"colors":["red","blue"]}', expected: ['red', 'blue'] });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.colors, ['red', 'blue']);
});

test('evaluateAnswer：反序对照下顺序正确 → PASS(0)', () => {
  const result = evaluateAnswer({ text: '{"colors":["blue","red"]}', expected: ['blue', 'red'] });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.exitCode, 0);
});

test('evaluateAnswer：顺序颠倒 → FAIL(1)，不能因“提到两种颜色”判 PASS', () => {
  const result = evaluateAnswer({ text: '{"colors":["blue","red"]}', expected: ['red', 'blue'] });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.exitCode, 1);
  assert.match(result.reason, /reverse order/i);
});

test('evaluateAnswer：自然语言回答（旧格式 1: red 2: blue）→ INCONCLUSIVE(1)，不当作读图失败', () => {
  const result = evaluateAnswer({ text: '1: red 2: blue', expected: ['red', 'blue'] });
  assert.equal(result.verdict, 'INCONCLUSIVE');
  assert.equal(result.exitCode, 1);
});

test('evaluateAnswer：明确说看不到 → FAIL(1)，即使同时给出猜测', () => {
  const result = evaluateAnswer({
    text: 'I cannot see the images. {"colors":["red","blue"]}',
    expected: ['red', 'blue']
  });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.exitCode, 1);
});

test('evaluateAnswer：颜色数量不足 → FAIL(1)；空输入 → INCONCLUSIVE(1)', () => {
  assert.equal(evaluateAnswer({ text: '{"colors":["red"]}', expected: ['red', 'blue'] }).verdict, 'FAIL');
  assert.equal(evaluateAnswer({ text: '', expected: ['red', 'blue'] }).verdict, 'INCONCLUSIVE');
});

test('evaluateAnswer：代码块围栏内的 JSON 可解析；可选大小写/空格', () => {
  const result = evaluateAnswer({
    text: '```json\n{"colors":[" Red ","BLUE"]}\n```',
    expected: ['red', 'blue']
  });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.colors, ['red', 'blue']);
});

test('exitCodeForStatus：418/429 → 2(BLOCKED)，其余 → null', () => {
  assert.equal(exitCodeForStatus(418), 2);
  assert.equal(exitCodeForStatus(429), 2);
  assert.equal(exitCodeForStatus(500), null);
  assert.equal(exitCodeForStatus(undefined), null);
});

test('parseArgs：order 只接受 rb/br；非法值明确报错；help 不触发上游', () => {
  assert.equal(parseArgs([]).order, 'rb');
  assert.equal(parseArgs(['--order', 'br']).order, 'br');
  assert.equal(parseArgs(['--order=RB']).order, 'rb');
  assert.throws(() => parseArgs(['--order=xyz']), /invalid --order/i);
  assert.equal(parseArgs(['--help']).help, true);
});
