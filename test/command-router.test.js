'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createMqttCommandRouter } = require('../src/mqtt-command-router.js');

const relayContexts = [{
  relay: { relayId: 'R1', host: '10.0.0.1', port: 3022, slaveId: 1, doIndex: 1, invertLogic: true },
  fanThreshold: { startV: 1500, stopV: 1200, manualSet: false },
  mqtt: {}, connected: true, sensors: []
}];
const sensorContexts = [{
  mqtt: { sensorNumber: 'ESD-01', addr: 1 }, conn: { connType: 'tcp' }, endpoint: { ip: 'h', port: 4001 }, alarmLevels: { level1: 1, level2: 2, level3: 3 }
}];

function makeRouter(cfg) {
  return createMqttCommandRouter({
    machineId: 'machine-001',
    getConfig: () => cfg || {},
    getRelayContexts: () => relayContexts,
    getSensorContexts: () => sensorContexts
  });
}

test('analogIoBindingsGet 返回 bindings 快照', () => {
  const router = makeRouter();
  const res = router('esd/sensor/command', { msgType: 'analogIoBindingsGet', machineId: 'machine-001', requestId: 'q1' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].msgType, 'analogIoBindingsRet');
});

test('sensorConfigGet 逐点位响应', () => {
  const router = makeRouter();
  const res = router('esd/sensor/command', { msgType: 'sensorConfigGet', machineId: 'machine-001', requestId: 'q2' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].msgType, 'sensorConfigRet');
});

test('analogIoWrite 本期拒绝远程写，返回失败', () => {
  const router = makeRouter();
  const res = router('esd/sensor/command', { msgType: 'analogIoWrite', machineId: 'machine-001', requestId: 'q3' });
  assert.strictEqual(res[0].msgType, 'analogIoWriteRet');
  assert.strictEqual(res[0].success, false);
});

test('机器号不匹配或缺 requestId 不响应', () => {
  const router = makeRouter();
  assert.strictEqual(router('t', { msgType: 'sensorConfigGet', machineId: 'other', requestId: 'x' }).length, 0);
  assert.strictEqual(router('t', { msgType: 'sensorConfigGet', machineId: 'machine-001' }).length, 0);
});

test('上报开关关闭时对应查询返回错误', () => {
  const router = makeRouter({ reportIoBindings: false, reportSensorConfig: false });
  const b = router('t', { msgType: 'analogIoBindingsGet', machineId: 'machine-001', requestId: 'a' });
  assert.strictEqual(b[0].success, false);
  const s = router('t', { msgType: 'sensorConfigGet', machineId: 'machine-001', requestId: 'b' });
  assert.strictEqual(s[0].success, false);
});
