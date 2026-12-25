'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 追加一条风机指令日志到 fan.log。
 * @param {string} logDir 日志目录
 * @param {string} line 已构造好的日志行（含结尾 \n）
 * @param {string} [logPath] 覆盖默认 <logDir>/fan.log
 * @returns {string|null} 写盘失败原因，成功为 null
 */
function appendFanLogLine(logDir, line, logPath) {
  const target = logPath || path.join(logDir, 'fan.log');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(target, line, 'utf8');
    return null;
  } catch (e) {
    return e.message;
  }
}

module.exports = { appendFanLogLine };
