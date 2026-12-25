'use strict';

/**
 * ZKFL/gz-show MQTT 报文构造（多路版）。
 *
 * 字段口径与单点工具 esd-desktop-2.0 保持一致：
 * - 输入帧来自 modbus-link：value(kV) / raw / temperature / humidity / level / date；
 * - cfg 为「全局 MQTT 默认值 + 本路身份覆盖」合并后的有效配置；
 * - 未确认语义的第二路电压、转速按 0 占位，不伪装成设备实测值。
 */

const SENSOR_STATUSES = Object.freeze({
  COM_DISCONNECT: 0,
  IP_DISCONNECT: 1,
  SENSOR_TIMEOUT: 2,
  CONNECT: 3,
  DISCONNECT: 4,
  VALID_DATA: 5,
  VALID_DATA_NO_SAVE: 6,
  DEFAULT: 7
});

const SENSOR_STATUS_NAMES = Object.freeze({
  0: 'ComDisconnect',
  1: 'IpDisconnect',
  2: 'SensorTimeout',
  3: 'Connect',
  4: 'Disconnect',
  5: 'ValidData',
  6: 'ValidDataNoSave',
  7: 'Defult' // 厂商协议原始拼写，不“纠正”为 Default。
});

function pad2(n) { return String(n).padStart(2, '0'); }

/** 带本地时区偏移的 ISO 时间，例如 2026-12-25T10:02:10.123+08:00。 */
function formatLocalIso(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}` +
    `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
}

/** YYYY-MM-DD HH:mm:ss。 */
function formatLocalDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 优先解析帧内本地时间字符串，避免带时区字符串被错误按 UTC 解析。 */
function resolveFrameDate(data, fallbackNow) {
  const raw = data && data.date;
  if (typeof raw === 'string' && raw.trim()) {
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/);
    if (m) {
      const [, y, mo, da, h, mi, s, ms] = m;
      const d = new Date(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(s), Number((ms || '0').padEnd(3, '0')));
      if (!Number.isNaN(d.getTime())) return d;
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallbackNow instanceof Date ? fallbackNow : new Date();
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function formatFixed(value, decimals) {
  return roundTo(toFiniteNumber(value), decimals).toFixed(decimals);
}

function identityFields(cfg, data = {}) {
  const sensorNumber = String(cfg.sensorNumber || data.sensorNumber || data.deviceId || '').trim();
  return {
    lineId: String(cfg.lineId || ''),
    name: String(cfg.name || ''),
    unitId: String(cfg.unitId || ''),
    subUnitId: String(cfg.subUnitId || ''),
    svid: String(cfg.svid || ''),
    dvid: String(cfg.dvid || ''),
    sensorNumber
  };
}

function firstNonEmptyString(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}

function firstPositiveInteger(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

/**
 * 解析传感器链路元数据。显式 MQTT 配置（deviceIp/devicePort）优先，
 * 留空则跟随当前采集连接（options.ip/port）。与单点版口径一致。
 */
function resolveDeviceEndpoint(cfg = {}, options = {}) {
  return {
    ip: firstNonEmptyString(options.ip, cfg.deviceIp),
    port: firstPositiveInteger(options.port, cfg.devicePort)
  };
}

/** 校验并收敛三级阈值：0 < level1 < level2 < level3 ≤ 3000；null 表示撤销上报。 */
function normalizeAlarmLevels(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const level1 = Number(value.level1);
  const level2 = Number(value.level2);
  const level3 = Number(value.level3);
  if (!Number.isFinite(level1) || !Number.isFinite(level2) || !Number.isFinite(level3) ||
    !(level1 > 0 && level1 < level2 && level2 < level3 && level3 <= 3000)) {
    return undefined;
  }
  return { level1: Math.round(level1), level2: Math.round(level2), level3: Math.round(level3) };
}

/**
 * 构造 SensorData。
 * @param {object} data 采集帧 {value, raw, temperature, humidity, level, date, deviceId...}
 * @param {object} cfg 有效 MQTT 配置（全局默认 + 本路身份）
 * @param {object} options alarmLevel/needSave/addr/ip/port/alarmLevels/deviceType/receivedAt
 */
function buildSensorData(data, cfg = {}, options = {}) {
  const frame = data && typeof data === 'object' ? data : {};
  const now = options.receivedAt instanceof Date ? options.receivedAt : new Date();
  const timestamp = resolveFrameDate(frame, now);

  const decimals = Math.max(0, Math.min(6, Number(cfg.voltageDecimals) || 3));
  const scale = Number.isFinite(Number(cfg.voltageScale)) && Number(cfg.voltageScale) > 0
    ? Number(cfg.voltageScale) : 1000;
  const unit = cfg.voltageUnit ? String(cfg.voltageUnit) : 'V';

  const voltage = toFiniteNumber(frame.value, 0) * scale;
  const voltageRounded = roundTo(voltage, decimals);
  const raw = Number.isFinite(Number(frame.raw)) ? Number(frame.raw) : voltageRounded;

  const alarmLevel = [0, 1, 2, 3].includes(Number(options.alarmLevel))
    ? Number(options.alarmLevel)
    : [0, 1, 2, 3].includes(Number(frame.level)) ? Number(frame.level) : 0;
  const needSave = typeof options.needSave === 'boolean' ? options.needSave : !!cfg.saveCsv;
  const addr = Number.isFinite(Number(options.addr)) ? Number(options.addr) : toFiniteNumber(cfg.addr, 1);

  const alarmLevels = options.alarmLevels === undefined ? undefined : normalizeAlarmLevels(options.alarmLevels);
  // 数值映射开关（与单点版一致；默认 origin=原始值、elecO/field=换算电压）：
  // fieldSource=raw 时 field 取原始值；electrostaticAsElecO=false 时 elecO 取原始值；
  // rawAsOrigin=false 时 origin 取换算电压。
  const field = cfg.fieldSource === 'raw' ? raw : voltageRounded;
  const elecO = cfg.electrostaticAsElecO === false ? raw : voltageRounded;
  const origin = cfg.rawAsOrigin === false ? voltageRounded : raw;
  const endpoint = resolveDeviceEndpoint(cfg, options);

  return {
    msgType: 'SensorData',
    machineId: String(cfg.machineId || ''),
    datetime: formatLocalIso(timestamp),
    datetimeStr: formatLocalDateTime(timestamp),
    ...identityFields(cfg, frame),
    stat: needSave ? SENSOR_STATUSES.VALID_DATA : SENSOR_STATUSES.VALID_DATA_NO_SAVE,
    elecStr: formatFixed(voltageRounded, decimals),
    elecStrUnit: `${formatFixed(voltageRounded, decimals)} ${unit}`,
    elecStrSecond: formatFixed(0, 1),
    elecStrUnitSecond: `${formatFixed(0, 1)} ${unit}`,
    rotateStr: '0',
    needSave,
    elecO: roundTo(elecO, decimals),
    elec: voltageRounded,
    field: roundTo(field, decimals),
    origin: roundTo(origin, decimals),
    alarmLevel,
    ...(alarmLevels === undefined ? {} : { alarmLevels }),
    addr,
    ip: endpoint.ip,
    port: endpoint.port,
    deviceType: firstNonEmptyString(options.deviceType, cfg.deviceType),
    rotateSpeed: 0,
    temp: Number.isFinite(Number(frame.temperature)) ? roundTo(Number(frame.temperature), 2) : 0,
    humi: Number.isFinite(Number(frame.humidity)) ? roundTo(Number(frame.humidity), 2) : 0
  };
}

function buildSensorStat(state, cfg = {}, options = {}) {
  const code = Number(state);
  const validState = Number.isInteger(code) && SENSOR_STATUS_NAMES[code] ? code : SENSOR_STATUSES.DEFAULT;
  const now = options.receivedAt instanceof Date ? options.receivedAt : new Date();
  return {
    msgType: 'SensorStat',
    machineId: String(cfg.machineId || ''),
    datetime: formatLocalIso(now),
    sensorNumber: String(cfg.sensorNumber || options.sensorNumber || ''),
    state: validState,
    stateName: SENSOR_STATUS_NAMES[validState],
    error: options.error ? String(options.error) : ''
  };
}

module.exports = {
  SENSOR_STATUSES,
  SENSOR_STATUS_NAMES,
  formatLocalIso,
  formatLocalDateTime,
  resolveFrameDate,
  resolveDeviceEndpoint,
  normalizeAlarmLevels,
  buildSensorData,
  buildSensorStat
};
