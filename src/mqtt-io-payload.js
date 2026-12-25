'use strict';

/**
 * ZKFL/gz-show 兼容的模拟 IO、风机阈值和传感器配置响应构造（多路版）。
 *
 * 与单点版差异：一台继电器/风机对应 bindings 设备中的一项；多路版把全部继电器
 * 汇总进同一个 analogIoBindingsRet.data.devices 数组。AnalogIoState 仍按继电器分别上报。
 *
 * 字段边界：
 * - ip/port/channel/sensorNumber/sensorName/threshold 是厂商 analogIoBindingsRet 已有字段；
 * - stopThreshold、thresholdMode、继电器传输参数是我方扩展字段；
 * - DO1~DO4 按现场常闭触点接法换算为“风机逻辑动作态”，true=运行；原始线圈位放 rawCoilMask。
 */

const { formatLocalIso, normalizeAlarmLevels } = require('./mqtt-payload.js');

function asTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value, fallback = null) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n);
}

function boundedThreshold(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 3000) return null;
  return Math.round(n * 1000) / 1000;
}

function channelNumber(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 4) return fallback;
  return Math.round(n);
}

function sensorDisplayName(mqttConfig = {}) {
  const lineId = asTrimmed(mqttConfig.lineId);
  const name = asTrimmed(mqttConfig.name) || asTrimmed(mqttConfig.sensorNumber);
  return [lineId, name].filter(Boolean).join('-');
}

function envelope(msgType, machineId, requestId, now, extra = {}) {
  return {
    msgType,
    machineId: asTrimmed(machineId),
    datetime: formatLocalIso(now instanceof Date ? now : new Date()),
    ...(requestId === undefined || requestId === null || requestId === ''
      ? {}
      : { requestId: String(requestId) }),
    ...extra
  };
}

function buildBinding(channel, mqttConfig, fan, bound) {
  if (!bound) {
    return {
      channel,
      sensorNumber: '',
      sensorName: '',
      threshold: null,
      stopThreshold: null,
      thresholdMode: null
    };
  }
  const mqtt = mqttConfig || {};
  const fanCfg = fan || {};
  const thresholdMode = fanCfg.manualSet === true ? 'manual' : 'follow-alarm-level3';
  return {
    channel,
    sensorNumber: asTrimmed(mqtt.sensorNumber) || asTrimmed(mqtt.deviceId),
    sensorName: sensorDisplayName(mqtt),
    threshold: boundedThreshold(fanCfg.startV),
    stopThreshold: boundedThreshold(fanCfg.stopV),
    thresholdMode,
    startThreshold: boundedThreshold(fanCfg.startV),
    stopThresholdV: boundedThreshold(fanCfg.stopV)
  };
}

function buildAnalogIoDevice(context) {
  const relay = context.relay || {};
  const fan = context.fanThreshold || {};
  const channel = channelNumber(relay.doIndex, 1);
  const connected = context.connected === true;
  const startThreshold = boundedThreshold(fan.startV);
  const stopThreshold = boundedThreshold(fan.stopV);
  const thresholdMode = fan.manualSet === true ? 'manual' : 'follow-alarm-level3';
  const sensors = context.sensors || [];
  // 活动 DO 通道：每个绑定传感器一条绑定（一风机可带多传感器）；其余通道留占位条目。
  const activeBindings = sensors.map((sc) => buildBinding(channel, sc.mqtt, fan, true));
  const placeholders = [1, 2, 3, 4]
    .filter((c) => c !== channel)
    .map((c) => buildBinding(c, {}, fan, false));
  const bindings = activeBindings.length
    ? [...activeBindings, ...placeholders]
    : [buildBinding(channel, context.mqtt, fan, true)];
  const boundSensors = sensors.map((sc) => {
    const mqtt = sc.mqtt || {};
    return {
      sensorNumber: asTrimmed(mqtt.sensorNumber) || asTrimmed(sc.deviceId),
      sensorName: sensorDisplayName(mqtt),
      deviceId: asTrimmed(sc.deviceId),
      addr: positiveInteger(mqtt.addr, null)
    };
  });

  return {
    ip: asTrimmed(relay.host),
    port: positiveInteger(relay.port, 0),
    connected,
    enabled: relay.enabled === true,
    relayId: asTrimmed(relay.relayId),
    slaveId: positiveInteger(relay.slaveId, 1),
    channel,
    invertLogic: relay.invertLogic === true,
    reverseDirection: relay.invertLogic === true,
    connectTimeoutMs: positiveInteger(relay.connectTimeout, null),
    reconnectMs: positiveInteger(relay.reconnectMs, null),
    threshold: startThreshold,
    stopThreshold,
    thresholdMode,
    thresholdSource: thresholdMode,
    thresholdChannel: channel,
    startThreshold,
    stopThresholdV: stopThreshold,
    bindings,
    boundSensors
  };
}

/**
 * 构造 analogIoBindingsRet（多路：devices 为全部继电器设备）。
 * @param {object} options machineId/requestId/now/relayContexts[{relay,fanThreshold,mqtt,connected}]/success/error
 */
function buildAnalogIoBindingsRet(options = {}) {
  const success = options.success !== false;
  const devices = success
    ? (options.relayContexts || []).map(buildAnalogIoDevice)
    : [];
  return envelope('analogIoBindingsRet', options.machineId, options.requestId, options.now, {
    success,
    ...(success ? {} : { error: asTrimmed(options.error) || 'analogIoBindingsGet failed' }),
    data: { devices }
  });
}

function normalizeDoArray(value) {
  if (!Array.isArray(value)) return [false, false, false, false];
  return [0, 1, 2, 3].map((i) => value[i] === true || value[i] === 1 || value[i] === '1');
}

/**
 * 构造 AnalogIoState（按继电器一条）。DO1~DO4 为换算后的逻辑动作态；rawCoilMask 保留原始线圈位。
 */
function buildAnalogIoState(options = {}) {
  const relay = options.relay || {};
  const doValues = normalizeDoArray(options.do);
  const rawMask = Number.isInteger(options.rawCoilMask)
    ? Math.max(0, Math.min(15, options.rawCoilMask))
    : null;

  const dataItem = {
    ip: asTrimmed(relay.host),
    port: positiveInteger(relay.port, 0),
    connected: options.connected === true,
    relayId: asTrimmed(relay.relayId),
    DO1: doValues[0],
    DO2: doValues[1],
    DO3: doValues[2],
    DO4: doValues[3],
    invertLogic: relay.invertLogic === true
  };
  if (rawMask !== null) dataItem.rawCoilMask = rawMask;

  return envelope('AnalogIoState', options.machineId, null, options.now, {
    data: [dataItem]
  });
}

function buildSensorConfigRet(options = {}) {
  const mqtt = options.mqtt || {};
  const conn = options.conn || {};
  const endpoint = options.endpoint || {};
  const sensorNumber = asTrimmed(mqtt.sensorNumber) || 'ESD-01';

  let alarmLevels;
  if (mqtt.reportAlarmLevels === false) {
    alarmLevels = null;
  } else if (options.alarmLevels) {
    alarmLevels = normalizeAlarmLevels(options.alarmLevels);
  }

  const sensor = {
    connectType: conn.connType === 'serial' ? 0 : 1,
    ip: asTrimmed(endpoint.ip) || asTrimmed(mqtt.deviceIp),
    port: positiveInteger(endpoint.port, mqtt.devicePort == null ? null : Number(mqtt.devicePort)),
    addr: positiveInteger(mqtt.addr, 1),
    deviceType: asTrimmed(mqtt.deviceType),
    serialNumber: sensorNumber,
    name: asTrimmed(mqtt.name),
    lineId: asTrimmed(mqtt.lineId),
    unitId: asTrimmed(mqtt.unitId),
    subUnitId: asTrimmed(mqtt.subUnitId),
    svid: asTrimmed(mqtt.svid),
    dvid: asTrimmed(mqtt.dvid)
  };
  if (alarmLevels !== undefined) sensor.alarmLevels = alarmLevels;

  return envelope('sensorConfigRet', options.machineId, options.requestId, options.now, {
    success: options.success !== false,
    ...(options.success === false
      ? { error: asTrimmed(options.error) || 'sensorConfigGet failed' }
      : {}),
    data: {
      sensors: {
        [sensorNumber]: sensor
      }
    }
  });
}

function buildCommandError(msgType, options = {}) {
  return envelope(msgType, options.machineId, options.requestId, options.now, {
    success: false,
    error: asTrimmed(options.error) || 'command failed',
    data: options.data && typeof options.data === 'object' ? options.data : {}
  });
}

/**
 * 构造配置主动上报消息。查询响应由命令路由处理；连接成功或配置变更时主动推一份快照。
 * options.multiRelayContexts 供多路版汇总 bindings。
 */
function buildMqttConfigReports(options = {}) {
  const mqtt = options.mqtt || {};
  const now = options.now instanceof Date ? options.now : new Date();
  const common = { machineId: options.machineId, now };
  const messages = [];

  if (mqtt.reportIoBindings !== false) {
    messages.push(buildAnalogIoBindingsRet({
      ...common,
      relayContexts: options.relayContexts || [],
      requestId: undefined
    }));
  }

  if (mqtt.reportSensorConfig !== false) {
    const sensorContexts = options.sensorContexts || [];
    for (const sc of sensorContexts) {
      messages.push(buildSensorConfigRet({ ...common, ...sc, requestId: undefined }));
    }
  }

  return messages;
}

module.exports = {
  sensorDisplayName,
  buildAnalogIoDevice,
  buildAnalogIoBindingsRet,
  buildAnalogIoState,
  buildSensorConfigRet,
  buildCommandError,
  buildMqttConfigReports
};
