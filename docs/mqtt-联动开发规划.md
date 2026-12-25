# 多路静电传感器工具 —— MQTT 上报与继电器/风机联动开发规划

> 基线：tag `v1.0.0`（单纯具备采集功能，提交 `0c9d636`），开发分支 `mqtt-202612`。
> 参考实现：单点工具 `E:\mqy\git\esd-desktop-2.0`（MQTT 上报、继电器配置、风机启停阈值联动均已实现）。
> 状态：P1–P5 已完成并提交（本地分支 `mqtt-202612`，tag `v1.0.0` 为采集基线）；尚未推送 origin，安装包为发布时手动构建。

## 1. 现状对比

| 维度 | esd-multimon（本仓库，现状） | esd-desktop-2.0（参考） |
|---|---|---|
| 接入规模 | 多链路 × 多从站，TCP 透传，主进程内 `net` 并发 | 单传感器（串口/串口服务器） |
| 配置结构 | 单文件 `multi-config.json`：`globalLevels / beep / links[].slaves[]` | 5 套独立 JSON：连接 / 报警 / 风机阈值 / 继电器 / MQTT |
| 运行时依赖 | 零第三方依赖（仅 electron 开发依赖） | `mqtt@5.18.1`、`serialport` |
| 判级 | 全局阈值 + 每从站 `levels` 覆盖 | 全局报警阈值 |
| 风机联动 | 无 | 一套状态机 + TCP 继电器执行器 + 硬件对账 |
| MQTT | 无 | 连接/重连/有界队列、`SensorData/SensorStat`、配置快照与只读查询响应 |

**核心改造点**：参考仓库是「单点全局一套」，本仓库落成「**继电器（含风机阈值）独立成池、传感器绑定继电器；一对一即每路独立联动，共享风机共用一套阈值**」，MQTT 单 Broker 连接、单一主题、按点位身份分别上报。

## 2. 已确认的决策

1. **继电器网络位置**：继电器**可能与传感器不在同一台串口服务器**，其 `host/port/slaveId/DO` 完全独立填写，**不跟随采集链路 IP**。
2. **MQTT 主题**：沿用**单一 `publishTopic`**，报文内 `sensorNumber/name/ip/port/addr` 区分点位。
3. **风机阈值归属**：启停阈值挂在**继电器（风机）**上。一对一绑定时等价于每路独立阈值；多个传感器共用一台风机时，**统一使用该风机配置的一套 `startV/stopV`**。`manualSet=false` 跟随三级报警线，`manualSet=true` 用手动阈值。
4. **IO 状态上报**：参照单点项目，按约 **1Hz** 轮询 DO 并上报 `AnalogIoState`；轮询周期默认 1000ms，预留为可配置项。
5. **远程写命令**：`analogIoWrite` 本期**保持不开放**，仅响应 `sensorConfigGet / analogIoBindingsGet` 只读查询。
6. **继电器建模**：继电器（风机执行器）独立成池 `relays[]`，传感器通过 `relayId` 绑定；支持一对一，也支持**一个继电器/风机绑定多个传感器**。
7. **悬浮球**：本期展示风机运行汇总（运行/待机/故障路数）。

## 3. 配置模型设计

沿用现有单文件 `multi-config.json`，保持「保存配置 → 热重启链路」的现有行为；不拆多套 JSON，避免多套配置状态不一致。

```jsonc
{
  "globalLevels": { "level1": 500, "level2": 1000, "level3": 1500 },
  "beep": true,

  // 全局 MQTT：Broker 连接参数 + 点位身份默认值 + 上报开关（单一发布主题）
  "mqtt": {
    "enabled": false,
    "protocol": "mqtt", "host": "", "port": 1883,
    "clientId": "", "machineId": "machine-001",
    "username": "", "password": "",
    "publishTopic": "esd/sensor/data",
    "subscribeTopic": "esd/sensor/command",
    "qos": 0, "retain": false,
    "reconnectIntervalMs": 5000, "connectTimeoutMs": 5000, "keepaliveSec": 60,
    "publishIntervalMs": 0,            // 0=每帧发布；>0 按最新值节流
    "publishStatus": true,
    "reportAlarmLevels": true,
    "reportSensorConfig": true,
    "reportIoBindings": true,
    "reportIoState": true,
    "ioPollIntervalMs": 1000,         // DO 状态轮询/上报周期
    // 点位身份默认值（可被从站 identity 覆盖）
    "lineId": "", "unitId": "", "subUnitId": "", "svid": "", "dvid": "",
    "deviceType": "", "voltageScale": 1000, "voltageUnit": "V", "voltageDecimals": 3
  },

  // 继电器（风机执行器）池：一台继电器/风机一条，携带本风机的启停阈值；可被多个传感器绑定
  "relays": [
    {
      "relayId": "R1",
      "enabled": true,
      "host": "192.168.1.233", "port": 3022,   // 独立于采集链路，可能跨服务器
      "slaveId": 1, "doIndex": 1,
      "connectTimeout": 3000, "reconnectMs": 5000,
      "invertLogic": true,                       // 常闭触点接法
      // 本风机启停阈值；manualSet=false 跟随全局/本路三级报警线，stopV 按迟滞派生
      "fanThreshold": { "startV": 1500, "stopV": 1200, "manualSet": false }
    }
  ],

  "links": [
    {
      "linkId": "L1", "host": "192.168.1.174", "port": 4001,
      "interval": 1000, "timeout": 2000, "retries": 1, "mock": true, "enabled": true,
      "slaves": [
        {
          "slave": 1, "deviceId": "ESD-01", "label": "工位A-入口",
          "levels": null,
          "relayId": "R1",                      // 绑定继电器池；空=不联动

          // 本路 MQTT 身份覆盖（缺省回退全局 mqtt 默认值 + 链路元数据）
          "identity": {
            "sensorNumber": "ESD-01", "name": "工位A-入口",
            "lineId": "", "unitId": "", "subUnitId": "", "svid": "", "dvid": "",
            "addr": 1, "deviceType": "", "deviceIp": "", "devicePort": null
          }
        }
      ]
    }
  ]
}
```

归一化规则（移植参考 `normalizeMqttConfig / normalizeFanRelayConfig / normalizeFanThresholdConfig`，并适配上述结构）：
- 风机阈值 1 ≤ stopV < startV ≤ 3000，挂在继电器上；`manualSet=false` 时 `startV=三级报警线 t3`，`stopV=deriveFanStopV(t3)`（迟滞 300V，沿用参考 `esd-rules.js`）。
- 继电器字段非法回退默认；DO 路号 1–4；从站 1–255；`invertLogic` 对应常闭触点接法；`relayId` 悬空（指向不存在的继电器）时按未绑定处理并在界面提示。
- 配置损坏/缺字段回落默认值，不影响启动；MQTT 密码按现场要求明文存储（与参考一致，不擅自加密）。

### 共享继电器的聚合判据（已确认）

一个继电器绑定多个传感器时，状态机按**继电器（风机）粒度**运行，**共用该风机配置的同一套 `startV/stopV`**：
- **开机条件（OR）**：任一绑定传感器 `absVolt > startV` → 满足开机；
- **停机条件（AND）**：所有绑定传感器都 `absVolt < stopV` → 满足停机；
- 手动强开/强关、点动、故障闭锁、硬件对账均按继电器粒度；`AnalogIoState` / DO 绑定按继电器上报。

## 4. 主进程模块划分（新增/移植）

| 文件 | 来源 | 职责 |
|---|---|---|
| `src/mqtt-service.js` | 移植参考 | MQTT 连接、自动重连、有界离线队列（QoS0 超限丢弃、QoS1/2 有界排队）、状态快照、测试连接用独立临时客户端；异常只记状态不抛进采集主流程 |
| `src/mqtt-payload.js` | 移植参考 | `SensorData / SensorStat` 报文构造：时间格式、单位换算、枚举、三级阈值、链路 ip/port |
| `src/mqtt-io-payload.js` | 移植参考 | `sensorConfigRet / analogIoBindingsRet / AnalogIoState` 构造（DO 绑定、风机阈值、继电器参数） |
| `src/mqtt-command-router.js` | 移植参考 | 只读查询路由：`sensorConfigGet / analogIoBindingsGet`；`analogIoWrite` 明确返回失败，不开放远程写 |
| `src/fan-controller.js` | 移植参考 | 风机联动状态机：OFF / START_PENDING / ON / STOP_PENDING / MANUAL_ON / MANUAL_OFF / FAULT；自动/强开/强关/点动；指令失败软失败与 FAULT 自愈；**按继电器一个实例** |
| `src/fan-transport-tcp.js` | 移植参考 | 继电器 TCP 执行器：功能码 05 写 DO、01 读 DO 状态、断线重连、半死连接检测；CRC 复用 `modbus-link.js` 已有的 `modbusCrc16` |
| `src/fan-reconcile.js` | 移植参考 | 纯函数对账：期望态判定、mismatch、补停/补开冷却与连续拍数、硬件快照构造 |
| `src/fan-manager.js` | **新建** | 维护 `Map<relayId, { controller, transport, boundDeviceIds, hwSnapshot, pollTimer, pendingManual }>`：随采集启停创建/销毁、按 `ioPollIntervalMs` 轮询对账、传感器帧汇入所属继电器、数据源在线/离线通知、配置热重建、状态广播聚合 |
| `core/config-store.js`（可选） | 抽离 | 把 `normalizeConfig` 中的 MQTT/继电器/阈值归一化收敛为纯函数，便于单测；也可先留在 `main.js` |

## 5. 主进程接线（main.js 改造点）

1. **采集帧 `handleData`**（现有判级之后追加）：
   - 按 `relayId` 找到所属继电器，把帧汇入 `fanManager.onFrame(relayId, deviceId, frame, level, absVolt)` 参与聚合判据；
   - 按本路身份与上下文调度 MQTT 发布（节流 `publishIntervalMs`，保留最新帧）；
   - 携带 `alarmLevels`（三级阈值）、`needSave`（CSV 开关）、链路 ip/port/从站地址。
2. **离线 `handleOffline`**：通知所属继电器数据源状态（该继电器仍有其他在线传感器时不判数据源超时）；上报 `SensorStat` 断开（状态 4/1/2 按参考枚举）。
3. **启停生命周期**：
   - `startAll`：建采集链路后，为每个 `relay.enabled` 的继电器建 transport + controller；`resetForNewSession` 清上一会话残留闭锁/故障/待发指令；
   - `stopAll`：状态机复位；继电器连接延迟销毁；退出前安全位停机（`shutdown`）。
4. **MQTT 生命周期**：应用启动时若 `mqtt.enabled` 自动连接（失败由自动重连兜底，不影响采集）；保存 MQTT 配置后 `restart()`；退出 `stop()` 清队列。
5. **配置热重建**：采集中保存配置 → 先安全停机旧 transport，再按新配置重建继电器；阈值/绑定变更同步到对应 controller；MQTT 配置变更热重启客户端。
6. **故障隔离**：MQTT/继电器任何异常只写状态与日志，不中断串口采集、CSV 落盘和界面刷新。

## 6. IPC 与预加载

新增频道（参考 `shared/ipc-channels.js` 做法，常量化、主进程/preload/渲染三处共用）：

| 分组 | 频道（方向） | 用途 |
|---|---|---|
| MQTT | `mqtt-get`(invoke) / `mqtt-set`(on) / `mqtt-test`(invoke) / `mqtt-status`(on 广播) | 配置读写、测试连接、连接状态与发布计数 |
| 风机状态 | `fan-get-state`(invoke, 带 relayId) / `fan-state`(on 广播, 按 relayId) | 状态快照、模式、绑定点位、最近指令/故障 |
| 继电器 | `fan-relay-get` / `fan-relay-set` / `fan-relay-test`(invoke) | 继电器配置（含阈值）读写、点动探活 |
| 风机阈值 | `fan-threshold-get` / `fan-threshold-set` / `fan-threshold-reset` | 继电器启停阈值读写、恢复跟随三级线 |

`preload.js` 的 `esdApi` 暴露对应封装；广播载荷按 `relayId` 键控，渲染层按选中点位所属继电器取用。

## 7. 渲染层 UI 改造

1. **配置页（`view-config.html` / `config.js`）**
   - 新增「MQTT 上报」区块：Broker 连接参数、身份默认值、QoS/Retain/节流周期/IO 轮询周期、上报开关、测试连接按钮与状态回显。
   - 新增「继电器池」区块：增删继电器（编号、启用、IP、端口、从站号、DO 路号、常闭反转、超时/重连、本风机启停阈值）。
   - 每个从站行内新增「联动」折叠区：继电器绑定下拉（选 `relayId` 或不绑定）、本路 MQTT 身份覆盖项（可折叠到高级项）。
   - 校验复用现有 `validateConfigForm`：阈值递增、端口范围、IP 格式；继电器 IP 为独立必填项（不跟随链路）。
2. **监控详情面板（`view-monitor.html` / `gauge.js` 等）**
   - 新增风机状态卡：状态徽标（待机/运行/确认中/强制开/闭锁/故障）、当前模式、绑定点位、最近指令与原因；
   - 操作按钮：自动 / 强制开启 / 强制关闭 / 点动开 / 点动关（按继电器粒度）；
   - 表格可选增加「风机状态」列（小屏可隐藏）。
3. **悬浮球**：展示风机运行汇总（运行/待机/故障路数、当前联动报警点位）。
4. **构建**：`scripts/build.mjs` 的 `JS_ORDER` 加入新 feature 脚本；CSS 新增联动区块样式；沿用零依赖拼接方式。

## 8. 测试与验证

- 新增 `test/` 纯函数/假实现测试（参考已有测试口径）：
  - 配置归一化：MQTT/继电器/阈值默认值、边界与非法值回落、`relayId` 悬空处理；
  - payload 构造：`SensorData/SensorStat`、IO 绑定/状态、阈值 null 撤销；
  - 风机状态机：假时钟 + 假 transport，覆盖确认期、取消、超时保护、FAULT 自愈、手动闭锁；
  - 共享继电器聚合：OR 开机 / AND 停机、共用一套阈值、单传感器离线不影响其余在线传感器；
  - 对账纯函数：补停/补开冷却、连续拍数、stale 缓存；
  - MQTT 服务：假 clientFactory，覆盖连接/重连/队列/丢弃计数。
- `package.json` 增加 `"test": "node --test test/*.test.js"`；全部 JS `node --check` 通过。
- 手工联调：MQTTX 订阅主题核对字段/单位/QoS/断线重连/重复 ClientID；模拟模式下走通联动状态机；真机继电器先点动探活再自动联动。

## 9. 分期动工顺序

| 阶段 | 内容 | 交付验证 |
|---|---|---|
| P1 ✅ | 配置骨架：MQTT/继电器池/阈值字段归一化、`mqtt` 依赖安装、配置类型与校验 | 配置可保存回显，旧配置兼容；`node --check` 通过 |
| P2 ✅ | MQTT 服务 + payload + 发布接线：`SensorData/SensorStat`、状态广播、MQTT 配置区块 UI | 未启用 MQTT 时行为不变；启用后假 Broker 能收到点位报文 |
| P3 ✅ | 继电器传输 + 按继电器的状态机 + 本地模式/点动控制 + 对账闭环（含共享聚合） | 模拟/假执行器下状态机与对账正确；故障隔离不影响采集 |
| P4 ✅ | 继电器池/阈值配置 UI + IO 绑定/状态上报 + 只读命令路由 + 悬浮球风机汇总 | 大屏查询可拿到 DO 绑定、阈值、继电器参数与 DO 状态 |
| P5 ✅ | 测试补齐、文档（协议字段/已知边界）、打包回归 | `npm test` 通过；`npm run build` 与启动冒烟通过；安装包随发布构建 |

## 10. Git 状态

- 附注 tag：`v1.0.0`（备注：单纯具备采集功能），指向 `0c9d636`。
- 开发分支：`mqtt-202612`（从该 tag 提交切出）。
- tag 与分支目前仅在本地；确认后可推送 `origin`。

## 11. 已知边界（本期未落地项）

- **远程写 `analogIoWrite` 不开放**：本期仅响应 `analogIoBindingsGet / sensorConfigGet` 只读查询；收到写命令返回 `analogIoWriteRet` 失败，强电动作只在本机状态机/手动控制内完成。后续若开放远程写，需独立安全开关、幂等、超时、读回校验与人工授权链路。
- **点位身份录入（部分落地）**：MQTT 页提供全局默认「厂区 `lineId`」；每个从站行的「身份」折叠区可覆盖「编号 `sensorNumber`、厂区 `lineId`、型号 `deviceType`」，留空即回退全局默认。`deviceType` 全局默认不在界面录入，仅随点位身份或配置 JSON 维护；`unitId/subUnitId/svid/dvid/deviceIp/devicePort` 同样只走配置 JSON。
- **数值映射开关**：`rawAsOrigin / electrostaticAsElecO / fieldSource` 已与单点版同口径生效（默认 `origin=原始值、elecO/field=换算电压`），配置页暂未暴露；改动需编辑 JSON。
- **IO/绑定快照开关与轮询周期**：`reportIoBindings / reportSensorConfig / reportIoState` 已在配置归一化与上报链路生效、默认开启；`ioPollIntervalMs`（风机/DO 状态轮询上报周期，默认 1000ms、下限 200ms）已在 MQTT 页「风机/DO 轮询ms」录入，与发布间隔并列。三个上报开关仍只走配置 JSON，配置页未暴露。
- **共享风机聚合判据**：开机 OR（任一绑定传感器 absVolt > 启动线）、停机 AND（全部绑定传感器 absVolt < 停止线）；状态机按继电器粒度运行，手动强开/强关/点动/故障闭锁/对账均按单台风机生效。

## 12. 排障记录：风机状态未实时同步到网页大屏

**现象**：`AnalogIoState`（DO 状态帧）约每秒一条已到达 Broker，但大屏点位的风机工况不跟随真实 DO，仍按电压派生显示。

**根因**：多路版 `analogIoBindingsRet` 的 `bindings[]` 活动通道条目取的是全局 `config.mqtt`（`sensorNumber` 为空），而不是绑定传感器的身份；大屏后端按 `sensorNumber` 匹配点位，空编号绑定被过滤，`fanStatusFromDo` 匹配不到 → 回落电压派生状态。另：一风机带多传感器时，后端原先按 DO 通道建 Map，同通道多条绑定会互相覆盖。

**修复**：
- 多路版（`src/mqtt-io-payload.js`、`main.js`）：活动 DO 通道按绑定传感器逐条展开 `bindings`，`sensorNumber/sensorName` 随点位身份填充（缺编号回退 `deviceId`）；设备级身份跟随首个绑定传感器；未使用通道保留占位条目。
- 大屏后端（`backend/src/upstream/mqtt.ts`）：绑定关系由「按通道 Map」改为按 `ip:port` 的列表，`fanStatusFromDo` 与拓扑按 `sensorNumber` 跨条目匹配，同通道多传感器不再被覆盖；1:1 行为保持不变。

**验证**：多路版 `npm test` 27 项通过；后端 `npm run typecheck` 无错误，`test:mqtt / params / command` 共 59 项通过，含「一风机两传感器同通道均匹配到 DO1=run」场景。

## 13. 排障记录：大屏风机状态不跟随 DO（复核与部署差异）

**现象**：采集端风机运行时，网页大屏卡片仍显示「待机」。

**复核结论（本地链路正常）**：
- 本地后端（`tsx watch src`，连接 `mqtt://182.48.106.18:11883` 同一 Broker）快照中，已绑定点位 `ESD-01-M03A / ESD-02-W03Z` 的 `doChannel=1`、`ioDevice=192.168.0.233:3022` 均匹配；`ioStates` 新鲜（ageMs 约 30–300ms、未过期），DO 位按 `bindings[].channel` 取 `do[channel-1]`，DO1=true → `fanStatus=run`，后端测试 `SN1/SN5/共用风机×2` 均断言通过。
- 原始报文实测：15:54:40.0 起 `AnalogIoState.DO1=true`（`rawCoilMask=14`），空闲时 `DO1=false`（`rawCoilMask=15`），采集端上报的 DO 真值与硬件回读一致；截图时刻（15:54:35）早于 DO 翻转（15:54:40.0），存在约 5s 的观察窗口差。

**发现的部署差异**：生产大屏后端（`http://182.48.106.18:10003`）快照里同一继电器绑定只剩 `ESD-02-W03Z`，`ESD-01-M03A` 被覆盖——与第 12 节修复前「同 DO 通道多条绑定互相覆盖」的旧行为一致，说明生产后端仍是旧构建，尚未部署第 14 节的后端列表绑定修复。本地 `backend/dist/upstream/mqtt.js`（14:33）也早于 `src`（15:39），生产若走 `node dist/` 必须重新 `build`。

**待办**：后端两处改动（`mqtt.ts` + `mqtt-upstream.mts`）与多路版提交尚未 `git push`；生产部署前需重建后端产物并重启服务，再核对 `ESD-01-M03A` 绑定出现在大屏拓扑中。


