'use strict';

/**
 * MQTT 只读命令路由（多路版）。
 *
 * 当前只处理大屏主动查询：
 * - analogIoBindingsGet -> analogIoBindingsRet（汇总全部继电器）
 * - sensorConfigGet     -> sensorConfigRet（按点位逐条，消息可为数组）
 *
 * analogIoWrite 是强电写操作，本期不执行远程写，明确返回失败；
 * 后续若实现，应增加独立安全开关、幂等、超时、读回校验和人工授权链路。
 */

const {
  buildAnalogIoBindingsRet,
  buildSensorConfigRet,
  buildCommandError
} = require('./mqtt-io-payload.js');

function parseMessage(payload) {
  if (!payload) return null;
  if (typeof payload === 'object') return payload;
  if (typeof payload !== 'string') return null;
  try {
    return JSON.parse(payload);
  } catch (_) {
    return null;
  }
}

function createMqttCommandRouter(deps = {}) {
  const getMachineId = () => (typeof deps.getMachineId === 'function' ? deps.getMachineId() : (deps.machineId || ''));
  const getConfig = () => (typeof deps.getConfig === 'function' ? deps.getConfig() : (deps.config || {}));
  const getRelayContexts = () => (typeof deps.getRelayContexts === 'function' ? deps.getRelayContexts() : (deps.relayContexts || []));
  const getSensorContexts = () => (typeof deps.getSensorContexts === 'function' ? deps.getSensorContexts() : (deps.sensorContexts || []));
  const now = () => (typeof deps.now === 'function' ? deps.now() : new Date());

  /**
   * @returns {Array<object>} 需发布的响应报文数组（空数组表示不响应）
   */
  return function routeMqttCommand(topic, payload) {
    const msg = parseMessage(payload);
    if (!msg || typeof msg !== 'object') return [];

    const machineId = getMachineId();
    const requestId = msg.requestId;
    if (msg.machineId && machineId && String(msg.machineId) !== String(machineId)) return [];
    if (requestId === undefined || requestId === null || requestId === '') return [];

    const cfg = getConfig();
    const common = { machineId, requestId, now: now() };

    switch (msg.msgType) {
      case 'analogIoBindingsGet': {
        if (cfg.reportIoBindings === false) {
          return [buildCommandError('analogIoBindingsRet', { ...common, error: 'analogIoBindings reporting is disabled' })];
        }
        return [buildAnalogIoBindingsRet({ ...common, relayContexts: getRelayContexts() })];
      }

      case 'sensorConfigGet': {
        if (cfg.reportSensorConfig === false) {
          return [buildCommandError('sensorConfigRet', { ...common, error: 'sensorConfig reporting is disabled' })];
        }
        return getSensorContexts().map((sc) => buildSensorConfigRet({ ...common, ...sc }));
      }

      case 'analogIoWrite': {
        return [buildCommandError('analogIoWriteRet', {
          ...common,
          error: 'Remote DO write is not enabled in this desktop version; use local fan control.'
        })];
      }

      default:
        return [];
    }
  };
}

module.exports = { parseMessage, createMqttCommandRouter };
