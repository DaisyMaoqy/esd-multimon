/**
 * Electron 主进程 —— 多路静电传感器（经串口服务器 Modbus-RTU over TCP）
 *
 * 与单机直连版（esd-desktop）的差异：
 *   - 不再用 serialport 子进程；TCP 用 Node 内置 net，直接在本进程并发管理多条链路。
 *   - 一条串口服务器 = 一条链路，链路内多从站串行轮询，链路之间完全并行。
 *   - 每个通道支持独立报警阈值覆盖，未覆盖则用全局阈值；主进程统一判级并写 CSV。
 *   - 界面：总览表 + 单路详情 + 悬浮球多路总览。
 */
'use strict';

const { app, BrowserWindow, ipcMain, screen, Menu, Tray } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { ModbusTcpLink, MockLink } = require('./src/modbus-link');
const { gradeByVoltage, normalizeLevels, deriveFanStopV, ALARM_V_MAX, THRESHOLDS, LEVEL_NAMES, LEVEL_COLORS } = require('./src/esd-rules');
const { createMqttService, testMqttConnection } = require('./src/mqtt-service');
const { buildSensorData, buildSensorStat } = require('./src/mqtt-payload');
const {
  buildAnalogIoState, buildAnalogIoBindingsRet, buildSensorConfigRet, buildMqttConfigReports
} = require('./src/mqtt-io-payload');
const { createMqttCommandRouter } = require('./src/mqtt-command-router');
const { FanManager } = require('./src/fan-manager');

let win = null;
let floatWin = null;
let quitting = false;
let tray = null;       // 系统托盘：主窗口隐藏后仍能看到程序在运行并退出

const links = new Map();          // linkId -> link 实例
const devices = new Map();        // deviceId -> 最新状态快照
let deviceMeta = new Map();       // deviceId -> 链路元信息（host/port/linkId/label/slave）
let config = null;                // 当前完整配置（含 links / levels / beep）
let csvPath = null;
let csvRowCount = 0;
let linkStatusMap = new Map();    // linkId -> {connected,msg,host,port}
let renderTimer = null;           // 渲染聚合推送节流
let dirty = false;

// ---------- MQTT 上报 ----------
let mqttService = null;
let mqttPublishTimer = null;
let mqttLastPublishAt = 0;
const mqttPending = new Map();    // deviceId -> {frame, meta, at} 最新待发帧

// ---------- 继电器（风机）池 ----------
let fanManager = null;

// ---------- 数据根目录 ----------
function dataRoot() {
  return app.isPackaged ? app.getPath('userData') : app.getAppPath();
}
function configPath() {
  return path.join(dataRoot(), 'ESD-CONFIG', 'multi-config.json');
}
function csvBaseDir() {
  return path.join(dataRoot(), 'ESD-CSV');
}
function pad(n, len) { return String(n).padStart(len || 2, '0'); }

// ---------- 配置：默认示例 + 读写 ----------
const DEFAULT_MQTT_CONFIG = {
  enabled: false,
  protocol: 'mqtt',                 // mqtt | mqtts
  host: '',
  port: 1883,
  clientId: '',                     // 留空时由主进程按机器名/设备号生成
  machineId: 'machine-001',
  username: '',
  password: '',
  publishTopic: 'esd/sensor/data',
  subscribeTopic: 'esd/sensor/command',
  qos: 0,
  retain: false,
  reconnectIntervalMs: 5000,
  connectTimeoutMs: 5000,
  keepaliveSec: 60,
  cleanSession: true,
  publishIntervalMs: 0,             // 0=每帧发布；>0 按最新值节流
  publishStatus: true,
  reportAlarmLevels: true,
  reportSensorConfig: true,
  reportIoBindings: true,
  reportIoState: true,
  ioPollIntervalMs: 1000,           // DO 状态轮询/上报周期
  lineId: '', unitId: '', subUnitId: '', svid: '', dvid: '',
  deviceType: '',
  voltageScale: 1000, voltageUnit: 'V', voltageDecimals: 3,
  rawAsOrigin: true,              // origin 映射寄存器原始值
  electrostaticAsElecO: true,     // elecO 映射换算后的静电值（false 时取原始值）
  fieldSource: 'voltage'          // voltage | raw；field 取换算电压或原始值
};

const DEFAULT_RELAY_CONFIG = {
  enabled: true,
  host: '', port: 3022,
  slaveId: 1, doIndex: 1,
  connectTimeout: 3000, reconnectMs: 5000,
  invertLogic: true                // 现场风机多接继电器常闭触点
};

const DEFAULT_CONFIG = {
  globalLevels: { ...THRESHOLDS },
  beep: true,
  mqtt: { ...DEFAULT_MQTT_CONFIG },
  relays: [],
  links: [
    {
      linkId: 'L1', host: '192.168.1.174', port: 4001,
      interval: 1000, timeout: 2000, retries: 1, mock: true,
      slaves: [
        { slave: 1, deviceId: 'ESD-01', label: '工位A-入口' },
        { slave: 2, deviceId: 'ESD-02', label: '工位A-装配' },
        { slave: 3, deviceId: 'ESD-03', label: '工位B-贴片' }
      ]
    },
    {
      linkId: 'L2', host: '192.168.1.175', port: 4001,
      interval: 1000, timeout: 2000, retries: 1, mock: true,
      slaves: [
        { slave: 1, deviceId: 'ESD-04', label: '工位B-检测' },
        { slave: 2, deviceId: 'ESD-05', label: '包装线-1' },
        { slave: 3, deviceId: 'ESD-06', label: '包装线-2' }
      ]
    }
  ]
};

function allSlaves(cfg) {
  const out = [];
  for (const l of (cfg.links || [])) {
    for (const s of (l.slaves || [])) {
      out.push({
        deviceId: s.deviceId || `${l.linkId}-${s.slave}`,
        label: s.label || s.deviceId || `从站${s.slave}`,
        linkId: l.linkId, host: l.host, port: l.port, slave: s.slave,
        levels: s.levels || null,
        relayId: s.relayId || '',
        identity: s.identity || null
      });
    }
  }
  return out;
}

// ---------- MQTT / 继电器 / 风机阈值 归一化 ----------
function asTrimmedStr(v, fb) { return typeof v === 'string' ? v.trim() : (fb || ''); }
function asBoundedInt(v, min, max, fb) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function asBool(v, fb) { return typeof v === 'boolean' ? v : fb; }

function normalizeMqttConfig(src) {
  const s = src && typeof src === 'object' ? src : {};
  const d = DEFAULT_MQTT_CONFIG;
  const cfg = { ...d };
  cfg.enabled = asBool(s.enabled, d.enabled);
  cfg.protocol = s.protocol === 'mqtts' ? 'mqtts' : 'mqtt';
  cfg.host = asTrimmedStr(s.host, d.host);
  cfg.port = asBoundedInt(s.port, 1, 65535, d.port);
  cfg.clientId = asTrimmedStr(s.clientId, d.clientId);
  cfg.machineId = asTrimmedStr(s.machineId, d.machineId);
  cfg.username = asTrimmedStr(s.username, d.username);
  cfg.password = typeof s.password === 'string' ? s.password : d.password; // 密码允许空格，不 trim
  cfg.publishTopic = asTrimmedStr(s.publishTopic, d.publishTopic);
  cfg.subscribeTopic = asTrimmedStr(s.subscribeTopic, d.subscribeTopic);
  cfg.qos = asBoundedInt(s.qos, 0, 2, d.qos);
  cfg.retain = asBool(s.retain, d.retain);
  cfg.reconnectIntervalMs = asBoundedInt(s.reconnectIntervalMs, 1000, 600000, d.reconnectIntervalMs);
  cfg.connectTimeoutMs = asBoundedInt(s.connectTimeoutMs, 1000, 60000, d.connectTimeoutMs);
  cfg.keepaliveSec = asBoundedInt(s.keepaliveSec, 10, 600, d.keepaliveSec);
  cfg.cleanSession = asBool(s.cleanSession, d.cleanSession);
  cfg.publishIntervalMs = asBoundedInt(s.publishIntervalMs, 0, 600000, d.publishIntervalMs);
  cfg.publishStatus = asBool(s.publishStatus, d.publishStatus);
  cfg.reportAlarmLevels = asBool(s.reportAlarmLevels, d.reportAlarmLevels);
  cfg.reportSensorConfig = asBool(s.reportSensorConfig, d.reportSensorConfig);
  cfg.reportIoBindings = asBool(s.reportIoBindings, d.reportIoBindings);
  cfg.reportIoState = asBool(s.reportIoState, d.reportIoState);
  cfg.ioPollIntervalMs = asBoundedInt(s.ioPollIntervalMs, 200, 600000, d.ioPollIntervalMs);
  cfg.lineId = asTrimmedStr(s.lineId, d.lineId);
  cfg.unitId = asTrimmedStr(s.unitId, d.unitId);
  cfg.subUnitId = asTrimmedStr(s.subUnitId, d.subUnitId);
  cfg.svid = asTrimmedStr(s.svid, d.svid);
  cfg.dvid = asTrimmedStr(s.dvid, d.dvid);
  cfg.deviceType = asTrimmedStr(s.deviceType, d.deviceType);
  cfg.voltageScale = Number.isFinite(Number(s.voltageScale)) && Number(s.voltageScale) > 0
    ? Number(s.voltageScale) : d.voltageScale;
  cfg.voltageUnit = asTrimmedStr(s.voltageUnit, d.voltageUnit) || 'V';
  cfg.voltageDecimals = asBoundedInt(s.voltageDecimals, 0, 6, d.voltageDecimals);
  cfg.rawAsOrigin = asBool(s.rawAsOrigin, d.rawAsOrigin);
  cfg.electrostaticAsElecO = asBool(s.electrostaticAsElecO, d.electrostaticAsElecO);
  cfg.fieldSource = s.fieldSource === 'raw' ? 'raw' : 'voltage';
  return cfg;
}

/** 风机启停阈值：manualSet=false 跟随三级报警线；stopV 按迟滞派生并保证 < startV。 */
function normalizeFanThreshold(src, alarmLevels) {
  const s = src && typeof src === 'object' ? src : {};
  const manualSet = !!s.manualSet;
  const t3 = alarmLevels && Number.isFinite(alarmLevels.level3) ? alarmLevels.level3 : THRESHOLDS.level3;
  const clamp = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0
    ? Math.min(ALARM_V_MAX, Math.round(Number(v))) : d);
  let startV = manualSet ? clamp(s.startV, THRESHOLDS.fanStart) : t3;
  let stopV = manualSet ? clamp(s.stopV, THRESHOLDS.fanStop) : deriveFanStopV(t3);
  if (stopV >= startV) stopV = Math.max(1, startV - 1);
  return { startV, stopV, manualSet };
}

function normalizeRelay(s, index, alarmLevels) {
  const o = s && typeof s === 'object' ? s : {};
  const d = DEFAULT_RELAY_CONFIG;
  const relayId = asTrimmedStr(o.relayId, `R${index + 1}`);
  return {
    relayId,
    enabled: asBool(o.enabled, d.enabled),
    host: asTrimmedStr(o.host, d.host),
    port: asBoundedInt(o.port, 1, 65535, d.port),
    slaveId: asBoundedInt(o.slaveId, 1, 255, d.slaveId),
    doIndex: asBoundedInt(o.doIndex, 1, 4, d.doIndex),
    connectTimeout: asBoundedInt(o.connectTimeout, 200, 60000, d.connectTimeout),
    reconnectMs: asBoundedInt(o.reconnectMs, 1000, 600000, d.reconnectMs),
    invertLogic: asBool(o.invertLogic, d.invertLogic),
    fanThreshold: normalizeFanThreshold(o.fanThreshold, alarmLevels)
  };
}

function normalizeIdentity(o, fb) {
  const s = o && typeof o === 'object' ? o : {};
  const str = v => (typeof v === 'string' ? v.trim() : '');
  const devicePort = (s.devicePort === '' || s.devicePort == null)
    ? null
    : (Number.isFinite(Number(s.devicePort))
      ? Math.min(1000000, Math.max(1, Math.round(Number(s.devicePort)))) : null);
  return {
    sensorNumber: str(s.sensorNumber) || (fb.deviceId || ''),
    name: str(s.name) || (fb.label || ''),
    lineId: str(s.lineId),
    unitId: str(s.unitId),
    subUnitId: str(s.subUnitId),
    svid: str(s.svid),
    dvid: str(s.dvid),
    addr: asBoundedInt(s.addr, 1, 247, fb.slave || 1),
    deviceType: str(s.deviceType),
    deviceIp: str(s.deviceIp),
    devicePort
  };
}

// 历史 bug：采集状态下保存配置会把运行中的 deviceId 误判为冲突，反复叠加 `_<base36时间戳><序号>`。
// 这里在读取配置时剥掉这些后缀，恢复成用户填写的短 ID；真正的重复再按链路/从站生成短后缀。
function stripLegacyIdSuffix(id) {
  return String(id || '').replace(/(?:_[a-z0-9]{8,}\d)+$/i, '');
}
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cfg = {
    globalLevels: normalizeLevels(src.globalLevels, THRESHOLDS),
    beep: typeof src.beep === 'boolean' ? src.beep : true,
    mqtt: normalizeMqttConfig(src.mqtt),
    relays: [],
    links: []
  };
  // 继电器池：编号去重，避免绑定引用到歧义条目
  const relaySeen = new Set();
  (Array.isArray(src.relays) ? src.relays : []).forEach((r, ri) => {
    const relay = normalizeRelay(r, ri, cfg.globalLevels);
    if (relaySeen.has(relay.relayId)) {
      let n = 2;
      while (relaySeen.has(`${relay.relayId}_${n}`)) n++;
      relay.relayId = `${relay.relayId}_${n}`;
    }
    relaySeen.add(relay.relayId);
    cfg.relays.push(relay);
  });
  const linksIn = Array.isArray(src.links) && src.links.length ? src.links : DEFAULT_CONFIG.links;
  const seen = new Set();
  linksIn.forEach((l, li) => {
    const linkId = String(l.linkId || ('L' + (li + 1)));
    const slaves = Array.isArray(l.slaves) ? l.slaves : [];
    const cleanSlaves = [];
    slaves.forEach((s, si) => {
      let slaveId = parseInt(s.slave, 10);
      if (!Number.isFinite(slaveId) || slaveId < 1 || slaveId > 247) slaveId = si + 1;
      // 剥掉历史叠加的时间戳后缀，恢复短 ID；运行中的 devices 不作为冲突依据，
      // 否则每次保存配置都会给自己已存在的 ID 再加一次后缀。
      let deviceId = stripLegacyIdSuffix(s.deviceId) || `${linkId}-${slaveId}`;
      if (seen.has(deviceId) || cleanSlaves.some(x => x.deviceId === deviceId)) {
        // 配置内确实重复：用链路+从站生成短且稳定的后缀，不再用时间戳
        const suffix = `${linkId}-${slaveId}`;
        let n = 2;
        deviceId = `${deviceId}_${suffix}`;
        while (seen.has(deviceId) || cleanSlaves.some(x => x.deviceId === deviceId)) {
          deviceId = `${deviceId}_${suffix}_${n++}`;
        }
      }
      seen.add(deviceId);
      const label = String(s.label || deviceId);
      const rawRelayId = String(s.relayId || '');
      const item = {
        slave: slaveId,
        deviceId,
        label,
        // 悬空的继电器引用按未绑定处理，避免指向不存在的条目
        relayId: relaySeen.has(rawRelayId) ? rawRelayId : '',
        identity: normalizeIdentity(s.identity, { slave: slaveId, deviceId, label })
      };
      if (s.levels && typeof s.levels === 'object') item.levels = normalizeLevels(s.levels, cfg.globalLevels);
      cleanSlaves.push(item);
    });
    cfg.links.push({
      linkId,
      host: String(l.host || '127.0.0.1'),
      port: Math.min(65535, Math.max(1, parseInt(l.port, 10) || 4001)),
      interval: Math.max(200, parseInt(l.interval, 10) || 1000),
      timeout: Math.max(200, parseInt(l.timeout, 10) || 2000),
      retries: Math.max(0, parseInt(l.retries, 10) || 1),
      mock: !!l.mock,
      // 离线链路不建实例、不采集；未设置时默认连线，存量配置不受影响
      enabled: typeof l.enabled === 'boolean' ? l.enabled : true,
      slaves: cleanSlaves
    });
  });
  return cfg;
}

function loadConfig() {
  try {
    if (fs.existsSync(configPath())) {
      return normalizeConfig(JSON.parse(fs.readFileSync(configPath(), 'utf8')));
    }
  } catch (e) { /* 损坏则回落默认 */ }
  return normalizeConfig(DEFAULT_CONFIG);
}

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8');
    return true;
  } catch (e) {
    sendToRenderer('app-error', '保存配置失败：' + e.message);
    return false;
  }
}

// ---------- 判级（每路阈值覆盖优先，其次全局） ----------
function levelsFor(deviceId) {
  for (const l of config.links) {
    for (const s of l.slaves) {
      if (s.deviceId === deviceId && s.levels) return s.levels;
    }
  }
  return config.globalLevels;
}

// ---------- MQTT 服务与发布 ----------
function broadcastMqttConfig() { sendToRenderer('mqtt-config', config.mqtt); }
function broadcastMqttStatus(status) {
  const snap = status || (mqttService ? mqttService.getSnapshot() : {
    enabled: !!config.mqtt.enabled, state: config.mqtt.enabled ? 'idle' : 'disabled',
    connected: false, host: config.mqtt.host, port: config.mqtt.port,
    publishTopic: config.mqtt.publishTopic, qos: config.mqtt.qos, lastError: ''
  });
  sendToRenderer('mqtt-status', snap);
}

function ensureMqttService() {
  if (!mqttService) {
    mqttService = createMqttService({
      config: config.mqtt,
      hostname: os.hostname(),
      onStatus: (snap) => broadcastMqttStatus(snap)
    });
  }
  return mqttService;
}

function attachMqttSubscription() {
  if (!mqttService) return;
  // 订阅主题由服务在 connect 事件内自动注册，这里只挂命令消息处理器
  mqttService.setMessageHandler(handleMqttCommand);
}

async function startMqtt() {
  if (!config.mqtt.enabled) { broadcastMqttStatus(); return; }
  ensureMqttService();
  try { await mqttService.start(); } catch (_) { /* 自动重连兜底，不影响采集 */ }
  attachMqttSubscription();
  publishMqttConfigReports();
  broadcastMqttStatus();
}

async function restartMqtt() {
  if (mqttPublishTimer) { clearTimeout(mqttPublishTimer); mqttPublishTimer = null; }
  mqttPending.clear();
  if (mqttService) { try { await mqttService.stop(); } catch (_) { /* ignore */ } mqttService = null; }
  if (config.mqtt.enabled) {
    ensureMqttService();
    try { await mqttService.start(); } catch (_) { /* ignore */ }
    attachMqttSubscription();
    publishMqttConfigReports();
  }
  broadcastMqttStatus();
}

function stopMqttForExit() {
  if (mqttPublishTimer) { clearTimeout(mqttPublishTimer); mqttPublishTimer = null; }
  mqttPending.clear();
  if (mqttService) { try { mqttService.stop(); } catch (_) { /* ignore */ } }
}

/** 点位身份字段：本路 identity 留空时回退全局 MQTT 默认值，不用空串覆盖全局。 */
const IDENTITY_FIELDS = ['sensorNumber', 'name', 'lineId', 'unitId', 'subUnitId', 'svid', 'dvid', 'addr', 'deviceType', 'deviceIp', 'devicePort'];

function mergeIdentityConfig(global, identity) {
  const g = global || {};
  const id = identity || {};
  const out = Object.assign({}, g);
  for (const k of IDENTITY_FIELDS) {
    const v = id[k];
    const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (!empty) out[k] = v;
  }
  return out;
}

/** 合并全局 MQTT 默认值与本路身份，构造有效上报配置。 */
function effectiveMqttConfig(identity) {
  return mergeIdentityConfig(config.mqtt, identity);
}

function publishMqttFrame(frame, meta) {
  if (!config.mqtt.enabled || !mqttService) return;
  const identity = (meta && meta.identity) || {};
  const eff = effectiveMqttConfig(identity);
  const alarmLevels = config.mqtt.reportAlarmLevels ? levelsFor(frame.deviceId) : null;
  const payload = buildSensorData(frame, eff, {
    alarmLevel: meta.grade,
    needSave: saveCsv,
    addr: frame.slave || identity.addr,
    ip: meta.host,
    port: meta.port,
    deviceType: identity.deviceType,
    alarmLevels
  });
  mqttService.publish(config.mqtt.publishTopic, payload);
}

function publishMqttStat(code, meta, error) {
  if (!config.mqtt.enabled || !mqttService || config.mqtt.publishStatus === false) return;
  const identity = (meta && meta.identity) || {};
  const eff = effectiveMqttConfig(identity);
  const payload = buildSensorStat(code, eff, { sensorNumber: identity.sensorNumber, error: error || '' });
  mqttService.publish(config.mqtt.publishTopic, payload);
}

// ---------- IO 绑定 / 状态 / 配置快照上下文 ----------
function buildRelayContexts() {
  // 按 relayId 聚合绑定到同一台风机的传感器（一对一 / 一风机带多传感器）
  const byRelay = new Map();
  for (const s of allSlaves(config)) {
    if (!s.relayId) continue;
    if (!byRelay.has(s.relayId)) byRelay.set(s.relayId, []);
    byRelay.get(s.relayId).push(s);
  }
  return (config.relays || []).map((relay) => {
    const unit = fanManager && fanManager.units.get(relay.relayId);
    const startV = unit ? unit.controller.config.startV : relay.fanThreshold.startV;
    const stopV = unit ? unit.controller.config.stopV : relay.fanThreshold.stopV;
    const connected = !!(unit && unit.transport && unit.transport.connected === true);
    const bound = byRelay.get(relay.relayId) || [];
    const sensors = bound.map((b) => ({
      mqtt: effectiveMqttConfig(b.identity),
      label: b.label,
      deviceId: b.deviceId
    }));
    return {
      relay,
      fanThreshold: { startV, stopV, manualSet: relay.fanThreshold.manualSet },
      mqtt: (sensors[0] && sensors[0].mqtt) || config.mqtt,
      connected,
      sensors
    };
  });
}

function buildSensorContexts() {
  return allSlaves(config).map((s) => {
    return {
      mqtt: effectiveMqttConfig(s.identity),
      conn: { connType: 'tcp' },
      endpoint: { ip: s.host, port: s.port },
      alarmLevels: s.levels || config.globalLevels
    };
  });
}

function publishAnalogIoState(relayId, readResult, connected) {
  if (!config.mqtt.enabled || !mqttService || config.mqtt.reportIoState === false) return;
  const relay = (config.relays || []).find((r) => r.relayId === relayId);
  if (!relay) return;
  const source = readResult && readResult.cached && typeof readResult.cached === 'object'
    ? readResult.cached : (readResult || {});
  const message = buildAnalogIoState({
    machineId: config.mqtt.machineId,
    relay,
    connected: connected === true,
    do: [source.do1, source.do2, source.do3, source.do4],
    rawCoilMask: Number.isInteger(source.mask) ? source.mask : null
  });
  mqttService.publish(config.mqtt.publishTopic, message);
}

function publishMqttConfigReports() {
  if (!config.mqtt.enabled || !mqttService || !config.mqtt.publishTopic) return;
  const messages = buildMqttConfigReports({
    machineId: config.mqtt.machineId,
    mqtt: config.mqtt,
    relayContexts: buildRelayContexts(),
    sensorContexts: buildSensorContexts()
  });
  for (const message of messages) {
    try { mqttService.publish(config.mqtt.publishTopic, message); } catch (e) { /* 快照失败不影响采集 */ }
  }
}

function handleMqttCommand(topic, payload) {
  if (!config.mqtt.enabled || !mqttService) return;
  const router = createMqttCommandRouter({
    machineId: config.mqtt.machineId,
    getConfig: () => config.mqtt,
    getRelayContexts: buildRelayContexts,
    getSensorContexts: buildSensorContexts
  });
  try {
    const responses = router(topic, payload);
    for (const resp of responses) mqttService.publish(config.mqtt.publishTopic, resp);
  } catch (e) { /* 命令处理异常不抛进采集主流程 */ }
}

/** 按 publishIntervalMs 节流：保留每路最新帧，到点统一发布。 */
function scheduleMqttFrame(frame, meta) {
  if (!config.mqtt.enabled || !mqttService) return;
  const interval = Number(config.mqtt.publishIntervalMs) || 0;
  const nowTs = Date.now();
  mqttPending.set(frame.deviceId, { frame, meta, at: nowTs });
  if (interval === 0 || nowTs - mqttLastPublishAt >= interval) {
    const item = mqttPending.get(frame.deviceId);
    mqttPending.delete(frame.deviceId);
    mqttLastPublishAt = nowTs;
    publishMqttFrame(item.frame, item.meta);
    return;
  }
  if (mqttPublishTimer) return;
  const delay = Math.max(1, interval - (nowTs - mqttLastPublishAt));
  mqttPublishTimer = setTimeout(() => {
    mqttPublishTimer = null;
    mqttLastPublishAt = Date.now();
    for (const [, item] of mqttPending) { publishMqttFrame(item.frame, item.meta); }
    mqttPending.clear();
  }, delay);
}

function saveMqttConfig(input) {
  config.mqtt = normalizeMqttConfig(input);
  saveConfig();
  broadcastMqttConfig();
  broadcastMqttStatus();
  void restartMqtt();
}

// ---------- 继电器（风机）池 ----------
function ensureFanManager() {
  if (fanManager) return fanManager;
  fanManager = new FanManager({
    logDir: path.join(dataRoot(), 'ESD-FanLog'),
    onState: (relayId, state, hw) => sendToRenderer('fan-state', { relayId, state, hw }),
    onCommand: (relayId, entry) => sendToRenderer('fan-command', { relayId, entry }),
    onEvent: (relayId, event, state) => sendToRenderer('fan-event', { relayId, event, state }),
    onNotice: (relayId, msg, level) => { if (level === 'error') sendToRenderer('app-error', msg); },
    onIoState: (relayId, r, connected) => publishAnalogIoState(relayId, r, connected)
  });
  return fanManager;
}

// ---------- CSV ----------
function openCsv() {
  try { fs.mkdirSync(csvBaseDir(), { recursive: true }); }
  catch (e) { sendToRenderer('app-error', '创建CSV目录失败：' + e.message); return; }
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
                `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${pad(d.getMilliseconds(), 3)}`;
  csvPath = path.join(csvBaseDir(), `ESD_Multi_${stamp}.csv`);
  csvRowCount = 0;
  const header = '\uFEFF时间,通道ID,通道名称,串口服务器,从站,报警等级,等级名称,静电压(V),原始值,温度(℃),湿度(%)\n';
  try {
    fs.writeFileSync(csvPath, header, 'utf8');
    sendToRenderer('csv-info', { file: csvPath });
  } catch (e) {
    csvPath = null;
    sendToRenderer('app-error', '创建CSV文件失败：' + e.message);
  }
}
function closeCsv() {
  const done = csvPath ? { file: csvPath, count: csvRowCount } : null;
  csvPath = null; csvRowCount = 0;
  return done;
}
function appendCsv(row) {
  if (!csvPath || !row) return;
  const volt = Number.isFinite(row.value) ? (row.value * 1000).toFixed(1) : '';
  const line = [row.date, row.deviceId, csvEsc(row.label), `${row.host}:${row.port}`, row.slave,
    row.level, LEVEL_NAMES[row.level], volt, row.raw, row.temperature, row.humidity].join(',') + '\n';
  try { fs.appendFileSync(csvPath, line, 'utf8'); csvRowCount++; }
  catch (e) { sendToRenderer('app-error', '写入CSV失败：' + e.message); closeCsv(); }
}
function csvEsc(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------- 链路事件绑定 ----------
function handleData(d) {
  const lv = levelsFor(d.deviceId);
  const g = gradeByVoltage(d.value, lv);
  const prev = devices.get(d.deviceId);
  // 链路 data 事件不带 host/port：用当前配置补全，保证表格/详情/CSV 的链路信息不缺失
  const meta = deviceMeta.get(d.deviceId) || {};
  const snap = Object.assign({}, meta, d, {
    host: d.host || meta.host, port: d.port || meta.port,
    grade: g.level, gradeName: g.levelName, color: g.color, levels: lv,
    gradeChanged: !prev || g.level !== prev.grade, prevLevel: prev ? prev.grade : 0,
    ts: Date.now()
  });
  devices.set(d.deviceId, snap);
  appendCsv({ ...snap, level: g.level });
  // MQTT：离线刚恢复先上报 Connect，再随帧上报有效数据
  if (prev && prev.online === false) publishMqttStat(3, meta, '数据源已连接');
  scheduleMqttFrame(d, snap);
  // 风机联动：汇入所属继电器参与聚合判据（未绑定则跳过）
  if (snap.relayId) ensureFanManager().onFrame(snap.relayId, d.deviceId, d, g.level, g.absVolt);
  dirty = true;
}
function handleOffline(d) {
  const prev = devices.get(d.deviceId) || {};
  const meta = deviceMeta.get(d.deviceId) || {};
  devices.set(d.deviceId, Object.assign({}, meta, prev, d, { online: false, grade: prev.grade || 0 }));
  if (prev.online !== false) publishMqttStat(4, meta, d.reason || '数据源断开');
  if (meta.relayId) ensureFanManager().onOffline(meta.relayId, d.deviceId);
  dirty = true;
}
function handleStatus(s) {
  linkStatusMap.set(s.linkId, Object.assign({}, linkStatusMap.get(s.linkId) || {}, s));
  dirty = true;
}
function handleError(e) {
  sendToRenderer('app-error', `[链路 ${e.linkId}] ${e.msg}`);
}
function handleNotice(n) {
  sendToRenderer('app-notice', { linkId: n.linkId, level: n.level, msg: `[${n.linkId}] ${n.msg}` });
}

function flushRender() {
  if (!dirty) return;
  dirty = false;
  const snapshot = [];
  for (const meta of allSlaves(config)) {
    const st = devices.get(meta.deviceId);
    snapshot.push(st || {
      deviceId: meta.deviceId, label: meta.label, linkId: meta.linkId,
      host: meta.host, port: meta.port, slave: meta.slave, relayId: meta.relayId || '',
      value: null, temperature: null, humidity: null, raw: null,
      grade: 0, gradeName: '', color: '#3a4a5a', online: false, waiting: true
    });
  }
  const linkList = config.links.map(l => {
    const st = linkStatusMap.get(l.linkId) || {};
    return { linkId: l.linkId, host: l.host, port: l.port, mock: l.mock,
             enabled: l.enabled !== false,
             connected: !!st.connected, msg: st.msg || (l.enabled === false ? '已离线' : '未启动') };
  });
  sendToRenderer('multi-data', { devices: snapshot, links: linkList, ts: Date.now() });
  pushFloat(snapshot, linkList);
  // 升级标志只用于触发一次蜂鸣，推送后立即复位，避免同一帧被反复播报
  for (const [, st] of devices) if (st.gradeChanged) st.gradeChanged = false;
}

// ---------- 采集启停 ----------
let collecting = false;
let saveCsv = true;
function startAll(cfg) {
  stopAll();
  config = cfg || config;
  deviceMeta = new Map(allSlaves(config).map(m => [m.deviceId, m]));
  devices.clear();
  linkStatusMap.clear();
  collecting = true;
  if (saveCsv) openCsv();
  for (const l of config.links) {
    if (!l.enabled) {          // 配置为本离线的链路：不建实例、不采集
      linkStatusMap.set(l.linkId, { connected: false, msg: '已离线' });
      continue;
    }
    const LinkCls = l.mock ? MockLink : ModbusTcpLink;
    const link = new LinkCls({
      linkId: l.linkId, host: l.host, port: l.port,
      slaves: l.slaves.map(s => ({ slave: s.slave, deviceId: s.deviceId, label: s.label })),
      interval: l.interval, timeout: l.timeout, retries: l.retries
    });
    link.on('data', handleData);
    link.on('offline', handleOffline);
    link.on('status', handleStatus);
    link.on('error', handleError);
    link.on('notice', handleNotice);
    link.start();
    links.set(l.linkId, link);
  }
  if (renderTimer) clearInterval(renderTimer);
  renderTimer = setInterval(flushRender, 300);
  ensureFanManager().startSession(config.relays, config.globalLevels, config.mqtt && config.mqtt.ioPollIntervalMs);
  flushRender();
}
function stopAll() {
  collecting = false;
  for (const [, link] of links) { try { link.stop(); } catch (e) {} }
  links.clear();
  if (renderTimer) { clearInterval(renderTimer); renderTimer = null; }
  if (fanManager) fanManager.stopSessionSafely();
}

// ---------- 缩放自适应（折中方案）----------
// 以设计物理尺寸 1440×900（1.6:1，CSS 视口 1200×750）为基准，
// 同时保证窗口至少占工作区 80% 宽：屏幕越大窗口跟着放大，高分屏不再显得偏小；
// 最后等比收进工作区。四档缩放下物理尺寸与占屏比一致。
const UI_BASE_W = 1200;          // body 的设计宽度（CSS px）
const WIN_PHYS_W = 1440, WIN_PHYS_H = 900;  // 设计物理尺寸
const WIN_ASPECT = WIN_PHYS_W / WIN_PHYS_H; // 1.6
const MIN_WORKAREA_RATIO = 0.8;  // 窗口最小占屏比（以工作区宽度为基准）
function mainMetrics() {
  const d = screen.getPrimaryDisplay();
  const scale = d.scaleFactor || 1;
  const wa = d.workArea;
  // 目标宽：设计尺寸与工作区 80% 取较大；高按 1.6:1 推算
  const targetW = Math.max(Math.round(WIN_PHYS_W / scale),
                           Math.round(wa.width * MIN_WORKAREA_RATIO));
  const targetH = Math.round(targetW / WIN_ASPECT);
  // 等比收缩到工作区内（超宽/超扁屏也能放下）
  const fit = Math.min(1, wa.width / targetW, wa.height / targetH);
  const dipW = Math.max(1, Math.round(targetW * fit));
  const dipH = Math.max(1, Math.round(targetH * fit));
  const zoom = dipW / UI_BASE_W;
  return {
    x: wa.x + Math.round((wa.width - dipW) / 2),
    y: wa.y + Math.round((wa.height - dipH) / 2),
    dipW, dipH, zoom
  };
}
// 悬浮球沿用 screen-monitor 的 uiZoom：按工作区宽度补偿，避免高 DPI 下被放大
function uiZoom() {
  const wa = screen.getPrimaryDisplay().workAreaSize;
  return Math.min(1, wa.width / UI_BASE_W);
}

// ---------- 悬浮球 ----------
// 窗口比卡片多留一圈透明边距，让 CSS box-shadow 完整渐变、不被窗口边界裁断
const FLOAT_CARD_W = 236, FLOAT_CARD_H = 176;
const FLOAT_PAD_H = 16, FLOAT_PAD_T = 14, FLOAT_PAD_B = 28;
const FLOAT_CSS_W = FLOAT_CARD_W + FLOAT_PAD_H * 2;
let floatDipW = FLOAT_CSS_W, floatDipH = FLOAT_CARD_H + FLOAT_PAD_T + FLOAT_PAD_B, floatZoom = 1;
let floatCssH = FLOAT_CARD_H;         // 卡片实测内容高度（CSS px），随内容自适应
const floatWinCssH = () => floatCssH + FLOAT_PAD_T + FLOAT_PAD_B;
function recomputeFloatMetrics() {
  const z = uiZoom();                // 与主窗口同一缩放基准，跨 DPI 观感一致
  floatDipW = Math.max(80, Math.round(FLOAT_CSS_W * z));
  floatDipH = Math.max(60, Math.round(floatWinCssH() * z));
  floatZoom = z;
}
function createFloatWin() {
  if (floatWin && !floatWin.isDestroyed()) { floatWin.show(); return; }
  recomputeFloatMetrics();
  const area = screen.getPrimaryDisplay().workArea;
  // 按卡片本体距屏幕边 24px 反推窗口位置，阴影留白延伸到边距里
  const mx = Math.max(4, Math.round((24 - FLOAT_PAD_H) * floatZoom));
  const my = Math.max(4, Math.round((24 - FLOAT_PAD_B) * floatZoom));
  floatWin = new BrowserWindow({
    x: area.x + area.width - floatDipW - mx,
    y: area.y + area.height - floatDipH - my,
    width: floatDipW, height: floatDipH,
    frame: false, transparent: true, alwaysOnTop: true,
    resizable: false, skipTaskbar: true, hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'src', 'float-preload.js'),
                      contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  floatWin.setAlwaysOnTop(true, 'screen-saver');
  floatWin.loadFile(path.join(__dirname, 'out', 'float.html'));
  floatWin.webContents.setZoomFactor(floatZoom);
  floatWin.setContentSize(floatDipW, floatDipH);
  floatWin.webContents.on('did-finish-load', () => {
    if (floatWin && !floatWin.isDestroyed()) {
      floatWin.webContents.setZoomFactor(floatZoom);
      floatWin.webContents.send('float-config', { globalLevels: config.globalLevels, beep: config.beep, levels: LEVEL_COLORS, names: LEVEL_NAMES });
    }
  });
  floatWin.setIgnoreMouseEvents(true, { forward: true });
  floatWin.on('closed', () => {
    floatWin = null;
    // 主窗口已点 × 隐藏（或已销毁）时，再关闭悬浮球就再无可见界面，直接退出程序。
    if (!quitting && (!win || win.isDestroyed() || !win.isVisible())) quitApp();
  });
}
function pushFloat(devicesArr, linksArr) {
  if (!floatWin || floatWin.isDestroyed()) return;
  const online = devicesArr.filter(d => d.online && !d.waiting && Number.isFinite(d.value));
  let worst = 0, worstDev = null, alarm = 0;
  for (const d of online) {
    if (d.grade > worst) { worst = d.grade; worstDev = d; }
    if (d.grade >= 1) alarm++;
  }
  // 全部正常时 worstDev 为空；退而选中电压绝对值最大的在线通道，保证悬浮球始终显示实际电压
  if (!worstDev && online.length) {
    worstDev = online.reduce((a, b) => Math.abs(b.value) > Math.abs(a.value) ? b : a);
  }
  // 风机运行汇总：运行/待机/故障（按继电器粒度）
  const fanSum = { total: 0, running: 0, standby: 0, fault: 0 };
  if (fanManager) {
    const states = fanManager.getAllStates();
    const RUNNING = ['ON', 'MANUAL_ON', 'START_PENDING', 'STOP_PENDING'];
    for (const st of Object.values(states)) {
      fanSum.total++;
      if (st.state === 'FAULT') fanSum.fault++;
      else if (RUNNING.includes(st.state)) fanSum.running++;
      else fanSum.standby++;
    }
  }
  floatWin.webContents.send('float-multi', {
    total: devicesArr.length,
    onlineCount: online.length,
    offlineCount: devicesArr.length - online.length,
    alarmCount: alarm,
    worstLevel: worst,
    worstLabel: worstDev ? worstDev.label : '',
    worstValue: worstDev ? worstDev.value : null,
    color: LEVEL_COLORS[worst],
    links: linksArr.map(l => ({ linkId: l.linkId, connected: l.connected })),
    fan: fanSum,
    ts: Date.now()
  });
}

// ---------- 主窗口 ----------
function createWindow() {
  const m = mainMetrics();
  win = new BrowserWindow({
    x: m.x, y: m.y,
    width: m.dipW, height: m.dipH,
    resizable: true, minWidth: 600, minHeight: 360,
    title: '多路静电传感器实时监测工具',
    webPreferences: { preload: path.join(__dirname, 'preload.js'),
                      contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  win.setContentSize(m.dipW, m.dipH);
  win.removeMenu();   // 隐藏 Windows 默认菜单栏（File/Edit/View…），界面不需要
  win.webContents.setZoomFactor(m.zoom);
  win.loadFile(path.join(__dirname, 'out', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    if (win && !win.isDestroyed()) {
      // 每次加载都显式设置：Chromium 会按来源记住上次 zoom，切换缩放后重启不能残留旧比例
      win.webContents.setZoomFactor(mainMetrics().zoom);
      sendInitial();
    }
  });
  win.webContents.on('mouse-wheel', e => e.preventDefault());
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });
}
function sendInitial() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('config', config);
  win.webContents.send('collect-state', { collecting, saveCsv });
  broadcastMqttConfig();
  broadcastMqttStatus();
}
function showMainWindow() {
  if (quitting) return;
  if (!win || win.isDestroyed()) createWindow();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}
function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function quitApp() {
  if (quitting) return;
  quitting = true;
  stopAll(); closeCsv();
  if (tray) { tray.destroy(); tray = null; }
  if (floatWin && !floatWin.isDestroyed()) floatWin.close();
  if (win && !win.isDestroyed()) win.close();
  app.quit();
}

// 系统托盘：主窗口点 × 只隐藏，进程与悬浮球继续在后台监测；
// 托盘提供常驻入口和“退出程序”，避免用户找不到进程而反复双击 exe 叠出多套实例。
function createTray() {
  if (tray) return;
  app.getFileIcon(process.execPath, { size: 'small' }).then(icon => {
    if (quitting) return;
    tray = new Tray(icon);
    tray.setToolTip('静电传感器多设备监测');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: showMainWindow },
      { type: 'separator' },
      { label: '退出程序', click: quitApp }
    ]));
    tray.on('click', showMainWindow);
  }).catch(() => { /* 取图标失败不影响主流程 */ });
}

// ---------- IPC ----------
ipcMain.handle('get-config', () => config);
ipcMain.on('set-config', (e, cfg) => {
  const next = normalizeConfig(cfg);
  const wasCollecting = collecting;
  config = next;
  saveConfig();
  sendToRenderer('config', config);
  void restartMqtt();                    // MQTT 配置按新值热重启客户端
  ensureFanManager().rebuild(config.relays, config.globalLevels);  // 继电器池按新配置重建
  publishMqttConfigReports();
  if (wasCollecting) startAll(config);   // 采集中改配置 -> 平滑重启链路
});
ipcMain.on('collect-start', (e, opt) => {
  saveCsv = !!(opt && opt.saveCsv);
  startAll(config);
  sendToRenderer('collect-state', { collecting: true, saveCsv });
});
ipcMain.on('collect-stop', () => {
  stopAll();
  const done = closeCsv();
  if (done) sendToRenderer('csv-done', done);
  sendToRenderer('collect-state', { collecting: false, saveCsv });
  flushRender();
});
// ---------- MQTT 配置 / 测试 / 状态 ----------
ipcMain.handle('mqtt-get-config', () => config.mqtt);
ipcMain.on('mqtt-set-config', (e, cfg) => {
  try { saveMqttConfig(cfg); }
  catch (err) { sendToRenderer('app-error', '保存 MQTT 配置失败：' + err.message); }
});
ipcMain.handle('mqtt-test', async (e, cfg) => {
  const normalized = normalizeMqttConfig(cfg);
  return testMqttConnection(normalized, { hostname: os.hostname() });
});

// ---------- 继电器（风机）状态 / 模式 / 点动 ----------
ipcMain.handle('fan-get-state', (e, relayId) => ensureFanManager().getState(relayId));
ipcMain.handle('fan-get-all-states', () => ensureFanManager().getAllStates());
ipcMain.on('fan-set-mode', (e, payload) => {
  const { relayId, mode } = payload || {};
  ensureFanManager().setMode(relayId, mode);
});
ipcMain.handle('fan-test', (e, payload) => {
  const { relayId, action } = payload || {};
  return ensureFanManager().test(relayId, action);
});

ipcMain.on('set-beep', (e, on) => {
  config.beep = !!on;
  saveConfig();
  sendToRenderer('config', config);
  if (floatWin && !floatWin.isDestroyed())
    floatWin.webContents.send('float-config', { globalLevels: config.globalLevels, beep: config.beep, levels: LEVEL_COLORS, names: LEVEL_NAMES });
});
ipcMain.on('test-connect', (e, { host, port, timeout }) => {
  const sock = require('net').createConnection({ host, port: parseInt(port, 10) });
  let done = false;
  const finish = ok => { if (!done) { done = true; sock.destroy(); e.sender.send('test-connect-result', { host, port, ok, msg: ok ? 'TCP 端口可达' : '连接失败/超时' }); } };
  sock.setTimeout(Math.max(300, parseInt(timeout, 10) || 2000));
  sock.once('connect', () => finish(true));
  sock.once('timeout', () => finish(false));
  sock.once('error', () => finish(false));
});
ipcMain.on('open-external', (e, urlOrPath) => {
  if (/^https?:\/\//i.test(urlOrPath)) require('electron').shell.openExternal(urlOrPath);
  else require('electron').shell.showItemInFolder(urlOrPath);
});
// 悬浮球
ipcMain.on('toggle-float', () => { if (floatWin && !floatWin.isDestroyed()) floatWin.isVisible() ? floatWin.hide() : floatWin.show(); else createFloatWin(); });
ipcMain.on('float-close', () => {
  if (quitting) return;
  // 主窗口已点 × 隐藏（或已销毁）时，关掉悬浮球就再无可见界面，直接退出程序；
  // 主窗口仍可见时只收起悬浮球，不打断监测。
  if (!win || win.isDestroyed() || !win.isVisible()) { quitApp(); return; }
  if (floatWin && !floatWin.isDestroyed()) floatWin.hide();
});
ipcMain.on('float-ignore', (e, ignore) => { if (floatWin && !floatWin.isDestroyed()) floatWin.setIgnoreMouseEvents(!!ignore, { forward: true }); });
// 拖拽：位移全部按屏幕绝对光标的 DIP 坐标计算（不依赖窗口内 clientX，避免移动后坐标反向反馈）
let floatDrag = null;
ipcMain.on('float-drag-start', () => {
  if (!floatWin || floatWin.isDestroyed()) return;
  const [x, y] = floatWin.getPosition();
  const p = screen.getCursorScreenPoint();
  floatDrag = { x, y, cx: p.x, cy: p.y };
});
ipcMain.on('float-drag-tick', () => {
  if (!floatWin || floatWin.isDestroyed() || !floatDrag) return;
  const p = screen.getCursorScreenPoint();
  const nx = Math.round(floatDrag.x + (p.x - floatDrag.cx));
  const ny = Math.round(floatDrag.y + (p.y - floatDrag.cy));
  const [x, y] = floatWin.getPosition();
  if (nx !== x || ny !== y) floatWin.setPosition(nx, ny);
});
ipcMain.on('float-drag-end', () => { floatDrag = null; });
// 高度自适应：内容变高/变矮时保持底边不动，避免窗口下沿跑出屏幕
ipcMain.on('float-resize', (e, cssH) => {
  if (!floatWin || floatWin.isDestroyed()) return;
  const h = Math.max(80, Math.min(800, Math.round(Number(cssH) || 0)));
  if (!h || h === floatCssH) return;
  floatCssH = h;
  const newDipH = Math.max(60, Math.round(floatWinCssH() * uiZoom()));
  const b = floatWin.getBounds();
  const area = screen.getPrimaryDisplay().workArea;
  floatDipH = newDipH;
  // 以底边为锚点向上扩展，并限制在工作区内
  let y = Math.round(b.y + b.height - newDipH);
  y = Math.max(area.y, Math.min(y, area.y + area.height - newDipH));
  floatWin.setBounds({ x: b.x, y, width: floatDipW, height: newDipH });
});
ipcMain.on('float-open-main', showMainWindow);
ipcMain.on('float-context-menu', () => {
  if (!floatWin || floatWin.isDestroyed()) return;
  Menu.buildFromTemplate([
    { label: '显示主界面', click: showMainWindow },
    { type: 'separator' },
    { label: '退出程序', click: quitApp }
  ]).popup({ window: floatWin });
});

// ---------- 生命周期 ----------
function onDisplayMetricsChanged() {
  const area = screen.getPrimaryDisplay().workArea;
  if (win && !win.isDestroyed()) {
    const m = mainMetrics();
    win.setPosition(m.x, m.y);
    win.setContentSize(m.dipW, m.dipH);
    win.webContents.setZoomFactor(m.zoom);
  }
  recomputeFloatMetrics();
  if (floatWin && !floatWin.isDestroyed()) {
    floatWin.webContents.setZoomFactor(floatZoom);
    const b = floatWin.getBounds();
    floatWin.setBounds({
      x: Math.round(Math.max(area.x, Math.min(b.x, area.x + area.width - floatDipW))),
      y: Math.round(Math.max(area.y, Math.min(b.y, area.y + area.height - floatDipH))),
      width: floatDipW, height: floatDipH
    });
  }
}

// 单实例锁：重复双击 exe 只唤出已有窗口，避免多套主进程/渲染进程叠加拖垮内存。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

if (gotLock) {
  app.whenReady().then(() => {
    config = loadConfig();
    recomputeFloatMetrics();
    screen.on('display-metrics-changed', onDisplayMetricsChanged);
    createWindow();
    createFloatWin();
    createTray();       // 托盘常驻入口：显示主界面 / 退出程序
    void startMqtt();   // 配置启用时自动连接；失败由自动重连兜底，不影响采集
    app.on('activate', () => { showMainWindow(); if (!floatWin || floatWin.isDestroyed()) createFloatWin(); else floatWin.show(); });
  });
}
app.on('window-all-closed', () => { if (quitting) return; stopAll(); closeCsv(); if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  quitting = true;
  if (tray) { tray.destroy(); tray = null; }
  stopAll(); closeCsv();
  stopMqttForExit();
  if (fanManager) fanManager.shutdownAll();
});

// 测试导出：被 require 引用时暴露归一化函数；Electron 直接运行时无副作用
if (require.main !== module) {
  module.exports = { normalizeConfig, normalizeMqttConfig, normalizeRelay, normalizeFanThreshold, normalizeIdentity, mergeIdentityConfig };
}
