/**
 * 风机硬件对账纯算法（fan-reconcile）
 *
 * 把 1Hz 读 DO 对账里“易出错、最该测”的判定逻辑抽成纯函数，管理器只负责取数与
 * 副作用（发帧/广播），判定全部委托这里：
 *   - ON_STATES：视为“软件期望开机”的状态集合
 *   - isExpectedOn：点动保持(state='OFF' 但 testHoldOn)也算期望开机
 *   - isManualPending：手动指令待重发期间豁免 mismatch
 *   - computeMismatch：期望与实际 DO1 不符（需 ok 且非 stale 且非 pending）
 *   - buildHardwareSnapshot：由 readDoStatus 结果构造广播快照（含 stale 沿用缓存）
 *   - shouldReconcileStop：期望停机但 DO1 闭合 → 过宽限/冷却后补停
 *   - evaluateReconcileStart：期望开机但 DO1 断开 → 连续 N 拍 + 冷却后补开
 */
'use strict';

const ON_STATES = Object.freeze(['ON', 'MANUAL_ON', 'START_PENDING', 'STOP_PENDING']);
const RECONCILE_GRACE_MS = 2500;
const RECONCILE_COOLDOWN_MS = 5000;
const RECONCILE_START_MISS = 2;
const HW_FAIL_ALERT_STREAK = 3;

function isExpectedOn(controllerState, testHoldOn) {
  if (testHoldOn) return true;
  return ON_STATES.indexOf(controllerState && controllerState.state) >= 0;
}

function isManualPending(controllerState) {
  return !!(controllerState && controllerState.pendingManual);
}

function computeMismatch(hw, expectedOn) {
  const pending = !!(hw && hw.pendingManual);
  return !pending && !!(hw && hw.ok) && !(hw && hw.stale) && (!!(hw && hw.do1) !== !!expectedOn);
}

function buildHardwareSnapshot(r, ctx) {
  const c = ctx || {};
  const rr = r || {};
  const cached = rr.cached || {};
  const stale = !rr.ok && !!rr.cached && c.hwFailStreak < HW_FAIL_ALERT_STREAK;
  const hw = {
    ok: stale || !!rr.ok,
    stale: stale,
    simulated: false,
    mask: rr.ok ? rr.mask : (cached.mask || null),
    do1: rr.ok ? rr.do1 : !!cached.do1,
    do2: rr.ok ? rr.do2 : !!cached.do2,
    do3: rr.ok ? rr.do3 : !!cached.do3,
    do4: rr.ok ? rr.do4 : !!cached.do4,
    at: rr.ok ? rr.at : (cached.at || null),
    error: rr.error || '',
    expectedOn: c.expectedOn,
    pendingManual: c.pendingManual,
    lastStartReconcileAt: c.lastStartReconcileAt || null,
    lastStopReconcileAt: c.lastStopReconcileAt || null
  };
  hw.mismatch = computeMismatch(hw, c.expectedOn);
  return hw;
}

function shouldReconcileStop(hw, ctx) {
  const c = ctx || {};
  if (!hw || !hw.ok || !hw.do1) return false;
  if (c.expectedOn) return false;
  const now = c.now;
  if (now - c.lastReconcileStopAt < RECONCILE_COOLDOWN_MS) return false;
  const st = c.transportStatus || {};
  const lastOff = st.lastOffAt || 0;
  const hwTs = st.lastDoStatus ? (st.lastDoStatus.ts || 0) : 0;
  if (lastOff && hwTs < lastOff && now - lastOff < RECONCILE_GRACE_MS) return false;
  return true;
}

function evaluateReconcileStart(hw, ctx) {
  const c = ctx || {};
  if (!hw || !hw.ok || hw.stale) return { shouldStart: false, streak: c.streak || 0, lastAt: c.lastAt || 0 };
  if (!c.expectedOn || hw.do1) return { shouldStart: false, streak: 0, lastAt: c.lastAt || 0 };
  if (hw.pendingManual) return { shouldStart: false, streak: c.streak || 0, lastAt: c.lastAt || 0 };
  const streak = (c.streak || 0) + 1;
  if (streak < RECONCILE_START_MISS) return { shouldStart: false, streak, lastAt: c.lastAt || 0 };
  if (c.now - (c.lastAt || 0) < RECONCILE_COOLDOWN_MS) return { shouldStart: false, streak, lastAt: c.lastAt || 0 };
  return { shouldStart: true, streak: 0, lastAt: c.now };
}

module.exports = {
  ON_STATES,
  RECONCILE_GRACE_MS,
  RECONCILE_COOLDOWN_MS,
  RECONCILE_START_MISS,
  HW_FAIL_ALERT_STREAK,
  isExpectedOn,
  isManualPending,
  computeMismatch,
  buildHardwareSnapshot,
  shouldReconcileStop,
  evaluateReconcileStart
};
