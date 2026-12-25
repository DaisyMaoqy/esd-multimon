/**
 * 离子风机模拟执行器（fan-transport）
 * 不打开任何串口、不操作真实硬件：turnOn/turnOff 只做两件事——
 *   1) 把动作 + 时间 + 原因追加到本地日志 ESD-FanLog/fan.log（UTF-8，appendFileSync）；
 *   2) 调用注入的 onCommandLog 回调，供主进程广播到界面 / 写事件行。
 */
'use strict';

const path = require('path');
const { appendFanLogLine } = require('./fan-log.js');

class MockFanTransport {
  /**
   * @param {object} options {onCommandLog(entry,line), logDir, now}
   */
  constructor(options) {
    const opts = options || {};
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.onCommandLog = typeof opts.onCommandLog === 'function' ? opts.onCommandLog : null;
    this.logDir = opts.logDir || path.join(process.cwd(), 'ESD-FanLog');
    this.logPath = path.join(this.logDir, 'fan.log');
    this.entries = [];
  }

  _write(action, reason) {
    const ts = this.now();
    const at = new Date(ts).toLocaleString('zh-CN', { hour12: false });
    const text = reason == null ? '' : String(reason);
    const entry = {
      action: action,
      at: at,
      ts: ts,
      reason: text,
      simulated: true
    };
    this.entries.push(Object.assign({}, entry));
    const line = '[' + at + '] ' + (action === 'ON' ? '启动' : '停止') +
                 ' | 原因：' + text + ' | 模拟执行\n';
    const logError = appendFanLogLine(this.logDir, line, this.logPath);
    if (this.onCommandLog) {
      try {
        this.onCommandLog(Object.assign({}, entry, logError ? { logError: logError } : {}), line);
      } catch (e) { /* 渲染层异常忽略，动作已记录到日志 */ }
    }
    return {
      ok: logError ? false : true,
      simulated: true,
      entry: entry,
      error: logError || ''
    };
  }

  turnOn(reason) { return this._write('ON', reason); }
  turnOff(reason) { return this._write('OFF', reason); }
}

module.exports = MockFanTransport;
module.exports.MockFanTransport = MockFanTransport;
