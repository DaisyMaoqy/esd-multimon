/**
 * 悬浮球预加载：仅提供渲染多路总览所需的最小接口。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('floatApi', {
  onMulti: cb => ipcRenderer.on('float-multi', (e, d) => cb(d)),
  onConfig: cb => ipcRenderer.on('float-config', (e, c) => cb(c)),
  ignoreMouse: b => ipcRenderer.send('float-ignore', !!b),
  dragStart: () => ipcRenderer.send('float-drag-start'),
  dragTick: () => ipcRenderer.send('float-drag-tick'),
  dragEnd: () => ipcRenderer.send('float-drag-end'),
  resize: h => ipcRenderer.send('float-resize', h),
  openMain: () => ipcRenderer.send('float-open-main'),
  contextMenu: () => ipcRenderer.send('float-context-menu'),
  close: () => ipcRenderer.send('float-close')
});
