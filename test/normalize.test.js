'use strict';
// normalizeConfig 依赖 electron 桩件，避免在纯 Node 下加载主进程窗口/IPC
const Module = require('node:module');
const electronStub = {
  app: {
    getPath: () => '', isPackaged: false, requestSingleInstanceLock: () => true,
    on: () => {}, whenReady: () => ({ then() {} }), quit: () => {},
    getAppPath: () => process.cwd(), getFileIcon: () => ({ then: () => ({}) })
  },
  BrowserWindow: function () {
    return {
      webContents: { send() {}, on() {}, setZoomFactor() {} },
      isDestroyed: () => false, show() {}, hide() {}, close() {},
      setContentSize() {}, setPosition() {}, setBounds() {}, setIgnoreMouseEvents() {},
      loadFile() {}, removeMenu() {}, on() {}, setAlwaysOnTop() {}, setZoomFactor() {}
    };
  },
  ipcMain: { on() {}, handle() {} },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), on() {} },
  Menu: { buildFromTemplate: () => ({ popup() {} }) },
  Tray: function () {}
};
const origLoad = Module._load;
Module._load = function (req, ...args) {
  if (req === 'electron') return electronStub;
  return origLoad.call(this, req, ...args);
};

const test = require('node:test');
const assert = require('node:assert');
const main = require('../main.js');

test('归一化：QoS/轮询周期/DO 路号钳制，悬空绑定置空', () => {
  const cfg = main.normalizeConfig({
    mqtt: { enabled: true, qos: 5, ioPollIntervalMs: 50 },
    relays: [{ relayId: 'R1', host: '10.0.0.1', doIndex: 9, fanThreshold: { manualSet: true, startV: 2000, stopV: 900 } }],
    links: [{
      linkId: 'L1', host: 'h', port: 4001,
      slaves: [
        { slave: 1, deviceId: 'D1', label: '甲', relayId: 'R1' },
        { slave: 2, deviceId: 'D2', relayId: 'NOPE' }
      ]
    }]
  });
  assert.strictEqual(cfg.mqtt.qos, 2);
  assert.strictEqual(cfg.mqtt.ioPollIntervalMs, 200);
  assert.strictEqual(cfg.relays[0].doIndex, 4);
  assert.strictEqual(cfg.relays[0].fanThreshold.startV, 2000);
  assert.strictEqual(cfg.links[0].slaves[0].relayId, 'R1');
  assert.strictEqual(cfg.links[0].slaves[1].relayId, '');
  assert.strictEqual(cfg.links[0].slaves[0].identity.sensorNumber, 'D1');
  assert.strictEqual(cfg.links[0].slaves[0].identity.addr, 1);
});

test('归一化：manualSet=false 时启停阈值跟随三级线并派生停止线', () => {
  const cfg = main.normalizeConfig({
    globalLevels: { level1: 200, level2: 400, level3: 610 },
    relays: [{ fanThreshold: { manualSet: false } }]
  });
  assert.strictEqual(cfg.relays[0].fanThreshold.startV, 610);
  assert.strictEqual(cfg.relays[0].fanThreshold.stopV, 310);
});
