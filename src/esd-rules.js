/**
 * 静电判级规则（唯一真源，与 esd-desktop-2.0 同口径）
 * 主进程判级写 CSV、渲染层展示、悬浮球汇总共用同一组阈值与颜色。
 */
'use strict';

const THRESHOLDS = Object.freeze({
  level1: 500,
  level2: 1000,
  level3: 1500,
  fanStart: 1500,
  fanStop: 1200
});

const LEVEL_NAMES = Object.freeze(['正常', '一级报警', '二级报警', '三级报警']);
const LEVEL_COLORS = Object.freeze(['#00d9ff', '#ffd23f', '#ff9f40', '#ff6273']);

const ALARM_V_MAX = 3000;   // ±3000V 量程上限

// 风机停止线相对启动线的迟滞：出厂 1500−1200=300V，避免启动/停止线过近造成反复启停振荡。
const FAN_STOP_HYSTERESIS = THRESHOLDS.level3 - THRESHOLDS.fanStop;

/** 由启动线派生停止线：恒满足 1 ≤ stopV < startV，迟滞 300V（封顶出厂停止线）。 */
function deriveFanStopV(startV) {
  const s = Number(startV);
  if (!Number.isFinite(s) || s <= 1) return 1;
  const stop = Math.min(THRESHOLDS.fanStop, s - FAN_STOP_HYSTERESIS);
  return Math.max(1, Math.min(stop, s - 1));
}

/** 把用户输入规范化为 t1<t2<t3 且都在 [1,3000] 内 */
function normalizeLevels(o, fallback) {
  const src = o && typeof o === 'object' ? o : {};
  const fb = fallback || THRESHOLDS;
  const positive = (v, d) => (Number.isFinite(v) && v > 0 ? Math.min(ALARM_V_MAX, Math.round(v)) : d);
  let t1 = positive(src.level1 != null ? src.level1 : src.t1, fb.level1);
  let t2 = positive(src.level2 != null ? src.level2 : src.t2, fb.level2);
  let t3 = positive(src.level3 != null ? src.level3 : src.t3, fb.level3);
  if (t2 <= t1) t2 = t1 + 1;
  if (t3 <= t2) t3 = t2 + 1;
  if (t3 > ALARM_V_MAX) t3 = ALARM_V_MAX;
  if (t2 >= t3) t2 = t3 - 1;
  if (t1 >= t2) t1 = t2 - 1;
  return { level1: t1, level2: t2, level3: t3 };
}

/**
 * 按静电压（kV）判定报警等级。
 * 规则：|V| = |valueKV * 1000|；>t3 → 3 红 / >t2 → 2 橙 / >t1 → 1 黄 / else → 0。
 */
function gradeByVoltage(valueKV, levels) {
  const kv = Number(valueKV);
  const safeKV = Number.isFinite(kv) ? kv : 0;
  const absVolt = Math.abs(safeKV * 1000);
  const t1 = levels && Number.isFinite(levels.level1) ? levels.level1 : THRESHOLDS.level1;
  const t2 = levels && Number.isFinite(levels.level2) ? levels.level2 : THRESHOLDS.level2;
  const t3 = levels && Number.isFinite(levels.level3) ? levels.level3 : THRESHOLDS.level3;
  let level = 0;
  if (absVolt > t3) level = 3;
  else if (absVolt > t2) level = 2;
  else if (absVolt > t1) level = 1;
  return {
    absVolt: absVolt,
    level: level,
    levelName: LEVEL_NAMES[level],
    color: LEVEL_COLORS[level]
  };
}

/** 风机联动状态机默认参数（确认期/超时/重试/故障自愈），单点版同口径。 */
const DEFAULT_CONFIG = Object.freeze({
  startV: THRESHOLDS.fanStart,
  stopV: THRESHOLDS.fanStop,
  tOnMs: 100,
  tOffMs: 300,
  tMaxRunMs: 60000,
  tDataTimeoutMs: 5000,
  cmdRetry: 3,
  faultRecoverMs: 8000
});

/** 是否满足启动条件：absVolt > cfg.startV。 */
function shouldStart(absVolt, cfg) {
  const startV = cfg && Number.isFinite(cfg.startV) ? cfg.startV : DEFAULT_CONFIG.startV;
  const v = Number(absVolt);
  return Number.isFinite(v) && v > startV;
}

/** 是否满足停止条件：absVolt < cfg.stopV。 */
function shouldStop(absVolt, cfg) {
  const stopV = cfg && Number.isFinite(cfg.stopV) ? cfg.stopV : DEFAULT_CONFIG.stopV;
  const v = Number(absVolt);
  return Number.isFinite(v) && v < stopV;
}

module.exports = {
  gradeByVoltage,
  normalizeLevels,
  deriveFanStopV,
  shouldStart,
  shouldStop,
  THRESHOLDS,
  DEFAULT_CONFIG,
  LEVEL_NAMES,
  LEVEL_COLORS,
  ALARM_V_MAX
};
