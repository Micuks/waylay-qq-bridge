<div align="center">

<img src="https://media.valorant-api.com/agents/df1cb487-4902-002e-5c17-d28e83e78588/displayicon.png" width="160" />

# Waylay

**轻量、高速、纯 JS 的 NTQQ 无头桥接，支持 OneBot v11、OneBot v12 和 Milky**

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-≥18-green.svg)](https://nodejs.org/)
[![CI](https://github.com/Micuks/waylay-qq-bridge/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Micuks/waylay-qq-bridge/actions/workflows/ci.yml)
[![QQ Version](https://img.shields.io/badge/QQ-3.2.36-blue.svg)](https://im.qq.com/linuxqq/index.shtml)
[![OneBot v11](https://img.shields.io/badge/OneBot-v11-black.svg)](https://github.com/botuniverse/onebot-11)
[![OneBot v12](https://img.shields.io/badge/OneBot-v12-black.svg)](#onebot-v12-支持)
[![Milky](https://img.shields.io/badge/Milky-v1-purple.svg)](#milky-协议支持)
[![Dependencies](https://img.shields.io/badge/依赖-1_(ws)-brightgreen.svg)](#项目特点)

[English](README-en.md)

</div>

---

## 简介

Waylay 是纯 JavaScript 实现的轻量 NTQQ 无头桥接，为机器人框架提供 OneBot v11、OneBot v12 和 Milky 接口。支持三种运行模式，共用同一套协议适配器和 Web 控制台：

- **`protocol`（推荐）**：纯 Node.js NTQQ 协议栈，无需 Electron、Xvfb 或本地 Linux QQ，仅需配合外部签名服务（如 [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server)），单进程内存约 100–150 MiB，可用轻量 `micuks/waylay:protocol` 镜像或直接 `node` 运行；**相比 `standalone` / `desktop` 内核模式，实测对风控掉线更稳定**，适合长期挂机。
- **`desktop` / `standalone`**：基于 Linux QQ 的 `wrapper.node` 接入本地内核（需要完整镜像或宿主机安装 Linux QQ）。

## 项目特点

- **纯协议轻量部署（推荐）** — `WAYLAY_MODE=protocol` 不依赖 Electron / Xvfb / `wrapper.node`，仅 1 个运行时依赖 (`ws`)，裸机 Node.js 或精简 `:protocol` 容器即可长跑，面对风控踢线明显比内核模式更稳
- **多模式兼容** — 同一代码库支持 `protocol`（纯协议）、`desktop`（桌面托管）与 `standalone`（独立内核），按需切换
- **快速查询** — 基于事件驱动的内存缓存，读操作亚毫秒级响应；`protocol` 模式支持 `msg-store.json` 轻量持久化，重启后仍可关联 `msgId ↔ seq` 完成撤回/精华/表态
- **非阻塞 I/O** — NTV2 富媒体 Highway 上传下载、媒体缓存与音视频探测全部异步，不阻塞消息收发
- **多协议** — OneBot v11、[OneBot v12](#onebot-v12-支持) 和 Milky 可同时启用，共用同一个 QQ 会话
- **重启免扫码** — `protocol` 模式持久化 `session-store.json`（`0600` 权限），重启数秒自动快登；`desktop`/`standalone` 模式复用 QQ 凭据
- **LLOneBot 兼容** — 同时提供 LLOneBot 兼容的 WebSocket 协议（端口 13000）
- **Web 控制台** — 内置 Waylay 设计系统的浏览器面板（落地页 + 文档 + 登录二维码 + `/api/status` 实时状态），无需额外服务

## 工作原理

```text
# 推荐：纯协议模式（WAYLAY_MODE=protocol）
Bot 框架 (Yunzai / Koishi) ←→ Waylay (纯 JS 协议栈) ←→ QQ MSF 服务器
                                       ↕
                            签名服务 (SIGN_API_URL)

# 内核模式（WAYLAY_MODE=standalone / desktop）
Bot 框架 (Yunzai / Koishi) ←→ Waylay (OneBot v11 / v12 / Milky) ←→ wrapper.node ←→ QQ 服务器
```

| `WAYLAY_MODE` | 登录与会话 |
|---|---|
| `protocol`（推荐） | 纯 Node.js 实现的 NTQQ 协议栈，不启动 Electron/Xvfb、不加载 `wrapper.node`，仅通过 `SIGN_API_URL` 对接签名服务（兼容 [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server) 与 Lagrange V2 `/api/sign/sec-sign`）。**长跑抗风控表现优于内核模式**，支持扫码/票据快登、心跳保活、断线/拒票按需 A1 续票、消息收发、NTV2 富媒体 Highway 上传下载、合并转发、消息表态、群精华、群文件与群管理，`msg-store.json` 持久化消息元数据。 |
| `desktop` | 在 Xvfb 中启动完整 Linux QQ 桌面客户端。QQ 管理引擎、会话和票据刷新。Waylay 在确认当前账号且消息、好友、群和资料服务就绪后注册监听。无法确认当前账号时，控制台提供二维码供用户确认。 |
| `standalone`（兼容默认） | Waylay 加载本地 `wrapper.node` 内核，初始化引擎和会话，并管理连接及断线清理。 |

三种模式均支持扫码登录、Web 控制台、OneBot v11、OneBot v12 和 Milky。环境变量 `WAYLAY_MODE` 或命令行 `--mode=protocol` 可直接切换运行模式；首页和 `GET /api/status` 均显示实际运行模式。

普通踢线或鉴权失效后，即使设置了 `AUTO_RELOGIN=false`，桌面模式仍可在 QQ 自行登录后重新接入。安全踢线会暂停恢复，直到用户手动请求新二维码并完成登录。

> **风控说明**：实际长期运行中，`protocol` 模式对风控踢线的稳定性明显优于 `standalone` / `desktop` 模式（遇到频繁掉线建议优先切换 `protocol`）；但三种模式本质上均属于非官方第三方接入，无法保证绝对免疫腾讯风控，仍建议不要在主力大号上使用。

## Web 控制台

`13000` 端口除了承担 Bridge WebSocket 之外，还内置一个基于 Waylay 设计系统的浏览器控制台。无需额外服务、无需打包构建，直接由 Bridge 进程提供静态资源。`BRIDGE_HOST` 默认 `0.0.0.0`，监听全部网卡。

| 路径 | 说明 |
|------|------|
| `GET /` | 落地页：品牌 / 实时状态 / 架构 / 延迟对比表（浏览器请求 → HTML，其它请求 → JSON） |
| `GET /qrcode` | 浏览器打开登录页，可在此手动刷新二维码。请求原始图片时与 `/qrcode.png` 相同。 |
| `GET /qrcode.png` | 返回本次登录的 PNG。二维码未生成、已失效或账号已登录时返回 404。 |
| `GET /api/refresh-qr` | 手动请求新二维码。请求被接受时返回 200 和 `{"ok":true}`，当前无法请求时返回 503 和 `{"ok":false}`。新图片到达后 `qrcode_available` 变为 `true`。 |
| `GET /api/status` | 返回运行模式、登录和会话状态、离线原因、最近的本地检测结果，以及各适配器的连接数。 |
| `GET /docs` | 302 重定向到外部文档站（默认 `https://waylay-wiki.micuks.click/`，可用 `WAYLAY_WIKI_URL` 覆盖） |
| `GET /static/*` `GET /assets/*` | 设计系统 CSS/JS/SVG 静态资源 |

> 完整的指南、协议参考、API 列表、对接框架等长篇文档不放在本控制台里，统一交给 [waylay-wiki.micuks.click](https://waylay-wiki.micuks.click/) 维护，避免双份内容漂移。本控制台只承载和"当前实例"绑定的运营信息。

界面按浏览器语言选择中文或英文，其他语言默认中文。页首可切换语言和明暗主题，偏好保存在 `localStorage`。也可通过 `?lang=en` 或 `?theme=dark` 指定。

### 如何解读状态

- `status: "ok"` 表示 HTTP 服务可以响应。`logged_in` 表示内核或协议栈已确认登录账号，`session_ready` 表示该账号的会话可用。扫码成功后，两者可能短暂为 `true` 和 `false`。判断在线请同时检查这两个字段和空的 `offline_reason`。OneBot 的 `get_status` 和心跳也使用会话就绪状态。
- `offline_reason` 包括 `msf_disconnected`（MSF 断开超过宽限期）、`liveness_probe_failed`（连续检测失败）、`msf_auth_invalid`（鉴权失效）和 `security_kick`（安全踢线）。安全踢线会暂停自动重登。在 QQ 中完成必要的确认后，可在登录页手动请求新码并扫码。
- `liveness.enabled` 表示是否启用定时检测。`last_result` 为 `ok`、`failed` 或 `unknown`（读数不足），首次检测前为 `null`。`msf_status` 为最近观测到的 MSF 状态，`1` 表示已连接，`null` 表示尚无读数。`last_check_at` 和 `last_ok_at` 是最近检测及成功的 Unix 毫秒时间戳，`0` 表示尚无记录。`consecutive_failures` 和 `last_error` 记录连续失败次数和错误详情。检测读取客户端本地服务，未取得有效读数时不会更新成功时间。
- `qrcode_refreshable` 表示可以手动请求二维码，`qrcode_available` 表示当前可取图。轮询状态及图片均为只读操作。

### 界面预览

![控制台首页，展示会话状态和 OneBot v11、v12、Milky 连接情况](docs/screenshots/landing-light.png)

| 等待扫码 | 会话已就绪 |
|:---:|:---:|
| ![用手机 QQ 扫码登录](docs/screenshots/qrcode-waiting.png) | ![登录成功后查看账号和会话状态](docs/screenshots/qrcode-loggedin.png) |

截图使用演示账号，示例二维码指向本仓库。登录时请扫描自己实例的 `/qrcode` 页面上的二维码。

[查看深色主题和英文界面](docs/screenshots/README.md)

## 安装与部署

### 方式一：纯协议模式（推荐，轻量免 Electron / Linux QQ）

纯协议模式需要一个外部签名服务地址（`SIGN_API_URL`，例如 [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server) 或任意兼容 Lagrange V2 `/api/sign/sec-sign` 与 `/api/sign/appinfo` 的服务）。

以下示例使用 OneBot v11。要启用 v12，请参见 [OneBot v12 配置](#onebot-v12-支持)。

#### 1. Docker 轻量镜像（`:protocol`）

```bash
docker run -d --name waylay \
  --restart unless-stopped \
  -p 13000:13000 -p 3001:3001 \
  -e WAYLAY_MODE=protocol \
  -e SIGN_API_URL=http://host.docker.internal:8089 \
  -e ONEBOT_WS_PORT=3001 \
  -e 'ONEBOT_WS_REVERSE_URLS=["ws://host.docker.internal:2536/OneBotv11"]' \
  --add-host=host.docker.internal:host-gateway \
  -v waylay_protocol:/home/node/.config/waylay-protocol \
  micuks/waylay:protocol
```

> 也可使用 GHCR 镜像：`ghcr.io/micuks/waylay:protocol`（支持 `amd64` / `arm64`，不含 Linux QQ 与 Xvfb）。

首次启动后访问 `http://localhost:13000/qrcode` 扫码登录。登录凭据会自动保存至卷内的 `session-store.json`（`0600` 权限），后续重启数秒即可免扫码快登；消息映射会自动持久化到同目录的 `msg-store.json`。

#### 2. 宿主机直接用 Node.js 运行（Node ≥ 18，无需装 QQ）

```bash
git clone https://github.com/Micuks/waylay-qq-bridge.git
cd waylay-qq-bridge
npm install --omit=dev

WAYLAY_MODE=protocol \
SIGN_API_URL=http://127.0.0.1:8089 \
PROTOCOL_DATA_DIR=./data \
ONEBOT_WS_PORT=3001 \
ONEBOT_WS_REVERSE_URLS='["ws://127.0.0.1:2536/OneBotv11"]' \
node src/index.js --mode=protocol
```

#### 3. Docker Compose（可一键切换 `protocol` / `desktop` / `standalone`）

```bash
curl -fsSLO https://raw.githubusercontent.com/Micuks/waylay-qq-bridge/master/docker-compose.yml
cat > .env <<'EOF'
WAYLAY_MODE=protocol
SIGN_API_URL=http://host.docker.internal:8089
ONEBOT_WS_PORT=3001
EOF
docker compose up -d
```

### 方式二：完整镜像（`standalone` / `desktop` 内核模式）

如果你不想额外部署签名服务、希望直接在容器内运行 Linux QQ（`wrapper.node`），可使用包含 Linux QQ 与 Xvfb 的标准镜像 `micuks/waylay:latest`：

```bash
docker run -d --name waylay \
  -p 13000:13000 -p 3001:3001 \
  -e WAYLAY_MODE=desktop \
  -e AUTO_LOGIN_QQ=123456789 \
  -e ONEBOT_WS_PORT=3001 \
  -e 'ONEBOT_WS_REVERSE_URLS=["ws://host.docker.internal:2536/OneBotv11"]' \
  --add-host=host.docker.internal:host-gateway \
  -v waylay_qq:/home/node/.config/QQ \
  micuks/waylay:latest
```

### 方式三：一键安装脚本（裸机 Linux 内核模式）与源码构建

```bash
curl -fsSL https://raw.githubusercontent.com/Micuks/waylay-qq-bridge/master/install.sh | sudo bash
```

安装完成后：

```bash
sudo systemctl start waylay    # 启动
sudo systemctl enable waylay   # 开机自启
curl -fsS http://localhost:13000/api/status  # 查看当前实例状态
journalctl -u waylay -f        # 查看日志
```

从源码构建容器镜像：

```bash
git clone https://github.com/Micuks/waylay-qq-bridge.git
cd waylay-qq-bridge
# 轻量纯协议镜像：
docker build -f Dockerfile.protocol -t waylay:protocol .
# 或完整镜像（在 docker-compose.yml 中启用 build: . 并注释 image 行）：
docker compose up -d --build
```

**Windows 用户**：请参阅 [WSL 安装指南](docs/wsl-guide.md)

### 快速登录 / 账号校验

- 在 `protocol` 模式下，首次扫码后凭据持久化到 `PROTOCOL_DATA_DIR/session-store.json`，重启自动使用已有票据快登；设置 `AUTO_LOGIN_QQ` 后还会校验扫码/缓存账号是否与预期 QQ 一致。
- 在 `standalone` / `desktop` 模式下，设置 `AUTO_LOGIN_QQ` 为 QQ 号后，Waylay 可用该账号已保存的凭据尝试快捷登录。需要扫码时打开 `/qrcode`。

```yaml
environment:
  - AUTO_LOGIN_QQ=123456789
```

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `WAYLAY_MODE` | `standalone` | `standalone` 由 Waylay 初始化内核，`desktop` 连接桌面客户端，`protocol` 启用纯 JS 协议栈 |
| `SIGN_API_URL` | — | `protocol` 模式必填，签名服务地址（兼容 `ntqq-sign-server` 与 Lagrange V2 `/api/sign/sec-sign`） |
| `SIGN_API_TOKEN` | — | 签名服务可选 Bearer Token |
| `PROTOCOL_DATA_DIR` | `~/.config/waylay-protocol` | `protocol` 模式数据持久化目录（存放 `session-store.json` 与 `msg-store.json`） |
| `PROTOCOL_MSG_STORE_MAX` | `5000` | `protocol` 模式 `msgId ↔ seq` 持久化缓存上限条数 |
| `PROTOCOL_MSG_STORE_RETAIN_DAYS` | `0` | `protocol` 模式消息元数据保留天数（`0` 表示仅按条数淘汰） |
| `PROTOCOL_APP_INFO` | — | 可选自定义 `app-info.json` 路径（未指定时自动向签名服 `/api/sign/appinfo` 获取） |
| `AUTO_RENEW_SESSION` | `true` | `protocol` 模式在重连或票据失效时是否自动使用已保存的 A1 续约票据 |
| `BRIDGE_PORT` | `13000` | Bridge WebSocket/HTTP 端口 |
| `BRIDGE_HOST` | `0.0.0.0` | 监听地址 |
| `AUTO_LOGIN_QQ` | — | 快速登录 QQ 号 |
| `AUTO_RELOGIN` | `true` | 普通踢线 / MSF 鉴权失效后自动重登或刷新二维码（风控/安全踢线时会自动暂停，防死循环） |
| `LIVENESS_CHECK_INTERVAL_MS` | `30000` | 本地会话检测间隔（毫秒）。`0` 关闭定时检测，内核事件继续更新状态。 |
| `LIVENESS_FAIL_THRESHOLD` | `2` | 连续检测失败次数达到此值时标记离线，最小为 1。 |
| `MSF_DISCONNECT_GRACE_MS` | `60000` | 收到 MSF 断开事件后等待恢复的时间（毫秒），`0` 表示无宽限期。 |
| `SEND_GROUP_MIN_INTERVAL_MS` | `0` | 同群外发消息最小间隔（毫秒），`0` 关闭节流。 |
| `SEND_GROUP_JITTER_MS` | `0` | 同群外发消息额外随机抖动上限（毫秒），叠加在最小间隔之上。 |
| `DEVICE_NAME` | 容器/宿主机 `hostname` | 上报给 QQ 的设备名称（覆盖 `hostName` / `devName`） |
| `WAYLAY_HOSTNAME` | `linux-desktop` | Docker Compose 容器主机名（避免默认上报 `waylay`） |
| `WAYLAY_MAC_ADDRESS` | `02:42:ac:11:00:52` | Docker Compose 固定容器 MAC（重建容器保持快速登录有效） |
| `TZ` / `LANG` | `Asia/Shanghai` / `zh_CN.UTF-8` | 容器时区与语言环境 |
| `ONEBOT_WS_PORT` | `0` | OneBot v11 正向 WS 端口（0 = 禁用） |
| `ONEBOT_WS_HOST` | `0.0.0.0` | OneBot v11 监听地址 |
| `ONEBOT_WS_REVERSE_URLS` | `[]` | 反向 WS URL 列表（JSON 数组） |
| `ONEBOT_TOKEN` | — | OneBot v11 鉴权 Token |
| `ONEBOT12_WS_PORT` | `0` | OneBot v12 正向 WS 端口（0 = 禁用） |
| `ONEBOT12_WS_HOST` | `ONEBOT_WS_HOST` / `0.0.0.0` | OneBot v12 监听地址 |
| `ONEBOT12_WS_REVERSE_URLS` | `[]` | OneBot v12 反向 WS URL 列表（JSON 数组） |
| `ONEBOT12_TOKEN` | — | OneBot v12 鉴权 Token |
| `ONEBOT12_HTTP_PORT` | `0` | OneBot v12 独立 HTTP API 端口（0 = 不单独监听） |
| `ONEBOT12_HTTP_HOST` | `ONEBOT12_WS_HOST` | OneBot v12 独立 HTTP API 监听地址 |
| `ONEBOT12_HEARTBEAT_INTERVAL_MS` | `30000` | OneBot v12 心跳间隔（毫秒） |
| `ONEBOT12_EVENT_BUFFER_SIZE` | `1000` | `get_latest_events` 事件缓冲区条数（0 = 不限） |
| `MUSIC_SIGN_URL` | — | 音乐卡片签名服务地址（OneBot `music` 消息段必需；QQ 会拒收未签名的音乐 Ark 卡片） |
| `MUSIC_SIGN_TOKEN` | — | 音乐卡片签名服务可选 Bearer Token |
| `MILKY_HTTP_PORT` | `0` | Milky 协议 HTTP/WS/SSE 端口（0 = 禁用） |
| `MILKY_HOST` | `0.0.0.0` | Milky 监听地址 |
| `MILKY_TOKEN` | — | Milky 鉴权 Token |
| `MILKY_WEBHOOK_URLS` | `[]` | Milky Webhook URL 列表（JSON 数组） |

## 支持的 QQ 版本

| 版本 | 平台 | 状态 |
|------|------|------|
| QQ 3.2.36 (Linux amd64 / arm64) | Docker / Linux | 已验证 |

> Waylay 启动时识别 QQ 版本并加载匹配的适配 profile（`src/qq-profiles.js`）：`≥3.2.27`
> 已内置支持，更新的版本会自动探测适配。底层加载 NTQQ 的 `wrapper.node`，理论上支持所有
> 包含该模块的 QQ Linux 版本。

## 同类项目对比

QQ Bot 生态中有多个优秀的开源项目，各有侧重。以下是客观的技术参数对比，帮助你根据需求选择：

| | **Waylay** | **NapCatQQ** | **LLOneBot** | **Lagrange.Core** |
|---|---|---|---|---|
| **语言** | JavaScript | TypeScript | TypeScript | C# |
| **源码规模** | ~4,000 行 / 13 文件 | ~3 MB / 832 文件 | ~1.7 MB / 529 文件 | ~1.4 MB / 1,027 文件 |
| **运行时依赖** | 1 (`ws`) | ~30 npm 包 | 23 npm 包 | 6 NuGet 包 |
| **node_modules** | 208 KB | ~100+ MB | ~80+ MB | N/A (.NET) |
| **实现方式** | 直接加载 wrapper.node | process.dlopen 加载 wrapper.node | PMHQ 内存注入 + WebSocket | 协议重新实现 |
| **需要 QQ 客户端** | 是 | 是 | 是（+ PMHQ） | 否 |
| **项目状态** | 活跃 | 活跃 | 活跃 | 已归档 (2025) |

> 每个项目都有自己的设计理念和适用场景。NapCatQQ 功能全面、生态成熟；LLOneBot (LuckyLilliaBot) 支持多协议适配；Lagrange.Core 无需 QQ 客户端。Waylay 的定位是极简轻量，适合资源有限或偏好简洁部署的用户。

### 查询响应延迟参考（Waylay vs LLOneBot，10 轮平均值）

| Action | Waylay | LLOneBot | 说明 |
|--------|--------|----------|------|
| `get_login_info` | 0.7ms | 6.3ms | |
| `get_friend_list` | 1.0ms | 47.9ms | |
| `get_group_list` | 0.8ms | 27.3ms | |
| `get_group_info` | 0.6ms | 28.4ms | |
| `get_group_member_list` | 1.0ms | 10.2ms | |
| `get_group_member_info` | 0.5ms | 12.0ms | |
| `send_group_msg` | 403ms | 457ms | 受限于 QQ 服务器往返 |

> Waylay 的查询速度优势来自事件驱动的内存缓存设计。发送消息耗时两者相当，均受限于 QQ 服务器网络延迟。

### 架构概览

```
NapCatQQ:
  Bot 框架 ←→ NapCat-OneBot ←→ NapCat-Core ←→ wrapper.node ←→ QQ Server

LLOneBot:
  Bot 框架 ←→ LLBot ←→ PMHQ (内存注入) ←→ QQNT ←→ QQ Server

Waylay:
  Bot 框架 ←→ Waylay ←→ wrapper.node ←→ QQ Server
```

## OneBot v11 协议支持

### 连接方式

- **正向 WebSocket** — Bot 框架连接 `ws://host:3001/`
- **反向 WebSocket** — Waylay 主动连接框架（如 `ws://host:2536/OneBotv11`）

### 支持的 Action

<details>
<summary>展开查看完整列表</summary>

#### 核心

| Action | 说明 |
|--------|------|
| `get_login_info` | 获取登录号信息 |
| `get_version_info` | 获取版本信息 |
| `get_status` | 获取运行状态 |

#### 消息

| Action | 说明 |
|--------|------|
| `send_msg` | 发送消息（自动判断私聊/群聊） |
| `send_group_msg` | 发送群消息 |
| `send_private_msg` | 发送私聊消息 |
| `delete_msg` | 撤回消息 |
| `get_msg` | 获取消息详情 |
| `send_group_forward_msg` | 发送群合并转发（原生合并卡片） |
| `send_private_forward_msg` | 发送私聊合并转发（原生合并卡片） |
| `get_forward_msg` | 获取合并转发内容 |

#### 好友/用户

| Action | 说明 |
|--------|------|
| `get_friend_list` | 获取好友列表 |
| `get_stranger_info` | 获取陌生人信息 |
| `send_like` | 给好友点赞 |
| `set_friend_add_request` | 处理好友请求 |

#### 群组

| Action | 说明 |
|--------|------|
| `get_group_list` | 获取群列表 |
| `get_group_info` | 获取群信息 |
| `get_group_member_list` | 获取群成员列表 |
| `get_group_member_info` | 获取群成员信息 |
| `set_group_ban` | 禁言群成员 |
| `set_group_whole_ban` | 全体禁言 |
| `set_group_kick` | 踢出群成员 |
| `set_group_admin` | 设置/取消管理员 |
| `set_group_card` | 设置群名片 |
| `set_group_name` | 设置群名 |
| `set_group_leave` | 退群 |
| `set_group_add_request` | 处理加群请求 |
| `group_poke` | 群戳一戳 |

#### 群文件

| Action | 说明 |
|--------|------|
| `get_group_file_system_info` | 获取群文件系统信息 |
| `get_group_root_files` | 获取群根目录文件列表 |
| `get_group_files_by_folder` | 获取群子目录文件列表 |
| `upload_group_file` | 上传群文件 |
| `move_group_file` | 移动群文件到指定文件夹 |
| `delete_group_file` | 删除群文件 |
| `create_group_file_folder` | 创建群文件夹 |
| `delete_group_folder` | 删除群文件夹 |

#### 媒体

| Action | 说明 |
|--------|------|
| `get_image` | 获取图片 |
| `get_record` | 获取语音 |
| `can_send_image` | 检查能否发图 |
| `can_send_record` | 检查能否发语音 |

</details>

### 支持的事件

| 类型 | 事件 | 说明 |
|------|------|------|
| **消息** | `message.group` | 群消息 |
| | `message.private` | 私聊消息 |
| **通知** | `notice.group_recall` | 群消息撤回 |
| | `notice.friend_recall` | 好友消息撤回 |
| | `notice.group_increase` | 群成员增加 |
| | `notice.group_decrease` | 群成员减少 |
| | `notice.group_ban` | 群禁言 |
| | `notice.group_admin` | 管理员变动 |
| | `notice.group_upload` | 群文件上传 |
| | `notice.friend_add` | 好友添加 |
| | `notice.notify.poke` | 戳一戳 |
| | `notice.notify.lucky_king` | 运气王 |
| | `notice.notify.honor` | 群荣誉变更 |
| **请求** | `request.friend` | 好友请求 |
| | `request.group.add` | 加群请求 |
| | `request.group.invite` | 邀请入群 |
| **元事件** | `meta_event.lifecycle` | 生命周期 |
| | `meta_event.heartbeat` | 心跳 |

### 支持的消息段

| 类型 | 收 | 发 | 说明 |
|------|:--:|:--:|------|
| `text` | ✅ | ✅ | 纯文本 |
| `at` | ✅ | ✅ | @成员（含 @全体） |
| `face` | ✅ | ✅ | QQ 表情 |
| `image` | ✅ | ✅ | 图片（base64/URL/本地路径） |
| `reply` | ✅ | ✅ | 回复消息 |
| `record` | ✅ | ✅ | 语音 |
| `video` | ✅ | ✅ | 视频 |
| `file` | ✅ | ✅ | 文件 |
| `json` | ✅ | ✅ | JSON 卡片 |
| `forward` | ✅ | ✅ | 合并转发 |
| `dice` | ✅ | ✅ | 骰子 |
| `rps` | ✅ | ✅ | 猜拳 |
| `shake` | ✅ | — | 戳一戳 |
| `mface` | ✅ | — | 商城表情 |
| `markdown` | ✅ | — | Markdown |
| `music` | — | ✅ | 音乐分享（支持 `qq` / `163` / `kugou` / `migu` / `kuwo` / `custom`，需配置 `MUSIC_SIGN_URL`；QQ 会拒收未签名的音乐 Ark 卡片） |

## OneBot v12 支持

v12 默认关闭。已有 v11 或 Milky 配置可以保留，设置 `ONEBOT12_WS_PORT` 即可在同一实例上开启 v12 正向 WebSocket 和 HTTP API。例如，使用本机签名服务启动纯协议模式：

```bash
SIGN_API_URL=http://127.0.0.1:8089 \
ONEBOT12_WS_HOST=127.0.0.1 \
ONEBOT12_WS_PORT=3002 \
ONEBOT12_TOKEN=your_token \
node src/index.js --mode=protocol
```

- **正向 WS 和 HTTP** — 连接 `ws://127.0.0.1:3002/` 或向 `http://127.0.0.1:3002/` 发送 `POST` 请求，携带 `Authorization: Bearer your_token`。请将 `your_token` 换成自己的密钥。同一端口还提供 `/file/` 媒体代理。
- **反向 WS** — 设置 `ONEBOT12_WS_REVERSE_URLS='["ws://127.0.0.1:2537/OneBotv12"]'`，由 Waylay 主动连接框架。只用反向 WS 时无需设置监听端口。详见[握手头与鉴权](docs/onebot12.md#快速开始)。
- **Docker Compose** — 默认不发布 3002 端口。如需从宿主机连接，在 `ports` 中加入 `"127.0.0.1:3002:3002"`，容器内保留默认监听地址 `0.0.0.0`。

支持 `send_message` / `delete_message` / `get_self_info` / `get_user_info` / `get_friend_list` / `get_group_*` / `set_group_name` / `leave_group` 等标准动作，消息、通知、请求与 `meta.connect` / `meta.heartbeat` / `meta.status_update` 元事件。另支持 HTTP 轮询和 `qq.` 前缀扩展动作（群名片、管理员、禁言、踢人、戳一戳、点赞）。频道支持消息收发、撤回和群组及频道查询。纯协议模式不支持频道操作，返回 `34001`。完整映射见 [docs/onebot12.md](docs/onebot12.md)。

## Milky 协议支持

Waylay 同时支持 Milky 协议，提供 HTTP API + WebSocket/SSE 事件推送。

### 启用

设置 `MILKY_HTTP_PORT` 环境变量即可启用：

```bash
docker run -d --name waylay \
  -p 13000:13000 -p 3001:3001 -p 8082:8082 \
  -e ONEBOT_WS_PORT=3001 \
  -e MILKY_HTTP_PORT=8082 \
  micuks/waylay:latest
```

### 连接方式

| 方式 | 端点 | 说明 |
|------|------|------|
| HTTP API | `POST /api/:action` | 调用 API |
| SSE | `GET /event` | 服务器推送事件流 |
| WebSocket | `ws://host:port/event` | 双向事件流 |
| Webhook | 配置 `MILKY_WEBHOOK_URLS` | 推送到外部 URL |

### 鉴权

设置 `MILKY_TOKEN` 后，所有请求需携带 Bearer Token：

```
Authorization: Bearer your_token
```

### 响应格式

```json
{
  "status": "ok",
  "retcode": 0,
  "data": { ... }
}
```

### 事件格式

```json
{
  "event_type": "message_receive",
  "time": 1712640000,
  "self_id": "123456789",
  "data": { ... }
}
```

### 支持的 API

| API | 说明 |
|-----|------|
| `get_login_info` | 获取登录信息 |
| `get_impl_info` | 获取实现信息 |
| `get_friend_list` | 获取好友列表 |
| `get_group_list` | 获取群列表 |
| `get_group_info` | 获取群信息 |
| `get_group_member_list` | 获取群成员列表 |
| `get_group_member_info` | 获取群成员信息 |
| `send_private_message` | 发送私聊消息 |
| `send_group_message` | 发送群消息 |
| `recall_private_message` | 撤回私聊消息 |
| `recall_group_message` | 撤回群消息 |
| `get_message` | 获取消息详情 |
| `set_group_name` | 设置群名 |
| `set_group_member_card` | 设置群名片 |
| `set_group_member_admin` | 设置管理员 |
| `set_group_member_mute` | 禁言成员 |
| `set_group_whole_mute` | 全体禁言 |
| `kick_group_member` | 踢出成员 |
| `send_group_nudge` | 群戳一戳 |
| `send_friend_nudge` | 好友戳一戳 |

### 支持的事件

| 事件 | 说明 |
|------|------|
| `message_receive` | 收到消息 |
| `message_recall` | 消息撤回 |
| `friend_request` | 好友请求 |
| `friend_nudge` | 好友戳一戳 |
| `friend_file_upload` | 好友文件上传 |
| `group_join_request` | 加群请求 |
| `group_invited_join_request` | 被邀请入群 |
| `group_admin_change` | 管理员变动 |
| `group_member_increase` | 成员增加 |
| `group_member_decrease` | 成员减少 |
| `group_mute` | 成员禁言 |
| `group_nudge` | 群戳一戳 |
| `group_file_upload` | 群文件上传 |

### 消息段类型

| 类型 | 收 | 发 | 说明 |
|------|:--:|:--:|------|
| `text` | ✅ | ✅ | 纯文本 |
| `mention` | ✅ | ✅ | @成员 |
| `mention_all` | ✅ | ✅ | @全体成员 |
| `face` | ✅ | ✅ | QQ 表情 |
| `reply` | ✅ | ✅ | 回复消息 |
| `image` | ✅ | ✅ | 图片 |
| `record` | ✅ | ✅ | 语音 |
| `video` | ✅ | ✅ | 视频 |
| `file` | ✅ | — | 文件 |
| `forward` | ✅ | — | 合并转发 |
| `market_face` | ✅ | — | 商城表情 |
| `light_app` | ✅ | ✅ | JSON 卡片 |
| `xml` | ✅ | — | XML 消息 |

## 致谢

Waylay 的诞生离不开以下项目的启发和贡献：

- [NapCatQQ](https://github.com/NapNeko/NapCatQQ) — 功能全面的 NTQQ 框架
- [LLOneBot](https://github.com/LLOneBot/LLOneBot) — 多协议适配的 QQ Bot 方案
- [Lagrange.Core](https://github.com/LagrangeDev/Lagrange.Core) — 优雅的 C# 协议实现
- [OneBot v11](https://github.com/botuniverse/onebot-11) — 统一的 Bot 协议标准
- [OneBot v12](docs/onebot12.md) — Waylay 支持的动作、事件和消息段

## 许可证

[Apache License 2.0](LICENSE) — 自由使用，需保留版权声明和出处。

Copyright 2026 Micuks
