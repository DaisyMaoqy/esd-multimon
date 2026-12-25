'use strict';

/**
 * fan-manager.js — 继电器（风机）池管理器（多路版新建）
 *
 * 与单点版「全局一套状态机 + 一套执行器」不同，这里按 relayId 粒度各持一个
 * FanController + Transport，绑定关系由从站的 relayId 决定：
 *   - 一对一：一个传感器绑一台风机；
 *   - 一对多：多个传感器共用一台风机，状态机按「最大等级 / 最大绝对电压」聚合输入，
 *     天然等价于 OR 开机（任一超限）、AND 停机（全部回落），共用该风机一套阈值。
 *
 * 职责：随采集启停创建/复位/销毁实例；按轮询周期读 DO 做硬件对账；数据源在线/离线
 * 聚合通知；手动强开/强关/点动；配置热重建。任何继电器异常只落状态与回调，不抛进采集主流程。
 */

const FanController = require('./fan-controller.js');
const MockFanTransport = require('./fan-transport.js');
const TcpFanTransport = require('./fan-transport-tcp.js');
const reconcile = require('./fan-reconcile.js');
const { deriveFanStopV } = require('./esd-rules.js');

const DEFAULT_POLL_MS = 1000;

function transportSignature(cfg) {
  return [cfg.enabled, cfg.host, cfg.port, cfg.slaveId, cfg.doIndex,
    cfg.invertLogic, cfg.connectTimeout, cfg.reconnectMs].join('|');
}

class FanManager {
  /**
   * @param {object} opts {
   *   logDir, now,
   *   onState(relayId, state, hw), onEvent(relayId, event, state),
   *   onCommand(relayId, entry), onNotice(relayId, msg, level)
   * }
   */
  constructor(opts = {}) {
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.logDir = opts.logDir;
    this.onState = typeof opts.onState === 'function' ? opts.onState : () => {};
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
    this.onCommand = typeof opts.onCommand === 'function' ? opts.onCommand : () => {};
    this.onNotice = typeof opts.onNotice === 'function' ? opts.onNotice : () => {};
    this.onIoState = typeof opts.onIoState === 'function' ? opts.onIoState : () => {};

    /** @type {Map<string, Unit>} */
    this.units = new Map();
    this.pollTimer = null;
    this.pollGen = 0;
    this.pollMs = DEFAULT_POLL_MS;
    this.started = false;
  }

  // ---------- 实例构造 ----------

  _createTransport(relayId, cfg) {
    const onCommand = (entry) => this.onCommand(relayId, entry);
    if (cfg.enabled) {
      return new TcpFanTransport({
        host: cfg.host, port: cfg.port, slaveId: cfg.slaveId, doIndex: cfg.doIndex,
        invertLogic: cfg.invertLogic, connectTimeout: cfg.connectTimeout, reconnectMs: cfg.reconnectMs,
        logDir: this.logDir, onCommandLog: onCommand
      });
    }
    return new MockFanTransport({ logDir: this.logDir, onCommandLog: onCommand });
  }

  _applyThresholds(unit, cfg, globalLevels) {
    const ft = cfg.fanThreshold || {};
    if (ft.manualSet) {
      unit.controller.config.startV = ft.startV;
      unit.controller.config.stopV = ft.stopV;
    } else {
      const t3 = globalLevels && Number.isFinite(globalLevels.level3) ? globalLevels.level3 : 1500;
      unit.controller.config.startV = t3;
      unit.controller.config.stopV = deriveFanStopV(t3);
    }
  }

  _createUnit(cfg, globalLevels) {
    const relayId = cfg.relayId;
    const transport = this._createTransport(relayId, cfg);
    const unit = {
      relayId,
      cfg,
      transport,
      controller: null,
      testHoldOn: false,
      lastHwSnapshot: null,
      lastStopAt: 0,
      lastStartAt: 0,
      missStreak: 0,
      hwFailStreak: 0,
      /** @type {Map<string, {level:number, absVolt:number, online:boolean}>} */
      bound: new Map()
    };
    const controller = new FanController({
      config: {},
      transport,
      onStateChange: (state) => {
        // 联动一旦离开待机/确认态，清掉点动保持，避免对账误判期望开机
        if (unit.testHoldOn && state.state !== 'OFF' && state.state !== 'START_PENDING') {
          unit.testHoldOn = false;
        }
        this.onState(relayId, this._withConnected(unit, state), unit.lastHwSnapshot);
      },
      onEvent: (event, state) => this.onEvent(relayId, event, state)
    });
    unit.controller = controller;
    this._applyThresholds(unit, cfg, globalLevels);
    return unit;
  }

  /**
   * 按最新配置重建继电器池：保留可复用实例，替换执行器配置变化的项，删除已移除项。
   * @param {Array} relays config.relays
   * @param {object} globalLevels {level1,level2,level3}
   */
  rebuild(relays, globalLevels) {
    const incoming = new Map((relays || []).map((r) => [r.relayId, r]));

    // 移除已不存在的继电器
    for (const [relayId, unit] of this.units) {
      if (!incoming.has(relayId)) {
        this._destroyUnit(unit);
        this.units.delete(relayId);
      }
    }

    for (const [relayId, cfg] of incoming) {
      const existing = this.units.get(relayId);
      if (existing) {
        const oldSig = transportSignature(existing.cfg);
        existing.cfg = cfg;
        this._applyThresholds(existing, cfg, globalLevels);
        if (!existing.transport) {
          // 上一会话已销毁执行器（停止采集/退出），这里补建新连接
          existing.transport = this._createTransport(relayId, cfg);
          existing.controller.transport = existing.transport;
        } else if (oldSig !== transportSignature(cfg)) {
          // 执行器连接参数变化：先安全停机旧连接，再销毁并换新执行器
          try { existing.controller.turnOffForReconfig(); } catch (e) { /* 忽略 */ }
          this._destroyTransport(existing);
          existing.transport = this._createTransport(relayId, cfg);
          existing.controller.transport = existing.transport;
        }
      } else {
        this.units.set(relayId, this._createUnit(cfg, globalLevels));
      }
    }
  }

  _destroyTransport(unit) {
    try {
      if (unit.transport && typeof unit.transport.destroy === 'function') unit.transport.destroy();
    } catch (e) { /* 忽略 */ }
  }

  _destroyUnit(unit) {
    try { unit.controller.shutdown(); } catch (e) { /* 忽略 */ }
    this._destroyTransport(unit);
  }

  // ---------- 采集帧汇入 / 离线聚合 ----------

  /**
   * 一帧数据汇入所属继电器。
   * @param {string} relayId
   * @param {string} deviceId
   * @param {object} frame 原始帧（controller 只做记录，不依赖字段）
   * @param {number} level 本路报警等级
   * @param {number} absVolt 本路电压绝对值（V）
   */
  onFrame(relayId, deviceId, frame, level, absVolt) {
    const unit = this.units.get(relayId);
    if (!unit) return;
    unit.bound.set(deviceId, { level: Number(level) || 0, absVolt: Number(absVolt) || 0, online: true });

    const online = [...unit.bound.values()].filter((x) => x.online);
    const pool = online.length ? online : [...unit.bound.values()];
    const maxLevel = pool.reduce((m, x) => Math.max(m, x.level), 0);
    const maxAbsVolt = pool.reduce((m, x) => Math.max(m, x.absVolt), 0);
    try { unit.controller.onFrame(frame, maxLevel, maxAbsVolt); } catch (e) { this.onNotice(relayId, '联动状态机异常：' + e.message, 'warn'); }
  }

  /**
   * 某传感器离线：若该继电器已无在线传感器，通知状态机数据源超时；否则保持在线。
   */
  onOffline(relayId, deviceId) {
    const unit = this.units.get(relayId);
    if (!unit) return;
    const entry = unit.bound.get(deviceId);
    if (entry) entry.online = false;
    const anyOnline = [...unit.bound.values()].some((x) => x.online);
    try { unit.controller.onSourceStatus(anyOnline); } catch (e) { this.onNotice(relayId, '数据源状态通知异常：' + e.message, 'warn'); }
  }

  // ---------- 会话生命周期 ----------

  /** 新一轮采集：复位全部状态机，重启对账轮询。 */
  startSession(relays, globalLevels, pollMs) {
    this.pollMs = Number(pollMs) > 0 ? Number(pollMs) : DEFAULT_POLL_MS;
    this.rebuild(relays, globalLevels);
    for (const unit of this.units.values()) {
      try { unit.controller.resetForNewSession(); } catch (e) { /* 忽略 */ }
    }
    this.started = true;
    this._startPolling();
  }

  /** 停止采集：状态机安全停机，销毁执行器，停轮询。 */
  stopSessionSafely() {
    this.started = false;
    this._stopPolling();
    for (const unit of this.units.values()) {
      try { unit.controller.onSourceStatus(false); unit.controller.shutdown(); } catch (e) { /* 忽略 */ }
      this._destroyTransport(unit);
      unit.transport = null;
      unit.controller.transport = null;
    }
  }

  /** 退出程序：安全位停机并关闭全部连接。 */
  shutdownAll() {
    this.started = false;
    this._stopPolling();
    for (const unit of this.units.values()) {
      try { unit.controller.shutdown(); } catch (e) { /* 忽略 */ }
      this._destroyTransport(unit);
    }
  }

  // ---------- 手动操作 ----------

  setMode(relayId, mode) {
    const unit = this.units.get(relayId);
    if (!unit) return null;
    unit.testHoldOn = false;
    const state = unit.controller.setMode(mode);
    this.onState(relayId, this._withConnected(unit, state), unit.lastHwSnapshot);
    return state;
  }

  test(relayId, action) {
    const unit = this.units.get(relayId);
    if (!unit) return { ok: false, error: '继电器不存在' };
    const result = unit.controller.test(action);
    // 点动开保持：state 仍是 OFF，用 testHoldOn 豁免对账补停
    if (result && result.ok !== false) unit.testHoldOn = (action === 'on');
    this.onState(relayId, this._withConnected(unit, unit.controller.getState()), unit.lastHwSnapshot);
    return result;
  }

  getState(relayId) {
    const unit = this.units.get(relayId);
    if (!unit) return null;
    return Object.assign({}, unit.controller.getState(), {
      jogHold: unit.testHoldOn,
      connected: this._isConnected(unit)
    });
  }

  getAllStates() {
    const out = {};
    for (const [relayId, unit] of this.units) {
      out[relayId] = Object.assign({}, unit.controller.getState(), {
        jogHold: unit.testHoldOn,
        boundDeviceIds: [...unit.bound.keys()],
        connected: this._isConnected(unit)
      });
    }
    return out;
  }

  _isConnected(unit) {
    if (!unit.transport) return true;            // 模拟执行器视为在线
    if (unit.transport.simulated) return true;
    return unit.transport.connected === true;
  }

  _withConnected(unit, state) {
    return Object.assign({}, state, { connected: this._isConnected(unit) });
  }

  // ---------- 硬件对账轮询 ----------

  _startPolling() {
    this._stopPolling();
    this.pollGen++;
    const gen = this.pollGen;
    const poll = () => {
      if (gen !== this.pollGen || !this.started) return;
      for (const unit of this.units.values()) this._pollUnit(unit);
      this.pollTimer = setTimeout(poll, this.pollMs);
    };
    this.pollTimer = setTimeout(poll, 0);
  }

  _stopPolling() {
    this.pollGen++;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
  }

  _pollUnit(unit) {
    const { transport } = unit;
    const expectedOn = reconcile.isExpectedOn(unit.controller.getState(), unit.testHoldOn);
    const pendingManual = reconcile.isManualPending(unit.controller.getState());

    if (!transport || typeof transport.readDoStatus !== 'function') {
      // 模拟执行器无硬件状态
      const hw = { ok: false, simulated: true, stale: false, expectedOn, pendingManual, mismatch: false, error: '模拟模式无硬件状态' };
      unit.lastHwSnapshot = hw;
      this.onState(unit.relayId, this._withConnected(unit, unit.controller.getState()), hw);
      return;
    }

    transport.readDoStatus((r) => {
      if (r && r.ok) unit.hwFailStreak = 0; else unit.hwFailStreak++;
      const hw = reconcile.buildHardwareSnapshot(r, {
        expectedOn,
        pendingManual,
        hwFailStreak: unit.hwFailStreak,
        lastStartReconcileAt: unit.lastStartAt,
        lastStopReconcileAt: unit.lastStopAt
      });
      unit.lastHwSnapshot = hw;
      this.onState(unit.relayId, this._withConnected(unit, unit.controller.getState()), hw);
      this.onIoState(unit.relayId, r, unit.transport && unit.transport.connected === true);

      if (!hw.stale) {
        this._reconcileStop(unit, hw);
        this._reconcileStart(unit, hw);
      }
      try { unit.controller.retryPendingManual(); } catch (e) { this.onNotice(unit.relayId, '手动指令补发异常：' + e.message, 'warn'); }
    });
  }

  _reconcileStop(unit, hw) {
    const st = typeof unit.transport.status === 'function' ? unit.transport.status() : null;
    if (!reconcile.shouldReconcileStop(hw, {
      expectedOn: reconcile.isExpectedOn(unit.controller.getState(), unit.testHoldOn),
      now: this.now(),
      lastReconcileStopAt: unit.lastStopAt,
      transportStatus: st
    })) return;
    unit.lastStopAt = this.now();
    unit.testHoldOn = false;
    let r = null;
    try { r = unit.transport.turnOff('硬件对账：软件待机但风机实际闭合，自动补发停机'); } catch (e) { r = { ok: false, error: e.message }; }
    const ok = !!(r && r.ok);
    this.onNotice(unit.relayId, ok
      ? '⚠ 检测到风机实际仍闭合（界面待机），已自动补发停机帧'
      : '⚠ 检测到风机实际仍闭合，但补发停机帧失败：' + ((r && r.error) || '连接未就绪'), ok ? 'log' : 'error');
  }

  _reconcileStart(unit, hw) {
    const verdict = reconcile.evaluateReconcileStart(hw, {
      expectedOn: reconcile.isExpectedOn(unit.controller.getState(), unit.testHoldOn),
      now: this.now(),
      lastAt: unit.lastStartAt,
      streak: unit.missStreak
    });
    unit.missStreak = verdict.streak;
    if (!verdict.shouldStart) return;
    unit.lastStartAt = verdict.lastAt;
    let r = null;
    try { r = unit.transport.turnOn('硬件对账：软件期望开机但风机实际断开，自动补发开机'); } catch (e) { r = { ok: false, error: e.message }; }
    const ok = !!(r && r.ok);
    this.onNotice(unit.relayId, ok
      ? '⚠ 检测到风机实际未启动（界面期望开机），已自动补发开机帧'
      : '⚠ 检测到风机实际未启动，但补发开机帧失败：' + ((r && r.error) || '连接未就绪'), ok ? 'log' : 'error');
  }
}

module.exports = { FanManager };
