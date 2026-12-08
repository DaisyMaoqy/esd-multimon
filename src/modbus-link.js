/**
 * 串口服务器采集内核（Modbus-RTU over TCP，多从站轮询）
 *
 * 现场依据《静电传感器数据格式与页面展示对接指南》：
 *   - 新款机型 JDC-M03/W03AM/W03AF/W03ZF/YMJDC-W01 输出标准 Modbus-RTU，
 *     经串口服务器转 TCP（说明书示例 192.168.1.174:4001），RS485 总线从站地址 1–15。
 *   - 读输入寄存器 0x1000 起 9 个（功能码 0x04）：
 *     1000 温度 float32 / 1002 湿度 float32 / 1004 静电压 kV float32 /
 *     1006 传感器原始值 float32 / 1008 报警等级 uint16，大端。
 *
 * 一条串口服务器 = 一个 ModbusTcpLink：同一 TCP 链路上按从站地址串行轮询
 * （RS485 半双工总线的固有约束，4001 透传口也只支持一问一答）；
 * 多条链路各自独立并行运行，互不阻塞。
 *
 * 事件：
 *   data   {linkId, slave, deviceId, label, temperature, humidity, value, raw, level, online:true, date}
 *   offline{linkId, slave, deviceId, label, reason}
 *   status {linkId, connected, msg}
 *   error  {linkId, msg}
 */
'use strict';

const net = require('net');
const { EventEmitter } = require('events');

// ---------- Modbus-RTU 帧 ----------
function modbusCrc16(buf) {
  let crc = 0xFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
    }
  }
  return crc;
}

// 读输入寄存器 0x1000 起 9 个寄存器
function buildReadFrame(slaveId) {
  const body = Buffer.from([slaveId, 0x04, 0x10, 0x00, 0x00, 0x09]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

function parseRtuFrame(res, expectSlave) {
  if (res.length < 5) throw new Error('响应帧过短');
  if (res[1] === 0x84) {   // 异常响应：功能码最高位置 1
    throw new Error('设备返回异常码 ' + res[2]);
  }
  if (res[1] !== 0x04) throw new Error('功能码不匹配(0x' + res[1].toString(16) + ')');
  if (res[0] !== expectSlave) throw new Error('从站地址不匹配(收到' + res[0] + ')');
  const count = res[2];
  if (count < 18) throw new Error('数据区不足18字节');
  const data = res.slice(3, 3 + count);
  if (data.length < 18) throw new Error('响应帧数据不完整');
  const gotCrc = res[res.length - 2] | (res[res.length - 1] << 8);
  if (modbusCrc16(res.slice(0, res.length - 2)) !== gotCrc) throw new Error('CRC 校验失败');
  return {
    temperature: +data.readFloatBE(0).toFixed(2),
    humidity: +data.readFloatBE(4).toFixed(2),
    value: +data.readFloatBE(8).toFixed(3),   // 静电压 kV
    raw: +data.readFloatBE(12).toFixed(2),
    level: data.readUInt16BE(16)              // 0正常 1/2/3 级
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => new Date().toLocaleString('zh-CN', { hour12: false });

// ---------- 真实链路 ----------
class ModbusTcpLink extends EventEmitter {
  /**
   * @param {object} cfg {linkId, host, port, slaves:[{slave, deviceId, label}],
   *                      interval, timeout, retries}
   */
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.linkId = cfg.linkId;
    this.interval = Math.max(200, Number(cfg.interval) || 1000);
    this.timeout = Math.max(200, Number(cfg.timeout) || 2000);
    this.retries = Math.max(0, Number(cfg.retries) || 1);   // 单从站本轮重发次数
    this.offlineMiss = 3;          // 连续失败 N 次判定通道离线
    this.stopped = false;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.pending = new Map();      // slaveId -> {resolve,reject,timer}
    this.failCount = new Map();    // slaveId -> 连续失败次数
    this.connected = false;
  }

  start() {
    this._loop();
  }

  stop() {
    this.stopped = true;
    this._rejectAll('采集已停止');
    if (this.sock) { try { this.sock.destroy(); } catch (e) {} this.sock = null; }
    this.connected = false;
  }

  _rejectAll(reason) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const { host, port } = this.cfg;
      const sock = net.createConnection({ host, port });
      let settled = false;
      const onErr = err => { if (!settled) { settled = true; sock.destroy(); reject(err); } };
      sock.setTimeout(5000, () => onErr(new Error('连接超时')));
      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        sock.setTimeout(0);
        this.sock = sock;
        this.buf = Buffer.alloc(0);
        sock.on('data', chunk => this._onData(chunk));
        sock.on('error', err => this.emit('error', { linkId: this.linkId, msg: '链路错误：' + err.message }));
        sock.on('close', () => {
          this.connected = false;
          this._rejectAll('TCP 连接断开');
          this.emit('status', { linkId: this.linkId, connected: false, msg: `与 ${host}:${port} 的连接已断开` });
        });
        this.connected = true;
        this.emit('status', { linkId: this.linkId, connected: true, msg: `已连接串口服务器 ${host}:${port}` });
        resolve();
      });
      sock.once('error', onErr);
    });
  }

  // RTU 帧流式提取：响应长度 = 1地址+1功能码+1字节数+count+2CRC
  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 3) {
      const count = this.buf[2];
      if (this.buf[1] !== 0x04 || count < 1 || count > 250) { this.buf = this.buf.slice(1); continue; }  // 重同步
      const need = 3 + count + 2;
      if (this.buf.length < need) break;
      const frame = this.buf.slice(0, need);
      this.buf = this.buf.slice(need);
      const slaveId = frame[0];
      const p = this.pending.get(slaveId);
      if (!p) continue;   // 迟到的旧响应，丢弃
      clearTimeout(p.timer);
      this.pending.delete(slaveId);
      try { p.resolve(parseRtuFrame(frame, slaveId)); }
      catch (e) { p.reject(e); }
    }
  }

  _request(slaveId) {
    return new Promise((resolve, reject) => {
      if (!this.sock || !this.sock.writable) return reject(new Error('TCP 未连接'));
      const old = this.pending.get(slaveId);
      if (old) { clearTimeout(old.timer); old.reject(new Error('请求被替换')); }
      const timer = setTimeout(() => {
        this.pending.delete(slaveId);
        reject(new Error('响应超时'));
      }, this.timeout);
      this.pending.set(slaveId, { resolve, reject, timer });
      this.sock.write(buildReadFrame(slaveId), err => {
        if (err) {
          const p = this.pending.get(slaveId);
          if (p) { clearTimeout(p.timer); this.pending.delete(slaveId); p.reject(err); }
        }
      });
    });
  }

  async _loop() {
    while (!this.stopped) {
      try {
        await this._connect();
        await this._pollRound();
        if (!this.stopped && !this.connected) await sleep(2000);   // 刚断线，短暂等待再重连
      } catch (e) {
        if (this.stopped) break;
        this.emit('notice', { linkId: this.linkId, level: 'link', msg: '链路异常：' + e.message });
        for (const s of this.cfg.slaves) this._markOffline(s, e.message);
        await sleep(3000);   // 断线重连间隔
      }
    }
  }

  // 一轮：按从站顺序逐个轮询；轮间补足 interval
  async _pollRound() {
    while (!this.stopped && this.connected) {
      const t0 = Date.now();
      for (const s of this.cfg.slaves) {
        if (this.stopped || !this.connected) break;
        let ok = false;
        let lastErr = null;
        for (let r = 0; r <= this.retries && !ok; r++) {
          try {
            const d = await this._request(s.slave);
            this.failCount.set(s.slave, 0);
            if (s._offlineReported) {
              s._offlineReported = false;
              this.emit('notice', { linkId: this.linkId, level: 'info', msg: `${s.label || s.deviceId}(从站${s.slave}) 已恢复` });
            }
            ok = true;
            this.emit('data', {
              linkId: this.linkId, slave: s.slave, deviceId: s.deviceId, label: s.label,
              temperature: d.temperature, humidity: d.humidity, value: d.value,
              raw: d.raw, level: d.level, online: true, date: now()
            });
          } catch (e) {
            lastErr = e;
            if (this.stopped || !this.connected) break;
          }
        }
        if (!ok && !this.stopped && this.connected) {
          this._markOffline(s, lastErr ? lastErr.message : '无响应');
        }
      }
      if (this.stopped) break;
      const wait = this.interval - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
    }
  }

  _markOffline(s, reason) {
    const n = (this.failCount.get(s.slave) || 0) + 1;
    this.failCount.set(s.slave, n);
    if (n >= this.offlineMiss) {
      if (!s._offlineReported) {
        s._offlineReported = true;
        this.emit('offline', { linkId: this.linkId, slave: s.slave, deviceId: s.deviceId, label: s.label, reason });
      }
    } else if (n === 1) {
      this.emit('notice', { linkId: this.linkId, level: 'warn', msg: `${s.label || s.deviceId}(从站${s.slave}) 读取失败：${reason}` });
    }
  }
}

// ---------- 模拟链路（无硬件验证界面与多路并发） ----------
class MockLink extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.linkId = cfg.linkId;
    this.interval = Math.max(200, Number(cfg.interval) || 1000);
    this.timer = null;
    this.phase = {};
  }
  start() {
    this.emit('status', { linkId: this.linkId, connected: true, msg: `模拟链路 ${this.cfg.host || 'MOCK'}:${this.cfg.port || '-'}（数据为仿真波形）` });
    this.timer = setInterval(() => this._tick(), this.interval);
    this._tick();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  _tick() {
    const i = Date.now() / 1000;
    for (const s of this.cfg.slaves) {
      const key = this.linkId + ':' + s.slave;
      if (!(key in this.phase)) this.phase[key] = Math.random() * 6.28;
      const ph = this.phase[key];
      let value = +(0.15 * Math.sin(i / 3 + ph) + (Math.random() - 0.5) * 0.08).toFixed(3);
      // 每通道随机注入尖峰，模拟人体活动带电事件
      const r = Math.random();
      if (r > 0.965) value = +(2.0 + Math.random() * 1.4).toFixed(3);
      else if (r > 0.93) value = +(1.1 + Math.random() * 0.8).toFixed(3);
      else if (r > 0.90) value = +Math.abs(-1 * (0.6 + Math.random() * 0.4)).toFixed(3) * -1;
      const sign = ph > 3.14 ? -1 : 1;
      value = +(value * sign).toFixed(3);
      const level = Math.abs(value * 1000) > 1500 ? 3 : Math.abs(value * 1000) > 1000 ? 2 : Math.abs(value * 1000) > 500 ? 1 : 0;
      this.emit('data', {
        linkId: this.linkId, slave: s.slave, deviceId: s.deviceId, label: s.label,
        temperature: +(25 + Math.sin(i / 20 + ph)).toFixed(2),
        humidity: +(50 + Math.cos(i / 25 + ph)).toFixed(2),
        value, raw: +(850 + Math.abs(value) * 420 + (Math.random() - 0.5) * 6).toFixed(2),
        level, online: true, date: now()
      });
    }
  }
}

module.exports = { ModbusTcpLink, MockLink, buildReadFrame, parseRtuFrame, modbusCrc16 };
