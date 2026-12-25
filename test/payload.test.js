'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildSensorData, buildSensorStat } = require('../src/mqtt-payload.js');

const frame = {
  deviceId: 'ESD-01-M03', value: 0.164, raw: 4798,
  temperature: 24.26, humidity: 49.39, level: 0, date: '2026-12-25 15:07:08'
};
const base = {
  machineId: 'machine-001', sensorNumber: 'ESD-01', name: '工位A',
  lineId: 'LineA', deviceType: 'JDC_M03A2', voltageScale: 1000, voltageDecimals: 1
};

test('默认映射：origin=原始值，elecO/field=换算电压', () => {
  const p = buildSensorData(frame, base, { ip: '192.168.0.233', port: 4001 });
  assert.strictEqual(p.elec, 164);
  assert.strictEqual(p.elecO, 164);
  assert.strictEqual(p.field, 164);
  assert.strictEqual(p.origin, 4798);
});

test('映射开关：fieldSource/electrostaticAsElecO/rawAsOrigin 按配置取值', () => {
  const p = buildSensorData(frame, {
    ...base, fieldSource: 'raw', electrostaticAsElecO: false, rawAsOrigin: false
  }, { ip: '192.168.0.233', port: 4001 });
  assert.strictEqual(p.field, 4798);
  assert.strictEqual(p.elecO, 4798);
  assert.strictEqual(p.origin, 164);
  assert.strictEqual(p.elec, 164);
});

test('身份字段兜底：options.deviceType 为空时取 cfg.deviceType；链路端点跟随采集连接', () => {
  const p = buildSensorData(frame, base, { ip: '', port: null, deviceType: '' });
  assert.strictEqual(p.deviceType, 'JDC_M03A2');
  assert.strictEqual(p.lineId, 'LineA');
});

test('SensorData 契约字段齐全', () => {
  const p = buildSensorData(frame, base, { ip: '1.1.1.1', port: 4001, alarmLevels: { level1: 400, level2: 2000, level3: 2200 } });
  const required = ['msgType', 'machineId', 'datetime', 'datetimeStr', 'lineId', 'name', 'unitId',
    'subUnitId', 'svid', 'dvid', 'sensorNumber', 'stat', 'elecStr', 'elecStrUnit',
    'elecStrSecond', 'elecStrUnitSecond', 'rotateStr', 'needSave', 'elecO', 'elec', 'field',
    'origin', 'alarmLevel', 'alarmLevels', 'addr', 'ip', 'port', 'deviceType', 'rotateSpeed', 'temp', 'humi'];
  for (const k of required) assert.ok(Object.prototype.hasOwnProperty.call(p, k), `缺少字段 ${k}`);
});

test('SensorStat 枚举与字段', () => {
  const s = buildSensorStat(5, base, { sensorNumber: 'ESD-01', error: '' });
  assert.strictEqual(s.msgType, 'SensorStat');
  assert.strictEqual(s.state, 5);
  assert.strictEqual(s.stateName, 'ValidData');
  assert.strictEqual(s.sensorNumber, 'ESD-01');
});
