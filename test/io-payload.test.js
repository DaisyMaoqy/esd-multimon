'use strict';
const test = require('node:test');
const assert = require('node:assert');
const io = require('../src/mqtt-io-payload.js');

const relayContexts = [
  {
    relay: { relayId: 'R1', enabled: true, host: '10.0.0.1', port: 3022, slaveId: 1, doIndex: 1, invertLogic: true, connectTimeout: 3000, reconnectMs: 5000 },
    fanThreshold: { startV: 1500, stopV: 1200, manualSet: false },
    mqtt: { machineId: 'machine-001' },
    connected: true,
    sensors: [
      { mqtt: { sensorNumber: 'ESD-01', name: '入口', addr: 1 }, deviceId: 'D1' },
      { mqtt: { sensorNumber: 'ESD-02', name: '出口', addr: 2 }, deviceId: 'D2' }
    ]
  }
];

test('buildAnalogIoBindingsRet 汇总全部继电器并带绑定传感器', () => {
  const ret = io.buildAnalogIoBindingsRet({ machineId: 'machine-001', requestId: 'r1', relayContexts });
  assert.strictEqual(ret.msgType, 'analogIoBindingsRet');
  assert.strictEqual(ret.success, true);
  const dev = ret.data.devices[0];
  assert.strictEqual(dev.ip, '10.0.0.1');
  assert.strictEqual(dev.channel, 1);
  assert.strictEqual(dev.threshold, 1500);
  assert.strictEqual(dev.stopThreshold, 1200);
  assert.strictEqual(dev.thresholdMode, 'follow-alarm-level3');
  assert.strictEqual(dev.boundSensors.length, 2);
  assert.strictEqual(dev.boundSensors[0].sensorNumber, 'ESD-01');
  // 活动 DO 通道按绑定传感器逐条展开，sensorNumber 必须随点位身份填充，供大屏按编号匹配
  const active = dev.bindings.filter((b) => b.channel === 1);
  assert.strictEqual(active.length, 2);
  assert.deepStrictEqual(active.map((b) => b.sensorNumber), ['ESD-01', 'ESD-02']);
  assert.strictEqual(active[0].sensorName, '入口');
  // 未使用通道保留占位条目
  assert.strictEqual(dev.bindings.filter((b) => b.channel !== 1).length, 3);
});

test('buildAnalogIoState 输出 DO 逻辑态与原始线圈位', () => {
  const state = io.buildAnalogIoState({
    machineId: 'machine-001',
    relay: relayContexts[0].relay,
    connected: true,
    do: [true, false, false, false],
    rawCoilMask: 1
  });
  assert.strictEqual(state.msgType, 'AnalogIoState');
  assert.strictEqual(state.data[0].DO1, true);
  assert.strictEqual(state.data[0].DO2, false);
  assert.strictEqual(state.data[0].rawCoilMask, 1);
});

test('buildSensorConfigRet 携带阈值与身份字段', () => {
  const ret = io.buildSensorConfigRet({
    machineId: 'machine-001',
    mqtt: { sensorNumber: 'ESD-01', name: '入口', lineId: 'L1', addr: 1, reportAlarmLevels: true },
    conn: { connType: 'tcp' },
    endpoint: { ip: '192.168.1.174', port: 4001 },
    alarmLevels: { level1: 500, level2: 1000, level3: 1500 }
  });
  assert.strictEqual(ret.msgType, 'sensorConfigRet');
  const s = ret.data.sensors['ESD-01'];
  assert.strictEqual(s.name, '入口');
  assert.strictEqual(s.lineId, 'L1');
  assert.deepStrictEqual(s.alarmLevels, { level1: 500, level2: 1000, level3: 1500 });
});

test('buildMqttConfigReports 按开关产出 bindings 与逐点位 sensorConfig', () => {
  const sensorContexts = [
    { mqtt: { sensorNumber: 'ESD-01', addr: 1 }, conn: { connType: 'tcp' }, endpoint: { ip: 'h', port: 4001 }, alarmLevels: { level1: 1, level2: 2, level3: 3 } }
  ];
  const msgs = io.buildMqttConfigReports({
    machineId: 'machine-001',
    mqtt: { reportIoBindings: true, reportSensorConfig: true },
    relayContexts, sensorContexts
  });
  assert.strictEqual(msgs[0].msgType, 'analogIoBindingsRet');
  assert.strictEqual(msgs[1].msgType, 'sensorConfigRet');

  const off = io.buildMqttConfigReports({
    machineId: 'machine-001',
    mqtt: { reportIoBindings: false, reportSensorConfig: false },
    relayContexts, sensorContexts
  });
  assert.strictEqual(off.length, 0);
});
