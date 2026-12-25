'use strict';
const test = require('node:test');
const assert = require('node:assert');
const R = require('../src/fan-reconcile.js');

test('isExpectedOn：运行态与点动保持算期望开机', () => {
  assert.strictEqual(R.isExpectedOn({ state: 'ON' }, false), true);
  assert.strictEqual(R.isExpectedOn({ state: 'MANUAL_ON' }, false), true);
  assert.strictEqual(R.isExpectedOn({ state: 'OFF' }, false), false);
  assert.strictEqual(R.isExpectedOn({ state: 'OFF' }, true), true);
});

test('computeMismatch：期望停机但 DO1 闭合即不符，手动待发期豁免', () => {
  const hw = { ok: true, stale: false, do1: true, pendingManual: false };
  assert.strictEqual(R.computeMismatch(hw, false), true);
  assert.strictEqual(R.computeMismatch({ ...hw, pendingManual: true }, false), false);
  assert.strictEqual(R.computeMismatch(hw, true), false);
});

test('buildHardwareSnapshot：失败沿用缓存并标记 stale', () => {
  const snap = R.buildHardwareSnapshot({ ok: false, cached: { mask: 1, do1: true, at: 't' } }, { expectedOn: false, hwFailStreak: 1 });
  assert.strictEqual(snap.stale, true);
  assert.strictEqual(snap.do1, true);
  assert.strictEqual(snap.ok, true);
});

test('shouldReconcileStop：期望停机且实际闭合，过冷却后补停', () => {
  const now = 100000;
  const hw = { ok: true, do1: true };
  assert.strictEqual(R.shouldReconcileStop(hw, { expectedOn: false, now, lastReconcileStopAt: now - 6000, transportStatus: {} }), true);
  assert.strictEqual(R.shouldReconcileStop(hw, { expectedOn: false, now, lastReconcileStopAt: now - 1000, transportStatus: {} }), false);
  assert.strictEqual(R.shouldReconcileStop(hw, { expectedOn: true, now, lastReconcileStopAt: 0, transportStatus: {} }), false);
});

test('evaluateReconcileStart：期望开机但断开，连续两拍且过冷却后补开', () => {
  const now = 100000;
  const hw = { ok: true, stale: false, do1: false, pendingManual: false };
  const first = R.evaluateReconcileStart(hw, { expectedOn: true, now, streak: 0, lastAt: 0 });
  assert.strictEqual(first.shouldStart, false);
  assert.strictEqual(first.streak, 1);
  const second = R.evaluateReconcileStart(hw, { expectedOn: true, now, streak: 1, lastAt: 0 });
  assert.strictEqual(second.shouldStart, true);
  assert.strictEqual(second.streak, 0);
});
