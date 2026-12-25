/**
 * 预加载脚本：向渲染进程暴露安全 API（contextBridge）。
 * 渲染进程不能直接访问 Node，所有 TCP 采集与配置读写通过主进程代理。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('esdApi', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  setConfig: cfg => ipcRenderer.send('set-config', cfg),
  start: opt => ipcRenderer.send('collect-start', opt || { saveCsv: true }),
  stop: () => ipcRenderer.send('collect-stop'),
  setBeep: on => ipcRenderer.send('set-beep', on),
  testConnect: (host, port, timeout) => ipcRenderer.send('test-connect', { host, port, timeout }),
  getMqttConfig: () => ipcRenderer.invoke('mqtt-get-config'),
  setMqttConfig: cfg => ipcRenderer.send('mqtt-set-config', cfg),
  testMqtt: cfg => ipcRenderer.invoke('mqtt-test', cfg),
  getFanState: relayId => ipcRenderer.invoke('fan-get-state', relayId),
  getAllFanStates: () => ipcRenderer.invoke('fan-get-all-states'),
  setFanMode: (relayId, mode) => ipcRenderer.send('fan-set-mode', { relayId, mode }),
  testFan: (relayId, action) => ipcRenderer.invoke('fan-test', { relayId, action }),
  openExternal: x => ipcRenderer.send('open-external', x),
  toggleFloat: () => ipcRenderer.send('toggle-float'),

  onData: cb => ipcRenderer.on('multi-data', (e, d) => cb(d)),
  onConfig: cb => ipcRenderer.on('config', (e, c) => cb(c)),
  onCollectState: cb => ipcRenderer.on('collect-state', (e, s) => cb(s)),
  onAppError: cb => ipcRenderer.on('app-error', (e, m) => cb(m)),
  onNotice: cb => ipcRenderer.on('app-notice', (e, n) => cb(n)),
  onCsvInfo: cb => ipcRenderer.on('csv-info', (e, d) => cb(d)),
  onCsvDone: cb => ipcRenderer.on('csv-done', (e, d) => cb(d)),
  onTestResult: cb => ipcRenderer.on('test-connect-result', (e, r) => cb(r)),
  onMqttConfig: cb => ipcRenderer.on('mqtt-config', (e, c) => cb(c)),
  onMqttStatus: cb => ipcRenderer.on('mqtt-status', (e, s) => cb(s)),
  onFanState: cb => ipcRenderer.on('fan-state', (e, p) => cb(p)),
  onFanCommand: cb => ipcRenderer.on('fan-command', (e, p) => cb(p)),
  onFanEvent: cb => ipcRenderer.on('fan-event', (e, p) => cb(p))
});
