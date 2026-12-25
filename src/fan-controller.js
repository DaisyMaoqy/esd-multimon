/**
 * 离子风机联动状态机（按继电器一个实例）
 *
 * 状态：OFF / START_PENDING / ON / STOP_PENDING / MANUAL_ON / MANUAL_OFF / FAULT
 * 优先级：MANUAL_OFF > FAULT > MANUAL_ON > auto
 *
 * 自动逻辑：
 *   - 红色预警（level3 或 absVolt > startV）持续 tOnMs → 发“启动”；
 *   - 电压 < stopV 持续 tOffMs → 发“停止”；
 *   - ON 超过 tMaxRunMs → 强制停机并告警；
 *   - 数据源断开超过 tDataTimeoutMs → FAULT，并安全停机。
 *
 * 多路版：每个继电器（风机）持有一个本类实例；共享风机的聚合输入由 fan-manager
 * 汇总为「最大等级 / 最大绝对电压」后传入，天然满足 OR 开机、AND 停机。
 * 所有时间来自注入的 now()（默认 Date.now），便于 QA 用假时钟做单元测试。
 * 执行器由 transport 注入（TCP 继电器或模拟适配器）。
 */
'use strict';

const DEFAULT_RULES = require('./esd-rules.js');

const FAN_STATES = Object.freeze([
  'OFF', 'START_PENDING', 'ON', 'STOP_PENDING', 'MANUAL_ON', 'MANUAL_OFF', 'FAULT'
]);
const MODES = Object.freeze(['auto', 'manual-on', 'manual-off']);
const ON_STATES = Object.freeze(['ON', 'START_PENDING', 'STOP_PENDING', 'MANUAL_ON']);

/** 该状态是否视为“风机应处于开启”。 */
function isOnState(state) { return ON_STATES.indexOf(state) >= 0; }

class FanController {
  /**
   * @param {object} options {rules, config, transport, onStateChange, onEvent, now, setTimeout, clearTimeout}
   */
  constructor(options) {
    const opts = options || {};
    this.rules = opts.rules || DEFAULT_RULES;
    const base = (this.rules && this.rules.DEFAULT_CONFIG) || DEFAULT_RULES.DEFAULT_CONFIG;
    this.config = Object.assign({}, base, opts.config || {});
    this.transport = opts.transport || null;
    this.onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : function () {};
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    this._clearTimeoutFn = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;

    this.state = 'OFF';
    this.mode = 'auto';
    this.since = this.now();
    this.reason = '待机，等待数据';
    this.pendingSince = null;
    this.onSince = null;
    this.sourceConnected = false;
    this.disconnectedSince = null;
    this._timer = null;
    this.lastFrame = null;
    this.lastLevel = 0;
    this.lastAbsVolt = 0;
    this.lastCommand = null;
    this.lastEvent = null;
    this.lastTest = null;
    this.alarm = null;
    // 手动指令待重发：链路瞬断时软失败后暂存，由轮询在链路恢复后原样补发。
    this.pendingManual = null;
    this.shutdownDone = false;
  }

  getConfig() { return Object.assign({}, this.config); }

  getState() {
    const now = this.now();
    return {
      state: this.state,
      mode: this.mode,
      simulated: !(this.transport && this.transport.simulated === false),
      reason: this.reason,
      statusLabel: this.statusLabel(),
      since: this.since,
      elapsedMs: Math.max(0, now - this.since),
      pendingMs: this.pendingSince == null ? 0 : Math.max(0, now - this.pendingSince),
      runMs: this.onSince == null ? 0 : Math.max(0, now - this.onSince),
      level: this.lastLevel,
      absVolt: this.lastAbsVolt,
      sourceConnected: this.sourceConnected,
      startV: this.config.startV,
      stopV: this.config.stopV,
      tOnMs: this.config.tOnMs,
      tOffMs: this.config.tOffMs,
      tMaxRunMs: this.config.tMaxRunMs,
      tDataTimeoutMs: this.config.tDataTimeoutMs,
      cmdRetry: this.config.cmdRetry,
      lastCommand: this.lastCommand ? Object.assign({}, this.lastCommand) : null,
      lastEvent: this.lastEvent ? Object.assign({}, this.lastEvent) : null,
      lastTest: this.lastTest ? Object.assign({}, this.lastTest) : null,
      pendingManual: this.pendingManual ? Object.assign({}, this.pendingManual) : null,
      alarm: this.alarm ? Object.assign({}, this.alarm) : null
    };
  }

  statusLabel() {
    switch (this.state) {
      case 'ON': return '运行中';
      case 'MANUAL_ON': return '强制开启';
      case 'START_PENDING':
      case 'STOP_PENDING': return '确认中';
      case 'FAULT': return '故障';
      case 'MANUAL_OFF': return '待机（闭锁）';
      default: return '待机';
    }
  }

  _stamp() {
    return new Date(this.now()).toLocaleString('zh-CN', { hour12: false });
  }

  _setState(next, reason) {
    const from = this.state;
    const reasonChanged = this.reason !== reason;
    this.state = next;
    this.reason = reason || '';
    this.since = this.now();
    if (from !== next || reasonChanged) {
      this.onStateChange(this.getState(), { from: from, to: next, reason: this.reason });
    }
  }

  _emit(type, message, extra) {
    const ev = Object.assign({
      type: type,
      message: message || '',
      at: this._stamp(),
      ts: this.now(),
      state: this.state,
      mode: this.mode
    }, extra || {});
    this.lastEvent = ev;
    this.onEvent(ev, this.getState());
  }

  _command(action, reason, eventType, opts) {
    const method = action === 'on' ? 'turnOn' : 'turnOff';
    const o = opts || {};
    let linkDown = false;
    if (o.retryOnLoss && this.transport && typeof this.transport.isReady === 'function') {
      try { linkDown = !this.transport.isReady(); } catch (e) { linkDown = false; }
    }
    const attempts = linkDown ? 1 : Math.max(1, Number(this.config.cmdRetry) || 1);
    let result = { ok: false, simulated: true, error: '未配置风机执行器' };
    let attempt = 0;
    for (; attempt < attempts; attempt++) {
      try {
        if (this.transport && typeof this.transport[method] === 'function') {
          const r = this.transport[method](reason);
          result = r && typeof r === 'object' ? r : { ok: r !== false, simulated: true };
        }
      } catch (e) {
        result = { ok: false, simulated: true, error: e.message };
      }
      if (result && result.ok !== false) break;
      if (linkDown) break;
    }
    if (linkDown && result && result.ok === false) {
      const msg = (result && result.error) || '风机链路未就绪，待重连后重发';
      this.lastCommand = {
        action: action, reason: reason || '', at: this._stamp(), ts: this.now(),
        ok: false, simulated: !!(result && result.simulated), attempts: attempt + 1,
        error: msg, deferred: true
      };
      return { ok: false, simulated: !!(result && result.simulated), error: msg, deferred: true };
    }
    this.lastCommand = {
      action: action,
      reason: reason || '',
      at: this._stamp(),
      ts: this.now(),
      ok: !!(result && result.ok !== false),
      simulated: !!(result && result.simulated),
      attempts: attempt + 1,
      error: result && result.error ? result.error : ''
    };
    if (!this.lastCommand.ok) {
      this.pendingSince = null;
      this.alarm = {
        type: 'COMMAND_FAILED',
        message: this.lastCommand.error || '风机指令执行失败',
        at: this._stamp()
      };
      this._setState('FAULT', '风机执行失败：' + this.lastCommand.error);
      this._emit('FAN_FAULT', this.reason, { alarm: true });
      return result;
    }
    this._emit(eventType || (action === 'on' ? 'FAN_START' : 'FAN_STOP'), reason || '');
    return result;
  }

  _manualCommand(action, reason, eventType) {
    const r = this._command(action, reason, eventType, { retryOnLoss: true });
    if (r && r.deferred === true) {
      this.pendingManual = {
        action: action,
        reason: reason || '',
        eventType: eventType || (action === 'on' ? 'FAN_START' : 'FAN_STOP'),
        at: this._stamp(),
        ts: this.now()
      };
      this._emit('FAN_CMD_DEFERRED',
        '风机链路重连中，' + (action === 'on' ? '启动' : '停止') + '指令待链路恢复后自动补发');
    } else if (r && r.ok !== false) {
      this.pendingManual = null;
    }
    return r;
  }

  retryPendingManual() {
    const p = this.pendingManual;
    if (!p) return null;
    if (this.mode === 'auto') { this.pendingManual = null; return null; }
    if (this.transport && typeof this.transport.isReady === 'function') {
      try { if (!this.transport.isReady()) return null; } catch (e) { return null; }
    }
    const r = this._command(p.action, p.reason, p.eventType);
    if (r && r.ok !== false) {
      this.pendingManual = null;
      this._emit('FAN_MANUAL_RETRY_OK',
        '风机链路已恢复，暂存的' + (p.action === 'on' ? '启动' : '停止') + '指令补发成功');
    }
    return r;
  }

  turnOffForReconfig() {
    if (!isOnState(this.state)) return { ok: true, skipped: true };
    return this._command('off', '切换继电器配置前安全停机', 'FAN_RECONFIG_STOP');
  }

  _timeoutStop() {
    this.pendingSince = null;
    const reason = '运行超过 ' + (this.config.tMaxRunMs / 1000).toFixed(0) + 's，强制停机';
    this.alarm = { type: 'MAX_RUN_TIMEOUT', message: reason, at: this._stamp() };
    this._setState('OFF', reason);
    this.onSince = null;
    this._command('off', reason, 'FAN_TIMEOUT');
    this._emit('FAN_TIMEOUT_ALARM', reason, { alarm: true });
  }

  onFrame(frame, level, absVolt) {
    if (!frame || typeof frame !== 'object') return this.getState();
    this.lastFrame = frame;
    const lv = Number(level);
    this.lastLevel = Number.isFinite(lv) ? lv : 0;
    const av = Number(absVolt);
    this.lastAbsVolt = Number.isFinite(av) ? av : 0;

    if (!this.sourceConnected) this.onSourceStatus(true);

    if (this.transport && typeof this.transport.isReady === 'function' &&
        typeof this.transport.warmUp === 'function') {
      try {
        if (!this.transport.isReady()) this.transport.warmUp();
      } catch (e) { /* warmUp 内部已吞异常 */ }
    }

    const now = this.now();
    const red = this.lastLevel === 3 || this.rules.shouldStart(this.lastAbsVolt, this.config);
    const low = this.rules.shouldStop(this.lastAbsVolt, this.config);

    if (this.state === 'FAULT' && this.sourceConnected && this.alarm &&
        this.alarm.type === 'COMMAND_FAILED') {
      const elapsed = now - this.since;
      const recoverMs = Number(this.config.faultRecoverMs) || 8000;
      let linkReady = false;
      if (this.transport && typeof this.transport.isReady === 'function') {
        try { linkReady = !!this.transport.isReady(); } catch (e) { linkReady = false; }
      }
      if (elapsed >= 200 && (linkReady || elapsed >= recoverMs)) {
        this.alarm = null;
        this._setState('OFF', '风机通信恢复，故障闭锁自动解除，重新等待判级');
        this._emit('FAULT_CLEARED', '风机指令通信恢复，故障自动解除，联动继续');
      }
    }

    if (this.mode === 'manual-off' || this.state === 'FAULT') return this.getState();
    if (this.mode === 'manual-on') {
      if (this.state !== 'MANUAL_ON') this._setState('MANUAL_ON', '强制开启（手动）');
      return this.getState();
    }

    if (this.state === 'ON' || this.state === 'STOP_PENDING') {
      if (this.onSince != null && now - this.onSince >= this.config.tMaxRunMs) {
        this._timeoutStop();
        return this.getState();
      }
    }

    switch (this.state) {
      case 'OFF':
        if (red) {
          this.pendingSince = now;
          this._setState('START_PENDING', '红色预警确认中：' + this.lastAbsVolt.toFixed(0) + ' V');
          this._emit('START_PENDING',
            '检测到红色预警，开始 ' + (this.config.tOnMs / 1000).toFixed(1) + 's 确认',
            { absVolt: this.lastAbsVolt });
        }
        break;

      case 'START_PENDING':
        if (!red) {
          this.pendingSince = null;
          this._setState('OFF', '红色预警消失，取消启动');
          this._emit('START_CANCELLED', '电压回落，未达到持续确认时间');
        } else if (now - this.pendingSince >= this.config.tOnMs) {
          const reason = '红色预警持续 ' + this.lastAbsVolt.toFixed(0) + ' V';
          const r = this._command('on', reason, 'FAN_START', { retryOnLoss: true });
          if (r && r.deferred === true) {
            this.pendingSince = now;
            this._emit('FAN_CMD_DEFERRED', '风机链路重连中，启动指令延后重发');
            break;
          }
          if (r && r.ok === false) break;
          this.pendingSince = null;
          this._setState('ON', reason);
          this.onSince = now;
        }
        break;

      case 'ON':
        if (low) {
          this.pendingSince = now;
          this._setState('STOP_PENDING', '电压恢复确认中：' + this.lastAbsVolt.toFixed(0) + ' V');
          this._emit('STOP_PENDING',
            '电压低于停止阈值，开始 ' + (this.config.tOffMs / 1000).toFixed(1) + 's 恢复确认',
            { absVolt: this.lastAbsVolt });
        }
        break;

      case 'STOP_PENDING':
        if (!low) {
          this.pendingSince = null;
          this._setState('ON', '电压回升，取消停止');
          this._emit('STOP_CANCELLED', '电压高于停止阈值，风机继续运行');
        } else if (now - this.pendingSince >= this.config.tOffMs) {
          const reason = '电压恢复至 ' + this.lastAbsVolt.toFixed(0) + ' V 持续确认';
          const r = this._command('off', reason, 'FAN_STOP', { retryOnLoss: true });
          if (r && r.deferred === true) {
            this.pendingSince = now;
            this._emit('FAN_CMD_DEFERRED', '风机链路重连中，停止指令延后重发');
            break;
          }
          if (r && r.ok === false) break;
          this.pendingSince = null;
          this._setState('OFF', reason);
          this.onSince = null;
        }
        break;

      default:
        break;
    }
    return this.getState();
  }

  setMode(mode) {
    if (MODES.indexOf(mode) < 0) return this.getState();
    const now = this.now();
    this.pendingSince = null;
    this.mode = mode;

    if (mode === 'manual-off') {
      const wasOn = isOnState(this.state);
      this._setState('MANUAL_OFF', '强制关闭（手动闭锁）');
      this.alarm = null;
      if (wasOn || this.state === 'MANUAL_ON') {
        this._manualCommand('off', '手动强制关闭', 'FAN_MANUAL_OFF');
      } else {
        this.pendingManual = null;
      }
      this._emit('MODE_CHANGE', '控制模式：强制关闭（闭锁自动逻辑）');
    } else if (mode === 'manual-on') {
      if (this.state === 'FAULT') {
        this._emit('MODE_BLOCKED', '故障状态下强制开启被闭锁，请先恢复数据源或切强制关闭');
      } else {
        this.onSince = now;
        this._setState('MANUAL_ON', '强制开启（手动）');
        this._manualCommand('on', '手动强制开启', 'FAN_MANUAL_ON');
      }
      this._emit('MODE_CHANGE', '控制模式：强制开启');
    } else {
      const wasOn = isOnState(this.state);
      this.onSince = null;
      this._setState('OFF', this.sourceConnected
        ? '切换自动模式，等待判级'
        : '切换自动模式，等待采集数据（需先开始采集）');
      this.pendingManual = null;
      if (wasOn) this._command('off', '切换自动模式，安全复位', 'FAN_RESET');
      this._emit('MODE_CHANGE', '控制模式：自动');
    }
    return this.getState();
  }

  test(action) {
    if (action !== 'on' && action !== 'off') return { ok: false, simulated: true, error: '无效的点动动作' };
    const reason = action === 'on' ? '点动测试开启' : '点动测试关闭';
    const result = this._command(action, reason,
      action === 'on' ? 'FAN_TEST_ON' : 'FAN_TEST_OFF', { retryOnLoss: true });
    this.lastTest = {
      action: action,
      at: this._stamp(),
      ok: !!(result && result.ok !== false),
      deferred: !!(result && result.deferred === true),
      simulated: !!(result && result.simulated)
    };
    return result;
  }

  onSourceStatus(connected) {
    const isConnected = !!connected;
    this.sourceConnected = isConnected;
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    if (isConnected) {
      this.disconnectedSince = null;
      if (this.state === 'FAULT') {
        this.alarm = null;
        if (this.mode === 'manual-on') {
          this._setState('MANUAL_ON', '数据源恢复，手动强制开启');
          this._manualCommand('on', '数据源恢复后强制开启', 'FAN_MANUAL_ON');
        } else if (this.mode === 'manual-off') {
          this._setState('MANUAL_OFF', '数据源恢复，保持手动闭锁');
        } else {
          this._setState('OFF', '数据源恢复，自动模式待机');
        }
        this._emit('FAULT_CLEARED', '数据源恢复，故障闭锁解除');
      }
      return this.getState();
    }

    this.disconnectedSince = this.now();
    this._emit('SOURCE_LOST', '数据源连接中断，开始 ' +
      (this.config.tDataTimeoutMs / 1000).toFixed(1) + 's 超时计时');
    const self = this;
    this._timer = this._setTimeoutFn(function () {
      self._timer = null;
      self.checkSourceTimeout();
    }, this.config.tDataTimeoutMs);
    return this.getState();
  }

  checkSourceTimeout() {
    if (this.sourceConnected || this.disconnectedSince == null) return false;
    if (this.now() - this.disconnectedSince < this.config.tDataTimeoutMs) return false;
    if (this.state === 'FAULT') return false;
    const wasOn = isOnState(this.state);
    this.pendingSince = null;
    this.alarm = {
      type: 'DATA_TIMEOUT',
      message: '数据源超过 ' + (this.config.tDataTimeoutMs / 1000).toFixed(1) + 's 未更新',
      at: this._stamp()
    };
    this._setState('FAULT', '数据源超时未更新，联动进入故障');
    if (wasOn) this._command('off', '数据源超时安全停机', 'FAN_FAULT_STOP');
    this._emit('FAN_FAULT', this.alarm.message, { alarm: true });
    return true;
  }

  resetForNewSession() {
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    const wasOn = isOnState(this.state);
    this.mode = 'auto';
    this.state = 'OFF';
    this.reason = '新一轮采集：自动模式待机';
    this.since = this.now();
    this.pendingSince = null;
    this.onSince = null;
    this.disconnectedSince = null;
    this.sourceConnected = false;
    this.alarm = null;
    this.lastTest = null;
    this.pendingManual = null;
    this.shutdownDone = false;
    this._emit('SESSION_RESET', '新一轮采集：风机联动已复位为自动模式');
    return { state: this.getState(), wasOn: wasOn };
  }

  shutdown() {
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    this.sourceConnected = false;
    this.pendingSince = null;
    this.pendingManual = null;
    const result = this._command('off', '程序退出安全位', 'FAN_SHUTDOWN');
    this.onSince = null;
    this._setState('OFF', '已停机（退出安全位）');
    this.shutdownDone = true;
    this._emit('SHUTDOWN', '风机联动已关闭，安全位已写入日志');
    return result;
  }
}

module.exports = FanController;
module.exports.FanController = FanController;
module.exports.FAN_STATES = FAN_STATES;
module.exports.MODES = MODES;
