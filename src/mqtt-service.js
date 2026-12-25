'use strict';

/**
 * MQTT 连接与发布服务（多路版）。
 *
 * 设计约束：
 * - MQTT 异常只记录状态，不抛进采集主流程；
 * - 断网期间 QoS1/2 消息有界排队，QoS0 超限直接计入 dropped；
 * - 测试连接使用独立临时客户端，不影响正在运行的上报客户端；
 * - 订阅消息交给注入的 messageHandler 处理（命令路由在后续阶段接入）。
 */

const DEFAULT_QUEUE_LIMIT = 1000;

function safeLog(logger, level, message, meta) {
  try {
    if (logger && typeof logger[level] === 'function') logger[level]('MQTT', message, meta);
  } catch (_) { /* 日志失败不能影响采集 */ }
}

function resolveClientId(cfg, hostname) {
  const explicit = String(cfg.clientId || '').trim();
  if (explicit) return explicit;
  const machine = String(cfg.machineId || 'machine').replace(/[^a-zA-Z0-9_-]/g, '_');
  const host = String(hostname || 'host').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `esd-multimon-${host}-${machine}`.slice(0, 65535);
}

function createMqttService(options = {}) {
  const cfg = options.config || {};
  const logger = options.logger || null;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const queueLimit = Number.isFinite(options.queueLimit) ? options.queueLimit : DEFAULT_QUEUE_LIMIT;

  let client = null;
  let state = cfg.enabled ? 'idle' : 'disabled';
  let lastError = '';
  let published = 0;
  let dropped = 0;
  let queue = [];
  let connectingPromise = null;
  let stopping = false;
  let statusHandler = typeof options.onStatus === 'function' ? options.onStatus : null;
  let messageHandler = typeof options.onMessage === 'function' ? options.onMessage : null;

  function setStatus(next, extra = {}) {
    state = next;
    if (extra.error !== undefined) lastError = extra.error ? String(extra.error) : '';
    const snapshot = getSnapshot();
    try { if (statusHandler) statusHandler(snapshot); } catch (_) { /* 状态回调失败不影响连接 */ }
    return snapshot;
  }

  function getSnapshot() {
    return {
      enabled: !!cfg.enabled,
      state,
      connected: state === 'connected',
      host: cfg.host || '',
      port: cfg.port || 0,
      protocol: cfg.protocol === 'mqtts' ? 'mqtts' : 'mqtt',
      clientId: resolveClientId(cfg, options.hostname),
      machineId: cfg.machineId || '',
      publishTopic: cfg.publishTopic || '',
      subscribeTopic: cfg.subscribeTopic || '',
      qos: cfg.qos || 0,
      lastError,
      published,
      dropped,
      queued: queue.length,
      updatedAt: now().toISOString()
    };
  }

  function setStatusHandler(handler) { statusHandler = typeof handler === 'function' ? handler : null; }
  function setMessageHandler(handler) { messageHandler = typeof handler === 'function' ? handler : null; }

  function flushQueue() {
    if (!client || state !== 'connected' || queue.length === 0) return;
    const pending = queue;
    queue = [];
    for (const item of pending) publishNow(item.topic, item.payload, item.options);
  }

  function publishNow(topic, payload, publishOptions = {}) {
    if (!client || typeof client.publish !== 'function') { dropped += 1; return false; }
    const qos = [0, 1, 2].includes(Number(publishOptions.qos)) ? Number(publishOptions.qos) : (cfg.qos || 0);
    const retain = typeof publishOptions.retain === 'boolean' ? publishOptions.retain : !!cfg.retain;
    client.publish(topic, payload, { qos, retain }, (err) => {
      if (err) {
        dropped += 1;
        lastError = err.message || String(err);
        safeLog(logger, 'error', '发布失败', { topic, error: lastError });
        setStatus(state, { error: lastError });
      } else {
        published += 1;
        lastError = '';
      }
    });
    return true;
  }

  function enqueueOrDrop(topic, payload, publishOptions) {
    const qos = [0, 1, 2].includes(Number(publishOptions.qos)) ? Number(publishOptions.qos) : (cfg.qos || 0);
    if (qos === 0) { dropped += 1; safeLog(logger, 'warn', 'MQTT 未连接，丢弃 QoS0 消息', { topic }); return false; }
    if (queue.length >= queueLimit) {
      const removed = queue.shift();
      dropped += 1;
      safeLog(logger, 'warn', 'MQTT 离线队列已满，丢弃最旧消息', { topic: removed && removed.topic, limit: queueLimit });
    }
    queue.push({ topic, payload, options: publishOptions, queuedAt: now().toISOString() });
    return true;
  }

  function publish(topic, message, publishOptions = {}) {
    if (!cfg.enabled || !topic) return false;
    let payload;
    try {
      payload = Buffer.isBuffer(message) ? message : JSON.stringify(message);
    } catch (err) {
      dropped += 1;
      lastError = err.message || String(err);
      safeLog(logger, 'error', 'MQTT 消息序列化失败', { error: lastError });
      return false;
    }
    if (state === 'connected') return publishNow(topic, payload, publishOptions);
    return enqueueOrDrop(topic, payload, publishOptions);
  }

  function attachClientEvents(mqttClient, resolveConnect, rejectConnect) {
    let settled = false;
    const finishConnect = (err) => {
      if (settled) return;
      settled = true;
      if (err) rejectConnect(err); else resolveConnect();
    };

    mqttClient.once('connect', () => {
      finishConnect();
      setStatus('connected', { error: '' });
      safeLog(logger, 'info', 'MQTT 已连接', { host: cfg.host, port: cfg.port, clientId: getSnapshot().clientId });
      flushQueue();
      if (cfg.subscribeTopic) {
        try { mqttClient.subscribe(cfg.subscribeTopic, { qos: cfg.qos || 0 }, () => {}); }
        catch (_) { /* 订阅失败不阻断采集，等待重连 */ }
      }
    });
    mqttClient.on('reconnect', () => { if (!stopping) setStatus('reconnecting', { error: lastError }); });
    mqttClient.on('error', (err) => {
      const message = err && err.message ? err.message : String(err);
      lastError = message;
      safeLog(logger, 'error', 'MQTT 客户端错误', { error: message });
      if (!settled) { setStatus('error', { error: message }); finishConnect(err); }
      else if (state !== 'connected') setStatus('error', { error: message });
    });
    mqttClient.on('close', () => {
      if (stopping) return;
      setStatus('reconnecting', { error: lastError || '连接已关闭，等待重连' });
    });
    mqttClient.on('message', (topic, payload) => {
      if (typeof messageHandler !== 'function') return;
      try { messageHandler(topic, payload, mqttClient); }
      catch (err) { safeLog(logger, 'error', 'MQTT 消息处理异常', { error: err.message }); }
    });
  }

  function connect() {
    if (!cfg.enabled) return Promise.resolve(getSnapshot());
    if (state === 'connected') return Promise.resolve(getSnapshot());
    if (connectingPromise) return connectingPromise;

    stopping = false;
    setStatus('connecting', { error: '' });
    connectingPromise = new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => { if (timer) clearTimeout(timer); connectingPromise = null; };
      try {
        const factory = options.clientFactory || require('mqtt').connect;
        const protocol = cfg.protocol === 'mqtts' ? 'mqtts' : 'mqtt';
        const url = `${protocol}://${cfg.host}:${cfg.port}`;
        const mqttOptions = {
          clientId: resolveClientId(cfg, options.hostname),
          username: cfg.username || undefined,
          password: cfg.password || undefined,
          keepalive: Number(cfg.keepaliveSec) || 60,
          connectTimeout: Number(cfg.connectTimeoutMs) || 5000,
          reconnectPeriod: Number(cfg.reconnectIntervalMs) || 5000,
          clean: cfg.cleanSession !== false,
          rejectUnauthorized: true
        };
        client = factory(url, mqttOptions);
        attachClientEvents(client, () => { cleanup(); resolve(getSnapshot()); }, (err) => {
          cleanup();
          if (client) { try { client.end(true); } catch (_) { /* ignore */ } client = null; }
          setStatus('error', { error: err.message || String(err) });
          reject(err);
        });
        timer = setTimeout(() => {
          const err = new Error(`MQTT 连接超时（${cfg.connectTimeoutMs || 5000}ms）`);
          if (client) { try { client.end(true); } catch (_) { /* ignore */ } client = null; }
          setStatus('error', { error: err.message });
          reject(err);
        }, (Number(cfg.connectTimeoutMs) || 5000) + 500);
      } catch (err) {
        cleanup();
        client = null;
        setStatus('error', { error: err.message || String(err) });
        reject(err);
      }
    }).catch((err) => { safeLog(logger, 'error', 'MQTT 连接失败', { error: err.message }); throw err; });
    return connectingPromise;
  }

  function endClient() {
    return new Promise((resolve) => {
      if (!client) { client = null; resolve(); return; }
      const current = client;
      client = null;
      try {
        if (typeof current.end === 'function') {
          current.end(true, () => resolve());
          setTimeout(resolve, 1000).unref && setTimeout(resolve, 1000).unref();
        } else resolve();
      } catch (_) { resolve(); }
    });
  }

  async function stop() {
    stopping = true;
    await endClient();
    queue = [];
    connectingPromise = null;
    setStatus(cfg.enabled ? 'idle' : 'disabled', { error: '' });
  }

  async function restart() { await stop(); if (cfg.enabled) await connect(); }

  async function start() {
    if (!cfg.enabled) { setStatus('disabled'); return getSnapshot(); }
    try { await connect(); } catch (_) { /* mqtt.js 继续自动重连，start 不向采集主流程抛出 */ }
    return getSnapshot();
  }

  async function publishSensorData(data, publishOptions = {}) {
    const { buildSensorData } = require('./mqtt-payload.js');
    const payload = buildSensorData(data, cfg, publishOptions);
    const topic = publishOptions.topic || cfg.publishTopic;
    return publish(topic, payload, { qos: publishOptions.qos ?? cfg.qos, retain: publishOptions.retain ?? cfg.retain });
  }

  async function publishSensorStat(stateCode, publishOptions = {}) {
    if (!cfg.enabled || cfg.publishStatus === false) return false;
    const { buildSensorStat } = require('./mqtt-payload.js');
    const payload = buildSensorStat(stateCode, cfg, publishOptions);
    return publish(cfg.publishTopic, payload, { qos: publishOptions.qos ?? cfg.qos, retain: publishOptions.retain ?? cfg.retain });
  }

  return {
    start, stop, restart, connect, publish,
    publishSensorData, publishSensorStat,
    subscribe: (topic, handler) => {
      if (!client || state !== 'connected') return false;
      client.subscribe(topic, { qos: cfg.qos || 0 }, () => {});
      if (handler) setMessageHandler(handler);
      return true;
    },
    getSnapshot,
    setStatusHandler,
    setMessageHandler,
    resolveClientId
  };
}

async function testMqttConnection(config, options = {}) {
  const service = createMqttService({
    config: { ...config, enabled: true },
    logger: options.logger || null,
    hostname: options.hostname,
    clientFactory: options.clientFactory
  });
  try {
    await service.connect();
    return { ok: true, msg: `MQTT 连接成功 ${config.host}:${config.port}` };
  } catch (err) {
    return { ok: false, msg: err && err.message ? err.message : String(err) };
  } finally {
    await service.stop();
  }
}

module.exports = { createMqttService, testMqttConnection, resolveClientId, DEFAULT_QUEUE_LIMIT };
