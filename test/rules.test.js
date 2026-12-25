'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  gradeByVoltage, normalizeLevels, deriveFanStopV, shouldStart, shouldStop, THRESHOLDS
} = require('../src/esd-rules.js');

test('gradeByVoltage 按绝对电压分三级，负电压取绝对值', () => {
  assert.strictEqual(gradeByVoltage(0.2, THRESHOLDS).level, 0);
  assert.strictEqual(gradeByVoltage(0.6, THRESHOLDS).level, 1);
  assert.strictEqual(gradeByVoltage(1.1, THRESHOLDS).level, 2);
  assert.strictEqual(gradeByVoltage(1.6, THRESHOLDS).level, 3);
  assert.strictEqual(gradeByVoltage(-1.6, THRESHOLDS).level, 3);
  assert.strictEqual(gradeByVoltage(-0.6, THRESHOLDS).level, 1);
});

test('normalizeLevels 强制 t1<t2<t3 并钳制量程', () => {
  const lv = normalizeLevels({ level1: 1500, level2: 1000, level3: 500, level3: 99999 });
  assert.ok(lv.level1 < lv.level2 && lv.level2 < lv.level3);
  assert.ok(lv.level3 <= 3000);
});

test('deriveFanStopV 保持迟滞且 stopV < startV', () => {
  assert.strictEqual(deriveFanStopV(1500), 1200);
  const stop = deriveFanStopV(610);
  assert.ok(stop < 610 && stop >= 1);
  assert.strictEqual(deriveFanStopV(0), 1);
});

test('shouldStart / shouldStop 边界比较为严格不等号', () => {
  const cfg = { startV: 1500, stopV: 1200 };
  assert.strictEqual(shouldStart(1501, cfg), true);
  assert.strictEqual(shouldStart(1500, cfg), false);
  assert.strictEqual(shouldStop(1199, cfg), true);
  assert.strictEqual(shouldStop(1200, cfg), false);
});
