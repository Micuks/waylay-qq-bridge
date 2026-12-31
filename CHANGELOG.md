# 变更日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/) 规范，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 新增

- 新增 OneBot v12（OneBot 12 标准候选）适配器 `src/onebot12/`：复用 v11 内核与事件翻译器，在协议层完成 v12 ↔ v11 的消息段、事件、动作转换。支持正向 WS（同端口附带 `/file/` 媒体代理与 HTTP 动作接口）、反向 WS、`access_token` 鉴权，以及 `meta.connect` / `meta.heartbeat` / `meta.status_update` 元事件。
- 新增 OneBot v12 HTTP 通信方式：`POST /` 与 `POST /<action>`、`access_token` 鉴权、`get_latest_events` 事件轮询与事件缓冲（`ONEBOT12_EVENT_BUFFER_SIZE`），并支持独立 HTTP 端口（`ONEBOT12_HTTP_PORT` / `ONEBOT12_HTTP_HOST`）。
- 标准动作 `send_message` / `delete_message` / `get_self_info` / `get_user_info` / `get_friend_list` / `get_group_*` / `set_group_name` / `leave_group` / `get_version` / `get_status`。新增环境变量 `ONEBOT12_WS_PORT` / `ONEBOT12_WS_HOST` / `ONEBOT12_WS_REVERSE_URLS` / `ONEBOT12_TOKEN` / `ONEBOT12_HTTP_PORT` / `ONEBOT12_HTTP_HOST` / `ONEBOT12_HEARTBEAT_INTERVAL_MS` / `ONEBOT12_EVENT_BUFFER_SIZE`，`/api/status` 同步暴露 v12 适配器连接数。
- 新增 `qq.` 前缀扩展动作：群名片、管理员、单人/全员禁言、踢人、戳一戳、点赞；带前缀与不带前缀两种写法均可。
- 新增 QQ 频道（Guild / Channel）支持：`message.channel` 事件（内核 `chatType=3`）、`channel_message_delete` 撤回通知、`send_message` 的 `detail_type: "channel"` 发送与频道消息撤回，以及 `get_guild_list` / `get_guild_info` / `get_guild_member_*` / `get_channel_list` / `get_channel_info` / `get_channel_member_*` / `set_guild_name` / `set_channel_name` / `leave_guild` / `leave_channel` 动作。查询类动作做 `GuildService` 能力探测，缺失时返回 `34001` 并说明缺失方法（protocol 模式无 GuildService）。

### 变更

- 抽出 OneBot v11 / v12 适配器共用的反向 WS 连接管理与 `/file/` 媒体代理（`src/onebot-common/`）：重连、换账号、去重、停止等语义只保留一份实现，两个版本只保留各自的握手头、鉴权、消息格式与查询串处理，行为与日志保持不变。
- CI 覆盖 Node 18 / 20 / 22 三个版本，安装依赖（`npm ci --omit=dev`）后再跑测试，并增加 `node --check` 语法检查、并发取消与超时限制；`release.yml` 同样补上依赖安装、超时与 release 并发保护。
- CI 新增 Docker 构建校验任务：在 PR 上分别构建 `Dockerfile` 与 `Dockerfile.protocol`（amd64、不推送、复用 GHA 缓存），把镜像构建问题提前到合并前发现。
- 优化纯协议层 TCP 接收热点路径：`MsfTransport` 使用带队首下标的接收分片队列按帧切片，避免每个 TCP chunk 反复拼接整个缓冲，也避免逐片 `shift()` 与延迟释放旧 chunk。
- 优化纯协议层 protobuf 编解码：`PbWriter` 使用小型 scratch 缓冲聚合标量写入，大块 payload 直接保留引用，减少小消息分配的同时避免大文件二次复制，并保留嵌套写入快照语义；`encodeVarint` 与 `PbWriter` 统一 uint64 越界校验并保留负数补码行为。

### 修复

- 多适配器并存时的相互影响：媒体代理基址不再被后启动的适配器改写；同一条消息只触发一次媒体下载；同一 peer 的发送串行化，避免并发发送互相取走 `onAddSendMsg` 导致 msgId 错配。
- 修复协议重连后沿用旧连接 push 去重状态、可能误丢新连接首个 push 的问题；SSO 压缩响应增加 32 MiB 解压上限，避免压缩炸弹或异常 payload 耗尽内存。
- 群写操作（改群名、退群、禁言、踢人、名片、管理员）改为 `await` 内核调用：平台拒绝时返回失败而不是先回 `ok`，也不会留下未处理的 Promise rejection 把进程带崩。
- v12 发送侧不再静默丢段：`node` / `mface` / `markdown` / `shake` 返回 `10005`；文件段优先回发可解析路径而不是 `fileUuid`；撤回不存在的消息返回 `35000`；`leave_group(is_dismiss=true)` 返回 `10004`（内核无解散群能力）。
- 正向 WS 鉴权失败改为握手阶段返回 HTTP 401；反向 WS 补上 `Sec-WebSocket-Protocol: 12.waylay`；`--onebot12-token=` 不再截断 token 中的 `=`。

### 文档

- 新增 `docs/onebot12.md`（动作 / 事件 / 消息段完整映射表），README 与 `.env.example`、`docker-compose.yml` 补充 v12 配置说明。

## [0.6.2] - 2026-12-23

### 新增

- 支持配置 `MUSIC_SIGN_URL` / `MUSIC_SIGN_TOKEN`（及 `--music-sign-url=` / `--music-sign-token=`）对接外部音乐卡片签名服务，补齐 OneBot v11 `music` 消息段的 `qq` / `163`（兼容 `netease`）/ `kugou` / `migu` / `kuwo` / `custom` 签名发送，解决未签名音乐 Ark 卡片被 QQ 拒收显示「发送者版本过低，无法展示内容」的问题（#12）；同步加固 `json` 消息段与协议模式 `arkElement` 编码。
- 纯协议模式（`WAYLAY_MODE=protocol`）新增零依赖持久化 `msgId ↔ seq` 映射存储（`msg-store.json`，支持 `PROTOCOL_MSG_STORE_MAX` / `PROTOCOL_MSG_STORE_RETAIN_DAYS`），以及消息表情表态（`set_msg_emoji_like`）、群精华消息（`set_essence_msg` / `delete_essence_msg`）和群文件系统信息/下载链接（`get_group_file_system_info` / `get_group_file_url`）的 Oidb 协议支持。

### 修复

- 修复 OneBot v11 反向 WebSocket 握手缺少标准请求头（`X-Self-ID`、`X-Client-Role: Universal`）以及在 QQ 登录拿到 UIN 前提前发起连接导致对接 AstrBot 等框架持续断连的问题；补齐登录成功后延迟建连、重复连接防护与切换账号后重连逻辑（#13，感谢 @Dr-Master）。
- 为 OneBot 与 Milky 的消息 ID 映射表增加 LRU 淘汰上限（默认 10000 条）并修复纯协议模式 `_mediaNodes` 缓存清理边界，避免长期挂机时内存缓慢增长。

### 文档

- 更新中英文 README，推荐优先使用 `WAYLAY_MODE=protocol` 纯协议模式并补充 `MUSIC_SIGN_URL` 等新增环境变量说明。

## [0.6.1] - 2026-12-08

### 修复

- 修复群聊与私聊戳一戳（OneBot v11 `group_poke` / `friend_poke` / `send_poke` 与 Milky `send_group_nudge` / `send_friend_nudge`，含私聊戳自己 `is_self`）：改用 `KernelMsgService.sendNudge`，并在纯协议模式 `ProtocolSession` 中同步补齐 `sendNudge` 与 `profileService.getUidByUin` / `getUinByUid` / `getUserSimpleInfo` 返回结构对齐（#11，感谢 @Tsuikyuu）。
- 修复纯协议模式（`WAYLAY_MODE=protocol`）默认在上线 18 小时后主动触发 `EasyLogin` 续票、遇到 `unusual_device` 挑战时破坏原健康在线会话并停止心跳导致卡死离线的问题：默认关闭定时主动续票，健康会话依靠心跳保活，`AUTO_RENEW_SESSION=true` 仅在启动、断线重连或心跳被拒票时按需走 A1 续约。
- 加固纯协议模式续票与扫码状态机：`renewSession` 强制使用全新 TCP 连接；显式开启定时主动续票遇到 `unusual_device` 或异常时自动回退恢复原在线会话与心跳；修复转入扫码轮询及过期/取消时的 `_authenticating` 状态清理，以及恢复续约失败后的重连兜底。

## [0.6.0] - 2026-12-07

### 新增

- 新增纯 JS NTQQ 协议模式（`WAYLAY_MODE=protocol` / `--mode=protocol`），零新增 npm 依赖，无需 Electron、Xvfb 或本地 `wrapper.node`，仅需通过 `SIGN_API_URL` 对接签名服务（兼容 `ntqq-sign-server` 与 Lagrange V2 `/api/sign/sec-sign` 与 `/api/sign/appinfo`）。
  - **认证与保活**：内置 16 轮 QQ TEA、Node 原生 `secp192k1` / `prime256v1` ECDH、AES-256-GCM 与零依赖 Protobuf 编解码；支持扫码登录、凭据持久化（`session-store.json`，`0600` 权限）、重启免扫码快登、定期 A1 `KeyExchange` + `EasyLogin` 续票、心跳与 `KickNT` 处理。
  - **消息与 Oidb**：支持群/私聊消息收发（文本、@、回复、表情、Ark）、撤回、群列表、好友列表、群成员及 `owner/admin/member` 权限、用户资料、禁言/全员禁言/踢人/设管理/改名片/改群名/退群/群头衔、戳一戳、资料卡点赞、加群与好友请求审批、删好友及 `PSKey` 获取，无缝复用现有 OneBot v11、Milky 与 Web 控制台。
  - **NTV2 富媒体与合并转发**：内置 `HttpConn.0x6ff_501` 节点发现与 1 MiB 分块 Highway BDH HTTP 上传器，支持群/私聊图片（自动识别 PNG/JPEG/GIF/WebP/BMP 宽高并支持秒传）和语音上传、NTV2 收图自动刷 rkey 下载到本地代理缓存、以及 `SsoSendLongMsg` / `SsoRecvLongMsg` 合并转发。
  - **系统通知**：解析并转发群/私聊撤回、群成员增减、群禁言、管理员变更通知到 OneBot v11 与 Milky。
  - **轻量纯协议镜像**：新增 `Dockerfile.protocol`（纯 `node:24-trixie-slim`，不含 Linux QQ / Xvfb）；`startup.sh` 在 `WAYLAY_MODE=protocol` 下跳过 Xvfb 与 Electron 直接启动 Node.js。
- 新增可选的同群外发消息节流与随机抖动（`SEND_GROUP_MIN_INTERVAL_MS` / `SEND_GROUP_JITTER_MS`，默认 `0` 关闭），支持 OneBot v11 与 Milky 同群串行节流且不同群互不阻塞。

## [0.5.1] - 2026-12-04

### 修复

- 修复 OneBot v11 `get_group_member_info` / `get_group_member_list` 的 `role` 始终返回 `"member"` 的问题（#9）：在成员缓存和查询中完整保留 `role`（`owner` / `admin` / `member`）以及入群时间、最后发言时间、群等级、专属头衔、禁言时间等字段。
- 支持 `get_group_member_info` / `get_group_member_list` 的 `no_cache` 参数；当缓存中只有发言时记录的残缺条目（缺少 `role`）或整组未加载时自动补拉成员列表，并直接复用 `getNextMemberList` 返回的成员数据。
- 收到管理员变更灰条时同步更新成员缓存中的 `role`；群消息事件的 `sender.role` 在原字段缺失时回落到缓存中的成员身份。
- Milky 协议的 `get_group_member_info` / `get_group_member_list` 同步返回 `role` 字段并支持 `no_cache`。

### 文档

- 在中英文 README 中补充运行模式风险提示：无论 `standalone` 还是 `desktop` 模式均无法保证免疫客户端完整性检查或服务端风控。

## [0.5.0] - 2026-12-02

### 新增

- 新增 `WAYLAY_MODE=desktop`。同一镜像可在 Xvfb 中运行完整 Linux QQ 桌面客户端，由 QQ 管理引擎、会话及票据刷新。Waylay 等待当前账号和内核服务就绪后接入。默认的 `standalone` 模式和两种模式的 OneBot v11、Milky、扫码及状态接口保持兼容。
- 增加本地会话检测。默认每 30 秒读取可用的内核和 MSF 服务，连续失败 2 次标记 `liveness_probe_failed`。用 `LIVENESS_CHECK_INTERVAL_MS` 调整间隔或设为 `0` 关闭定时检测，用 `LIVENESS_FAIL_THRESHOLD` 调整阈值。
- MSF 断开事件支持恢复宽限期，`MSF_DISCONNECT_GRACE_MS` 默认 60000 毫秒。持续断开时标记 `msf_disconnected`。各项离线原因均得到对应的恢复信号后，会话恢复就绪。
- `/api/status` 增加运行模式、MSF 状态、最近检测结果及成功时间、连续失败次数与错误详情。中英文控制台分别显示账号登录状态和会话可用性，也会显示离线原因。二维码页面只展示本轮登录的有效图片，并保留手动刷新入口。

### 修复

- `standalone` 模式在 MSF 返回 `-10003 / -10004` 或收到踢线通知时清理失效会话和待执行的操作。普通踢线和鉴权失效按冷却期尝试重新登录，安全踢线暂停自动重登，等待手动登录确认。
- 60 秒内连续 3 次 `-10001` 会标记 `msf_auth_invalid`。成功接收消息或完成同步会重置该计数。
- 忽略失效会话迟到的回调和过期二维码。切换账号后，新会话接收自己的事件和适配器数据。
- `desktop` 模式下 QQ 桌面客户端在普通踢线后自行登录或更换登录服务时，Waylay 会恢复监听并重新接入。关闭自动重登也可接收 QQ 自身的登录通知。
- 修复裸机安装服务启动 Xvfb 和查找 Waylay 安装目录的问题。独立模式登录后若在两分钟内未完成内核会话初始化，会释放失效会话并恢复手动扫码入口。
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
