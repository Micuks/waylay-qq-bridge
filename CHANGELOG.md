# 变更日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/) 规范，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.5.0] - 2026-12-02

### 新增

- **双运行模式（`WAYLAY_MODE=official | standalone`）**：新增 **官方客户端托管模式（`WAYLAY_MODE=official`）**，在同一 Docker 镜像内直接启动未修改的官方 Linux QQ 客户端（Xvfb 环境），由官方客户端完整接管引擎初始化、RDelivery、票据刷新与后台保活生命周期，Waylay 零侵入挂载 `wrapper.node` 实时单例并对外暴露一致的 `/qrcode`、`/api/status`、OneBot v11 与 Milky 接口，大幅降低纯无头模式在长周期运行中的会话失效概率；默认仍保留轻量 `standalone` 模式以兼容低内存部署。
- **内置本地真活看门狗（`LIVENESS_CHECK_INTERVAL_MS`）**：周期性零发包巡检 MSF 连接状态、内核子服务存活与服务端时间，连续失败达到阈值（`LIVENESS_FAIL_THRESHOLD`，默认 2 次）即标记 `liveness_probe_failed` 并同步下线 OneBot `get_status` / 心跳，恢复后自动还原在线态；`/api/status` 新增 `mode` 与 `liveness` 遥测字段。
- **MSF 断链看门狗（`MSF_DISCONNECT_GRACE_MS`）**：`onMSFStatusChange` 从纯日志升级为带 60s 恢复宽限期的真实状态机，超时未恢复即标记 `msf_disconnected` 并在 `standalone` 模式尝试轻量拉起 MSF。

### 修复

- **终止 `-10003 (w21)` 死循环风暴**：`standalone` 模式遇到 MSF `-10003 / -10004` 或踢线导致会话失效时，立即通过 `onLine(false)`、`getMSFService().offline()` 与 `startupSession.stop()` 干净收尾死会话，避免残留内核每隔 15 秒持续以失效票据重试；并在非风控场景下按冷却期自动尝试恢复或生成新二维码。
- **连续 `-10001` 鉴权错误升级**：单次瞬态 `-10001` 不误报离线，但 60 秒内连续触发 3 次 `-10001` 时自动升级为 `msf_auth_invalid`（收到正常消息或同步完成自动清零计数）。
- 对齐 `standalone` 模式中 `initWithDeskTopConfig` / `loginService.initConfig` 的 `platVer`（统一为 `os.release()`），并补充 `engine.readyToShow()` 与 `onUserOnlineResult` 异常日志。

## [0.4.7] - 2026-12-01

### 修复

- 安全踢线暂停状态现持久化锁存直至手动重新登录成功，同时取消已排队的 5 秒普通踢线重登定时器，修复「普通踢线后 5 秒内收到安全踢线」或「安全踢线后再收到普通踢线」绕过暂停的问题。
- 将会话账号身份（`_sessionIdentity`）与在线可用性解耦：NTQQ 在 `status=20` 宽限期后或同步卡死后自行恢复（收到 `status=10/30/40/50/60/70`、`onNtMsgSyncEnd` 或 `onRecvMsg`）时，自动恢复账号身份与就绪态，避免永久离线或转发消息出现 `self_id: 0`。
- OneBot `get_status` 与 `_sendHeartbeat` 改为复用 `bridge.isOnline()`，与 `/api/status` 的 `session_ready` 保持一致。
- `onNtMsgSyncStart` 同步看门狗在收到部分 `onRecvMsg` 时顺延超时窗口而非直接撤防，仅在 `onNtMsgSyncEnd` 或会话失效时关闭。
- `onSelfStatusChanged` 现将 `10 / 30 / 40 / 50 / 60 / 70` 均识别为已连接在线态，修复 `20 → 30`（离开）等状态切换误判离线的问题。
- `_onSessionReady` 绑定会话 epoch，忽略已被 MSF `-10003 / -10004` 或踢线失效的旧会话迟到回调。
- `Dockerfile` 与 `docker-compose.yml` 仅通过 `LANG` 设置默认语言环境，不再强制覆盖 `LC_ALL` / `LANGUAGE`，确保用户自定义的 `LANG` 生效。
- 支持通过 `config.qrcodePath` 隔离二维码文件路径，避免单元测试误删同机运行实例的 `/tmp/qrcode.png`。

## [0.4.6] - 2026-12-01

### 修复

- 安全/风控踢线暂停自动重登：`onKickedOffLine` 现完整记录踢线字段（`kickedType` /
  `securityKickedType` / `sameDevice`），检测到安全或外挂类风控踢线时自动暂停
  `AUTO_RELOGIN`（`offline_reason: "security_kick"`），避免反复顶号死循环。
- 补齐静默掉线（「假在线」）检测：监听 `onSelfStatusChanged (status=20)`（60s 恢复宽限期）、
  `onMSFSsoError (-10003 / -10004)` 与 `onNtMsgSyncStart` 120s 同步卡死，及时刷新离线状态；
  `/api/status` 新增 `session_ready` 和 `offline_reason` 字段。

### 变更

- 新增 `DEVICE_NAME`（及 `--device-name=`）覆盖上报给 QQ 的设备名称（`hostName` /
  `deviceInfo.devName`）。
- Docker 镜像与 `docker-compose.yml` 改为可配置主机名（`WAYLAY_HOSTNAME`，默认
  `linux-desktop`，不再硬编码 `waylay`）、固定容器 MAC（`WAYLAY_MAC_ADDRESS`）、持久化
  `/etc/machine-id`（软链至 `qq_data/.machine-id`），并默认启用 `TZ=Asia/Shanghai` 与
  `zh_CN.UTF-8` 语言环境。

## [0.4.5] - 2026-11-30

### 修复

- `send_group_msg` / `send_private_msg` / `send_group_forward_msg` 以及 Milky 发送消息现在通过
  `onAddSendMsg` 捕获真实 NTQQ `msgId` 并写入消息缓存，修复了所有发出消息撞成同一个
  `message_id` 导致 `get_msg` / `delete_msg` 撤回与引用回复失效的问题；同时在
  `onMsgInfoListUpdate` 时同步刷新缓存的 `_ntMsgSeq`。
- OneBot `get_version_info` 改为从 `src/version.js` 单一来源读取版本号，不再硬编码 `0.4.0`。

## [0.4.4] - 2026-11-30

### 变更

- 出厂 pin 的 QQ 版本升级至 `3.2.36-55123`（原 `3.2.31-51102` 下载地址已 404），同步更新
  `Dockerfile`、`install.sh` 与 `src/qq-profiles.js`（`verifiedUpTo: "3.2.36"`）。

## [0.4.3] - 2026-07-15

### 修复

- 被踢下线（`onKickedOffLine`）后无法恢复：现在会自动尝试重新登录（有 `AUTO_LOGIN_QQ`
  或历史登录记录则快速登录，否则生成新二维码），带 60s 冷却避免与其它端登录互顶。可用
  `AUTO_RELOGIN=false` 关闭。
- Web 控制台"刷新二维码"现在真正生成新码：新增 `GET /api/refresh-qr` 端点触发
  `getQRCodePicture()`，不再只是重读可能已被删除的静态文件。

## [0.4.2] - 2026-07-14

### 新增

- 版本自适应 profile 注册表（`src/qq-profiles.js`）：启动时识别 QQ 版本并加载匹配
  配置，未识别的更新版本走运行时能力探测 + fallback。

### 变更

- 出厂 pin 的 QQ 版本升级至 3.2.31_51102（原 3.2.27_260401）。
- `bridge.js` 的 session 创建 / 登录列表字段 / appid 正则改由 profile 驱动。

---

## [0.4.1] - 2026-04-15

### 新增

- 实现群文件管理 API（上传、移动、删除等）
- 支持通过 `multiForwardMsgWithComment` 原生发送合并转发消息
- 新增 `move_group_file` 动作

### 修复

- `get_stranger_info` 现从缓存和 profile 事件中读取昵称
- `upload_group_file` 错误细化，增加超时处理
- 通过本地 HTTP 代理转发已接收图片，避免 CDN rkey 过期导致图片失效

---

## [0.4.0] - 2026-04-11

### 新增

- 新增 Milky 协议适配器（HTTP API + WebSocket/SSE 事件推送）
- 新增 `__introspect` 动作，用于运行时自检
- 默认启用反向 WebSocket 连接
- 为容器设置 hostname，实现登录状态持久化

### 修复

- 修复 `send_like` 和 `get_stranger_info` 接口异常
- 修复 `send_msg` 因媒体下载使用同步 `execSync` 导致的超时问题，改为异步 `exec`

### 移除

- 从仓库中移除内部文档

---

## [0.3.0] - 2026-04-10

### 新增

- 发布 Docker Hub 镜像，提供一键安装脚本和简化版 `docker-compose`
- 新增 WSL 使用指南及 Windows NTQQ Hook 调研文档

### 修复

- 修复引用回复消息时时间戳显示为 1970-01-01 的问题

---

## [0.2.0] - 2026-04-09

### 新增

- 对好友列表和群成员进行缓存，查询延迟降至毫秒以下
- 支持发送视频、文件和语音消息
- 替换第三方基础镜像为 `debian:bookworm-slim`，并添加国内 apt/npm 镜像加速

### 修复

- 修复小程序消息（如哔哩哔哩等）被静默丢弃的问题

### 移除

- 从 `docker-compose` 中移除旧版 LLOneBot 服务

---

## [0.1.0] - 2026-04-08

### 新增

- 实现基于 NTQQ 的无头 LLOneBot 兼容桥接服务
- 实现 OneBot v11 协议支持（事件上报、动作调用、消息段）
- 补全缺失的 OneBot v11 事件、动作与消息段类型

### 修复

- 修复图片发送：通过独立会话配合正确的 BDH 上传流程实现
- 修复 @ 提及：正确解析 UID 与显示名称

### 变更

- 清理代码库中的历史遗留命名
