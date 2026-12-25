/**
 * 离子风机 TCP 继电器执行器（fan-transport-tcp）
 *
 * 通过 TCP 连接串口服务器的开关量 IO 控制端口（默认 3022），用 Modbus RTU 帧
 * 控制 DO 输出闭合/断开，进而启动/停止风机。
 * 实测帧（DO1，从站 1）：
 *   闭合 FF00：01 05 00 00 FF 00 8C 3A
 *   断开 0000：01 05 00 00 00 00 CD CA
 *
 * 接口与 MockFanTransport 一致：turnOn(reason)/turnOff(reason) 同步返回
 * { ok, simulated:false, error }。状态机无需改动。
 *
 * 硬件状态反馈：readDoStatus(cb) 发功能码 01 读 DO 实际闭合状态，
 * 设备返回 01 01 01 XX CRC（XX 低 4 位 = DO1~DO4）。这是“界面状态”与
 * “风机真实状态”对账的唯一可信来源。
 */
'use strict';

const net = require('net');
const path = require('path');
const { appendFanLogLine } = require('./fan-log.js');
const { modbusCrc16 } = require('./modbus-link.js');

/** 生成“写单个 DO”的 Modbus RTU 帧（功能码 05）。 */
function buildDoFrame(slaveId, doIndex, on) {
  const sid = (Number(slaveId) || 1) & 0xFF;
  const reg = Math.max(0, (Number(doIndex) || 1) - 1);
  const body = Buffer.from([
    sid, 0x05,
    (reg >> 8) & 0xFF, reg & 0xFF,
    on ? 0xFF : 0x00, 0x00
  ]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

/** 生成“读 DO 状态”帧（功能码 01，读 4 路线圈）。 */
function buildReadDoFrame(slaveId) {
  const sid = (Number(slaveId) || 1) & 0xFF;
  const body = Buffer.from([sid, 0x01, 0x00, 0x00, 0x00, 0x04]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

/** 从返回字节流解析读 DO 状态响应帧（01 01 01 XX CRC），CRC 校验区分写帧回显。 */
function parseDoStatus(buf) {
  for (let i = 0; i + 6 <= buf.length; i++) {
    if (buf[i + 1] !== 0x01 || buf[i + 2] !== 0x01) continue;
    const frame = buf.slice(i, i + 6);
    const body = frame.slice(0, 4);
    const crc = modbusCrc16(body);
    if ((crc & 0xFF) === frame[4] && ((crc >> 8) & 0xFF) === frame[5]) {
      return { mask: frame[3], frame: frame, offset: i };
    }
  }
  return null;
}

class TcpFanTransport {
  /**
   * @param {object} options {host, port, slaveId, doIndex, invertLogic, connectTimeout, reconnectMs, onCommandLog, logDir, now}
   */
  constructor(options) {
    const opts = options || {};
    this.simulated = false;
    this.host = opts.host || '192.168.1.233';
    this.port = Number(opts.port) || 3022;
    this.slaveId = Number.isFinite(opts.slaveId) ? (opts.slaveId & 0xFF) : 1;
    this.doIndex = Number(opts.doIndex) || 1;
    this.invertLogic = !!opts.invertLogic;
    this.connectTimeout = Number(opts.connectTimeout) || 3000;
    this.reconnectMs = Number(opts.reconnectMs) || 5000;

    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.onCommandLog = typeof opts.onCommandLog === 'function' ? opts.onCommandLog : null;
    this.logDir = opts.logDir || path.join(process.cwd(), 'ESD-FanLog');
    this.logPath = path.join(this.logDir, 'fan.log');

    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.shouldReconnect = true;
    this.lastError = '';
    this.lastEcho = null;
    this._rxBuffer = Buffer.alloc(0);
    this._pendingEcho = null;
    this._echoTimer = null;
    this._pendingRead = null;
    this.lastDoStatus = null;
    this.lastOnAt = 0;
    this.lastOffAt = 0;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._readFailCount = 0;
    this.entries = [];

    this._ensureSocket();
  }

  _stamp(ts) {
    return new Date(ts == null ? this.now() : ts).toLocaleString('zh-CN', { hour12: false });
  }

  _clearPendingEcho() {
    this._pendingEcho = null;
    if (this._echoTimer) { clearTimeout(this._echoTimer); this._echoTimer = null; }
  }

  _findException() {
    if (!this._pendingRead) return null;
    const head = Buffer.from([this.slaveId, 0x81]);
    const idx = this._rxBuffer.indexOf(head);
    if (idx < 0 || idx + 3 > this._rxBuffer.length) return null;
    const code = this._rxBuffer[idx + 2];
    let len = 3;
    if (idx + 5 <= this._rxBuffer.length) {
      const crc = modbusCrc16(this._rxBuffer.slice(idx, idx + 3));
      if ((crc & 0xFF) === this._rxBuffer[idx + 3] && ((crc >> 8) & 0xFF) === this._rxBuffer[idx + 4]) len = 5;
    }
    return { pos: idx, len: len, code: code };
  }

  _handleData(chunk) {
    this._rxBuffer = Buffer.concat([this._rxBuffer, chunk]);
    if (this._rxBuffer.length > 512) this._rxBuffer = this._rxBuffer.slice(-512);

    let guard = 0;
    while (guard++ < 16) {
      const echoIdx = this._pendingEcho ? this._rxBuffer.indexOf(this._pendingEcho) : -1;
      const parsed = parseDoStatus(this._rxBuffer);
      const exc = this._findException();
      if (echoIdx < 0 && !parsed && !exc) break;

      const cands = [];
      if (echoIdx >= 0) cands.push({ pos: echoIdx, type: 'echo' });
      if (parsed) cands.push({ pos: parsed.offset, type: 'status' });
      if (exc) cands.push({ pos: exc.pos, type: 'exc' });
      cands.sort((a, b) => a.pos - b.pos);
      const first = cands[0];

      if (first.type === 'echo') {
        const want = this._pendingEcho;
        this._rxBuffer = this._rxBuffer.slice(first.pos + want.length);
        this.lastEcho = { frame: want.toString('hex').toUpperCase(), at: this._stamp() };
        this._clearPendingEcho();
        continue;
      }
      if (first.type === 'exc') {
        this._rxBuffer = this._rxBuffer.slice(first.pos + exc.len);
        const pend = this._pendingRead;
        this._pendingRead = null;
        if (pend && pend.timer) clearTimeout(pend.timer);
        const err = '设备返回 Modbus 异常 0x81/0x' + exc.code.toString(16).toUpperCase() +
                    '（读 DO 失败，设备 IO 口忙或未就绪）';
        this.lastError = err;
        if (pend && typeof pend.cb === 'function') pend.cb({ ok: false, error: err, cached: this.lastDoStatus });
        continue;
      }
      if (first.type !== 'status') break;

      this._rxBuffer = this._rxBuffer.slice(parsed.offset + parsed.frame.length);
      const mask = parsed.mask;
      const inv = this.invertLogic;
      const bit = (m) => inv ? !m : !!m;
      this.lastDoStatus = {
        mask: mask,
        do1: bit(mask & 0x01), do2: bit(mask & 0x02),
        do3: bit(mask & 0x04), do4: bit(mask & 0x08),
        at: this._stamp(), ts: this.now(), ok: true
      };
      const pend = this._pendingRead;
      this._pendingRead = null;
      if (pend && pend.timer) clearTimeout(pend.timer);
      if (pend && typeof pend.cb === 'function') pend.cb(this.lastDoStatus);
    }
  }

  _ensureSocket() {
    if (this.socket && this.connected && !this.socket.destroyed) return true;
    if (this.connecting) return false;

    this.connecting = true;
    this.lastError = '';
    let sock;
    try {
      sock = new net.Socket();
      sock.setNoDelay(true);
    } catch (e) {
      this.connecting = false;
      this.lastError = '创建 socket 失败：' + e.message;
      return false;
    }

    const self = this;
    this.socket = sock;

    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    this._connectTimer = setTimeout(function () {
      if (self.connecting) {
        self.lastError = '连接 ' + self.host + ':' + self.port + ' 超时';
        try { sock.destroy(); } catch (e) {}
      }
    }, this.connectTimeout);

    sock.on('connect', function () {
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
      self.connected = true;
      self.connecting = false;
      self.lastError = '';
    });

    sock.on('data', function (chunk) { self._handleData(chunk); });

    sock.on('error', function (err) {
      self.lastError = 'TCP 错误：' + err.message;
      self.connected = false;
      self.connecting = false;
      self._rxBuffer = Buffer.alloc(0);
      self._clearPendingEcho();
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
    });

    sock.on('close', function () {
      self.connected = false;
      self.connecting = false;
      self._rxBuffer = Buffer.alloc(0);
      self._clearPendingEcho();
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
      if (self.shouldReconnect && !self._reconnectTimer) {
        self._reconnectTimer = setTimeout(function () {
          self._reconnectTimer = null;
          if (self.shouldReconnect) self._ensureSocket();
        }, self.reconnectMs);
      }
    });

    try {
      sock.connect(this.port, this.host);
    } catch (e) {
      this.connecting = false;
      this.lastError = '连接失败：' + e.message;
      return false;
    }
    return false;
  }

  _write(action, reason, frame, ok, error) {
    const ts = this.now();
    const at = this._stamp(ts);
    const entry = {
      action: action,
      at: at,
      ts: ts,
      reason: reason == null ? '' : String(reason),
      simulated: false,
      transport: 'tcp',
      host: this.host,
      port: this.port,
      doIndex: this.doIndex,
      frame: frame.toString('hex').toUpperCase(),
      ok: !!ok,
      error: error || ''
    };
    this.entries.push(Object.assign({}, entry));
    if (action === 'ON' && ok) this.lastOnAt = ts;
    if (action === 'OFF' && ok) this.lastOffAt = ts;
    const verb = action === 'ON' ? '启动' : '停止';
    const line = '[' + at + '] ' + verb + ' | 原因：' + entry.reason +
                 ' | DO' + this.doIndex + ' ' + entry.frame +
                 ' | TCP ' + this.host + ':' + this.port +
                 (ok ? ' | 已发送' : ' | 发送失败：' + (error || '')) + '\n';

    const logError = appendFanLogLine(this.logDir, line, this.logPath);
    if (logError) entry.error = (entry.error ? entry.error + '；' : '') + '日志写入失败：' + logError;

    if (this.onCommandLog) {
      try { this.onCommandLog(Object.assign({}, entry), line); } catch (e) { /* 忽略 */ }
    }
    return entry;
  }

  _submit(action, reason) {
    const logicalOn = action === 'ON';
    const on = this.invertLogic ? !logicalOn : logicalOn;
    const frame = buildDoFrame(this.slaveId, this.doIndex, on);
    let ok = false;
    let error = '';

    if (!this._ensureSocket()) {
      error = this.lastError || ('TCP ' + this.host + ':' + this.port + ' 连接未就绪');
    } else {
      try {
        this.socket.write(frame, function () { /* 异步写失败仅记日志 */ });
        this._pendingEcho = frame;
        if (this._echoTimer) clearTimeout(this._echoTimer);
        this._echoTimer = setTimeout(() => this._clearPendingEcho(), 2000);
        ok = true;
      } catch (e) {
        error = '写 TCP 失败：' + e.message;
        this.lastError = error;
      }
    }

    const entry = this._write(action, reason, frame, ok, error);
    return { ok: ok, simulated: false, error: error, entry: entry, frame: frame };
  }

  turnOn(reason) { return this._submit('ON', reason); }
  turnOff(reason) { return this._submit('OFF', reason); }

  warmUp() {
    try { this._ensureSocket(); } catch (e) {}
  }

  readDoStatus(cb) {
    const self = this;
    const done = (r) => {
      if (r && r.ok) {
        self._readFailCount = 0;
      } else {
        self._readFailCount++;
        if (self._readFailCount >= 3 && self.connected && self.socket && !self.socket.destroyed) {
          self._readFailCount = 0;
          self.lastError = '读 DO 连续失败，疑似半死连接，已强制断开重连';
          try { self.socket.destroy(); } catch (e) {}
        }
      }
      if (typeof cb === 'function') cb(r);
    };
    if (this._pendingRead) {
      done({ ok: false, error: '上一次读状态尚未完成', cached: this.lastDoStatus });
      return;
    }
    if (!this._ensureSocket()) {
      done({ ok: false, error: this.lastError || ('TCP ' + this.host + ':' + this.port + ' 未就绪'), cached: this.lastDoStatus });
      return;
    }
    const frame = buildReadDoFrame(this.slaveId);
    const pend = { cb: cb, timer: null };
    pend.timer = setTimeout(function () {
      if (self._pendingRead === pend) {
        self._pendingRead = null;
        done({ ok: false, error: '读 DO 状态超时', cached: self.lastDoStatus });
      }
    }, Math.max(500, Math.min(this.connectTimeout, 2000)));
    this._pendingRead = pend;
    try {
      this.socket.write(frame);
    } catch (e) {
      if (pend.timer) clearTimeout(pend.timer);
      this._pendingRead = null;
      done({ ok: false, error: '写读状态帧失败：' + e.message, cached: self.lastDoStatus });
    }
  }

  isReady() {
    return !!(this.connected && this.socket && !this.socket.destroyed);
  }

  status() {
    return {
      host: this.host,
      port: this.port,
      connected: this.connected,
      connecting: this.connecting,
      doIndex: this.doIndex,
      invertLogic: this.invertLogic,
      lastError: this.lastError,
      lastEcho: this.lastEcho ? Object.assign({}, this.lastEcho) : null,
      lastDoStatus: this.lastDoStatus ? Object.assign({}, this.lastDoStatus) : null,
      lastOnAt: this.lastOnAt,
      lastOffAt: this.lastOffAt
    };
  }

  destroy() {
    this.shouldReconnect = false;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    this._clearPendingEcho();
    if (this._pendingRead) {
      const pend = this._pendingRead;
      this._pendingRead = null;
      if (pend.timer) clearTimeout(pend.timer);
      if (typeof pend.cb === 'function') pend.cb({ ok: false, error: '连接已关闭', cached: this.lastDoStatus });
    }
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.destroy(); } catch (e) {}
    }
    this.socket = null;
    this.connected = false;
  }
}

module.exports = TcpFanTransport;
module.exports.TcpFanTransport = TcpFanTransport;
module.exports.buildDoFrame = buildDoFrame;
module.exports.buildReadDoFrame = buildReadDoFrame;
module.exports.parseDoStatus = parseDoStatus;
module.exports.modbusCrc16 = modbusCrc16;
