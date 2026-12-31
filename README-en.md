<div align="center">

<img src="https://media.valorant-api.com/agents/df1cb487-4902-002e-5c17-d28e83e78588/displayicon.png" width="160" />

# Waylay

**Lightweight, fast, pure-JS headless NTQQ bridge with OneBot v11, OneBot v12, and Milky support**

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-≥18-green.svg)](https://nodejs.org/)
[![CI](https://github.com/Micuks/waylay-qq-bridge/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Micuks/waylay-qq-bridge/actions/workflows/ci.yml)
[![QQ Version](https://img.shields.io/badge/QQ-3.2.36-blue.svg)](https://im.qq.com/linuxqq/index.shtml)
[![OneBot v11](https://img.shields.io/badge/OneBot-v11-black.svg)](https://github.com/botuniverse/onebot-11)
[![OneBot v12](https://img.shields.io/badge/OneBot-v12-black.svg)](#onebot-v12-support)
[![Milky](https://img.shields.io/badge/Milky-v1-purple.svg)](#milky-protocol)
[![Dependencies](https://img.shields.io/badge/deps-1_(ws)-brightgreen.svg)](#highlights)

[中文](README.md)

</div>

---

## About

Waylay is a lightweight, pure-JavaScript headless NTQQ bridge providing OneBot v11, OneBot v12, and Milky interfaces for bot frameworks. It supports three runtime modes sharing the same protocol adapters and Web console:

- **`protocol` (recommended)**: Pure-Node.js NTQQ wire protocol stack with no Electron, Xvfb, or local Linux QQ installation. Pairs with an external signing server (such as [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server)), runs in a single Node.js process (~100–150 MiB RAM), ships with a slim `micuks/waylay:protocol` image, and is **noticeably more stable against risk-control kicks** than `standalone` / `desktop` in long-running deployments.
- **`desktop` / `standalone`**: Connects through Linux QQ's `wrapper.node` kernel module (requires the full Docker image or a local Linux QQ installation).

## Highlights

- **Pure-protocol deployment (recommended)** — `WAYLAY_MODE=protocol` needs no Electron, Xvfb, or `wrapper.node`, keeps only 1 runtime dependency (`ws`), runs directly on Node.js or the slim `:protocol` image, and holds up much better against risk-control logouts than kernel modes
- **Flexible runtime modes** — Switch between `protocol` (pure protocol), `desktop` (managed desktop QQ), and `standalone` (direct `wrapper.node`) in one codebase
- **Fast queries** — Event-driven in-memory cache for sub-millisecond reads, plus lightweight `msg-store.json` persistence in `protocol` mode so `msgId ↔ seq` mappings survive restarts for recalls, essence messages, and reactions
- **Non-blocking I/O** — Async NTV2 Highway media upload/download, local media cache, and audio/video probing
- **Multi-protocol** — Run OneBot v11, [OneBot v12](#onebot-v12-support), and Milky together on one QQ session
- **Fast relogin** — `protocol` mode persists `session-store.json` (`0600`) for automatic ticket relogin in seconds without rescanning; `desktop`/`standalone` reuse QQ's saved credentials
- **LLOneBot compatible** — Also provides the LLOneBot-compatible WebSocket protocol (port 13000)
- **Web console** — Built-in browser dashboard using the Waylay design system (landing + docs + login QR + `/api/status`), no extra service required

## How It Works

```text
# Recommended: pure-protocol mode (WAYLAY_MODE=protocol)
Bot Framework (Yunzai / Koishi) ←→ Waylay (Pure-JS Protocol) ←→ QQ MSF Server
                                            ↕
                                 Sign Server (SIGN_API_URL)

# Kernel modes (WAYLAY_MODE=standalone / desktop)
Bot Framework (Yunzai / Koishi) ←→ Waylay (OneBot v11 / v12 / Milky) ←→ wrapper.node ←→ QQ Server
```

| `WAYLAY_MODE` | Login and session ownership |
|---|---|
| `protocol` (recommended) | Pure-Node.js NTQQ wire protocol backend with no Electron, Xvfb, or local `wrapper.node`. Signs whitelisted SSO commands via `SIGN_API_URL` (compatible with [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server) and Lagrange V2 `/api/sign/sec-sign`). **More resilient to risk-control disconnects in practice**; supports QR & ticket relogin, heartbeat keep-alive, on-demand A1 renewal on reconnect/ticket rejection, messaging, NTV2 Highway media upload/download, forward messages, message reactions, essence messages, group files, group admin, and persistent `msg-store.json` metadata. |
| `desktop` | The full Linux QQ desktop app runs under Xvfb. QQ manages its engine, session, and ticket refresh. Waylay attaches listeners after it can identify the current account and the message, buddy, group, and profile services are ready. If the account cannot be identified, the console offers a QR login for confirmation. |
| `standalone` (legacy default) | Waylay loads local `wrapper.node`, initializes the engine and session, and manages the connection and its cleanup. |

All three modes support QR login, the Web console, OneBot v11, OneBot v12, and Milky. Switch modes via `WAYLAY_MODE` or `--mode=protocol` on the CLI. The dashboard and `GET /api/status` show the active mode.

After a routine disconnect, desktop mode can observe QQ's own login and reattach even with `AUTO_RELOGIN=false`. A security kick pauses recovery until the user requests a fresh QR code and completes login.

> **Risk-control note**: In practice, `protocol` mode is significantly more stable against risk-control kicks than `standalone` or `desktop` mode (switch to `protocol` first if you experience frequent disconnects). Even so, all three modes are unofficial third-party integrations and cannot guarantee absolute immunity from Tencent's risk control — avoid running on a primary personal account.

## Web Console

Port `13000` serves both the Bridge WebSocket and a browser console built on the Waylay design system. Static assets are served directly by the bridge process — no extra services, no build step. `BRIDGE_HOST` defaults to `0.0.0.0`, listening on all interfaces.

| Path | Description |
|------|-------------|
| `GET /` | Landing page: brand, live status, architecture diagram, latency comparison (HTML for browsers, JSON for everything else) |
| `GET /qrcode` | Login page with a manual refresh button for browsers. Image requests get the same response as `/qrcode.png`. |
| `GET /qrcode.png` | Current login PNG. Returns 404 while waiting for a code, after invalidation, or once signed in. |
| `GET /api/refresh-qr` | Manually request a fresh code. Returns 200 and `{"ok":true}` for an accepted request, or 503 and `{"ok":false}` when unavailable. `qrcode_available` becomes true when the image arrives. |
| `GET /api/status` | Runtime mode, login and session state, offline reason, the latest local checks, and adapter client counts. |
| `GET /docs` | 302-redirects to the external documentation site (defaults to `https://waylay-wiki.micuks.click/`, override with `WAYLAY_WIKI_URL`) |
| `GET /static/*` `GET /assets/*` | Design-system CSS / JS / SVG assets |

> The console deliberately does not duplicate the long-form guides, protocol reference, action list, or framework integration docs — those live at [waylay-wiki.micuks.click](https://waylay-wiki.micuks.click/) so there is one source of truth. The console only carries information bound to the running instance.

The console uses the browser's Chinese or English preference and falls back to Chinese. The header switches the language and light or dark theme. Preferences are saved in `localStorage`. Use `?lang=en` or `?theme=dark` to override them.

### Reading instance status

- `status: "ok"` reports that the HTTP service is responding. `logged_in` means the kernel or protocol client has identified the authenticated account. `session_ready` means its session is usable. Between QR confirmation and service attachment these values can be `true` and `false` respectively. An online session has both values set to `true` and an empty `offline_reason`. OneBot `get_status` and heartbeats use session readiness.
- `offline_reason` can report `msf_disconnected` (the MSF disconnect grace period elapsed), `liveness_probe_failed` (repeated probe failures), `msf_auth_invalid` (authentication expired), or `security_kick` (QQ requested a security check). A security kick pauses automatic relogin. Complete any confirmation in QQ, then use the login page to request and scan a new code.
- `liveness.enabled` indicates whether periodic checks are enabled. `last_result` is `ok`, `failed` or `unknown` (inconclusive), and is `null` before the first check. `msf_status` is the last observed MSF state, with `1` meaning connected and `null` meaning unobserved. `last_check_at` and `last_ok_at` are Unix timestamps in milliseconds for the most recent check and success. Zero means no observation. `consecutive_failures` and `last_error` describe recent failures. Checks read local client services. A check without a usable reading leaves the success timestamp unchanged.
- `qrcode_refreshable` indicates whether a user can request a code. `qrcode_available` indicates whether the current image can be fetched. Polling status or fetching the image is read-only.

### Preview

![Dashboard showing session health and OneBot v11, v12 and Milky connections](docs/screenshots/landing-light-en.png)

| Waiting for scan | Session ready |
|:---:|:---:|
| ![Scan with QQ Mobile](docs/screenshots/qrcode-waiting-en.png) | ![Account and session after login](docs/screenshots/qrcode-loggedin-en.png) |

These screenshots use a demo account. The sample QR code links to this repository. To sign in, scan the code on your own instance’s `/qrcode` page.

[More screenshots and theme details](docs/screenshots/README.md)

## Installation

### Option 1: Pure-Protocol Mode (Recommended — no Electron or Linux QQ)

Pure-protocol mode requires an external signing endpoint (`SIGN_API_URL`, such as [`ntqq-sign-server`](https://github.com/Micuks/ntqq-sign-server) or any Lagrange V2-compatible `/api/sign/sec-sign` & `/api/sign/appinfo` server).

The examples below use OneBot v11. See [OneBot v12 setup](#onebot-v12-support) to enable v12.

#### 1. Slim Docker Image (`:protocol`)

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

> Also published on GHCR as `ghcr.io/micuks/waylay:protocol` (`amd64` / `arm64`, without Linux QQ or Xvfb).

Open `http://localhost:13000/qrcode` on first start to scan and sign in. Credentials are saved to `session-store.json` (`0600`) inside the mounted volume so future restarts relogin automatically in seconds without rescanning, and message metadata is persisted to `msg-store.json` in the same directory.

#### 2. Bare-metal Node.js (Node ≥ 18, no QQ installation required)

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

#### 3. Docker Compose (supports `protocol` / `desktop` / `standalone`)

```bash
curl -fsSLO https://raw.githubusercontent.com/Micuks/waylay-qq-bridge/master/docker-compose.yml
cat > .env <<'EOF'
WAYLAY_MODE=protocol
SIGN_API_URL=http://host.docker.internal:8089
ONEBOT_WS_PORT=3001
EOF
docker compose up -d
```

### Option 2: Full Image (`standalone` / `desktop` kernel modes)

If you prefer not to run a separate signing server and want Linux QQ (`wrapper.node`) inside the container, use the full `micuks/waylay:latest` image:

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

### Option 3: Bare-metal Linux Install Script & Building from Source

```bash
curl -fsSL https://raw.githubusercontent.com/Micuks/waylay-qq-bridge/master/install.sh | sudo bash
```

After installation:

```bash
sudo systemctl start waylay    # Start
sudo systemctl enable waylay   # Auto-start on boot
curl -fsS http://localhost:13000/api/status  # Check the running instance
journalctl -u waylay -f        # View logs
```

Build from source:

```bash
git clone https://github.com/Micuks/waylay-qq-bridge.git
cd waylay-qq-bridge
# Slim protocol-only image:
docker build -f Dockerfile.protocol -t waylay:protocol .
# Or full image (enable "build: ." and comment out the image line in docker-compose.yml):
docker compose up -d --build
```

**Windows users**: See the [WSL Installation Guide](docs/wsl-guide.md)

### Quick Login & Account Verification

- In `protocol` mode, credentials persist in `PROTOCOL_DATA_DIR/session-store.json` after the first QR scan for automatic fast relogin on restart; setting `AUTO_LOGIN_QQ` additionally verifies that the signed-in/cached UIN matches the expected account.
- In `standalone` / `desktop` modes, set `AUTO_LOGIN_QQ` to the account number to try credentials already saved for that account. Open `/qrcode` when QQ requests a scan.

```yaml
environment:
  - AUTO_LOGIN_QQ=123456789
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `WAYLAY_MODE` | `standalone` | `standalone` initializes the kernel in Waylay, `desktop` attaches to desktop QQ, `protocol` runs the pure-JS NTQQ protocol stack. |
| `SIGN_API_URL` | — | Required for `protocol` mode. URL of the packet signing server (`ntqq-sign-server` or Lagrange V2 `/api/sign/sec-sign`). |
| `SIGN_API_TOKEN` | — | Optional Bearer token for the signing server. |
| `PROTOCOL_DATA_DIR` | `~/.config/waylay-protocol` | Directory storing `session-store.json` and `msg-store.json` in `protocol` mode. |
| `PROTOCOL_MSG_STORE_MAX` | `5000` | Maximum persisted `msgId ↔ seq` entries in `protocol` mode. |
| `PROTOCOL_MSG_STORE_RETAIN_DAYS` | `0` | Retention window in days for persisted message metadata (`0` = count-based eviction only). |
| `PROTOCOL_APP_INFO` | — | Optional path to a custom `app-info.json` (auto-fetched from `/api/sign/appinfo` when omitted). |
| `AUTO_RENEW_SESSION` | `true` | Automatically renew session tickets with saved A1 on reconnect or ticket rejection in `protocol` mode. |
| `BRIDGE_PORT` | `13000` | Bridge WS/HTTP server port |
| `BRIDGE_HOST` | `0.0.0.0` | Listen address |
| `AUTO_LOGIN_QQ` | — | QQ number for quick login |
| `AUTO_RELOGIN` | `true` | Retry login after a routine kick or MSF authentication failure. Security kicks pause automatic retries. |
| `LIVENESS_CHECK_INTERVAL_MS` | `30000` | Interval between local session checks in milliseconds. Zero disables periodic checks. Kernel events still update the session state. |
| `LIVENESS_FAIL_THRESHOLD` | `2` | Consecutive failed checks before marking the session offline. Minimum 1. |
| `MSF_DISCONNECT_GRACE_MS` | `60000` | Milliseconds to wait for recovery after an MSF disconnect event. Zero allows the disconnect to take effect immediately. |
| `SEND_GROUP_MIN_INTERVAL_MS` | `0` | Minimum interval in milliseconds between outbound messages to the same group. Zero disables pacing. |
| `SEND_GROUP_JITTER_MS` | `0` | Extra random jitter upper bound in milliseconds added on top of the minimum group send interval. |
| `DEVICE_NAME` | host/container `hostname` | Device name reported to QQ (`hostName` / `devName`) |
| `WAYLAY_HOSTNAME` | `linux-desktop` | Docker Compose container hostname (avoids reporting `waylay`) |
| `WAYLAY_MAC_ADDRESS` | `02:42:ac:11:00:52` | Pinned container MAC in Docker Compose (preserves quick-login across rebuilds) |
| `TZ` / `LANG` | `Asia/Shanghai` / `zh_CN.UTF-8` | Container timezone and locale defaults |
| `ONEBOT_WS_PORT` | `0` | OneBot v11 forward WS port (0 = disabled) |
| `ONEBOT_WS_HOST` | `0.0.0.0` | OneBot v11 listen address |
| `ONEBOT_WS_REVERSE_URLS` | `[]` | JSON array of reverse WS URLs |
| `ONEBOT_TOKEN` | — | Access token for OneBot v11 auth |
| `ONEBOT12_WS_PORT` | `0` | OneBot v12 forward WS port (0 = disabled) |
| `ONEBOT12_WS_HOST` | `ONEBOT_WS_HOST` / `0.0.0.0` | OneBot v12 listen address |
| `ONEBOT12_WS_REVERSE_URLS` | `[]` | OneBot v12 reverse WS URL list (JSON array) |
| `ONEBOT12_TOKEN` | — | Access token for OneBot v12 auth |
| `ONEBOT12_HTTP_PORT` | `0` | Dedicated OneBot v12 HTTP API port (0 = disabled) |
| `ONEBOT12_HTTP_HOST` | `ONEBOT12_WS_HOST` | Bind address for the dedicated OneBot v12 HTTP API |
| `ONEBOT12_HEARTBEAT_INTERVAL_MS` | `30000` | OneBot v12 heartbeat interval (ms) |
| `ONEBOT12_EVENT_BUFFER_SIZE` | `1000` | `get_latest_events` buffer size (0 = unlimited) |
| `MUSIC_SIGN_URL` | — | Music card signing server URL (required for OneBot `music` segments; QQ rejects unsigned music Ark cards) |
| `MUSIC_SIGN_TOKEN` | — | Optional Bearer token for the music card signing server |
| `MILKY_HTTP_PORT` | `0` | Milky HTTP, WebSocket and SSE port. Zero disables the adapter. |
| `MILKY_HOST` | `0.0.0.0` | Milky listen address |
| `MILKY_TOKEN` | — | Access token for Milky authentication |
| `MILKY_WEBHOOK_URLS` | `[]` | JSON array of Milky webhook URLs |

## Supported QQ Versions

| Version | Platform | Status |
|---------|----------|--------|
| QQ 3.2.36 (Linux amd64 / arm64) | Docker / Linux | Verified |

> Waylay detects the installed QQ version on startup and loads a matching adaptation profile
> (`src/qq-profiles.js`): `>=3.2.27` is built in, and newer versions are auto-probed. It loads
> NTQQ's `wrapper.node` and should work with any QQ Linux version that includes this module.

## Comparison

The QQ Bot ecosystem has several excellent open-source projects, each with its own strengths. Here is an objective comparison to help you choose:

| | **Waylay** | **NapCatQQ** | **LLOneBot** | **Lagrange.Core** |
|---|---|---|---|---|
| **Language** | JavaScript | TypeScript | TypeScript | C# |
| **Source size** | ~4,000 lines / 13 files | ~3 MB / 832 files | ~1.7 MB / 529 files | ~1.4 MB / 1,027 files |
| **Runtime deps** | 1 (`ws`) | ~30 npm packages | 23 npm packages | 6 NuGet packages |
| **node_modules** | 208 KB | ~100+ MB | ~80+ MB | N/A (.NET) |
| **Approach** | Direct wrapper.node loading | process.dlopen wrapper.node | PMHQ memory injection + WebSocket | Protocol reimplementation |
| **Requires QQ** | Yes | Yes | Yes (+ PMHQ) | No |
| **Status** | Active | Active | Active | Archived (2025) |

> Each project has its own design philosophy. NapCatQQ is feature-rich with a mature ecosystem; LLOneBot (LuckyLilliaBot) supports multiple protocol adapters; Lagrange.Core needs no QQ client. Waylay focuses on minimalism, suitable for resource-constrained or simplicity-oriented deployments.

### Query Latency Reference (Waylay vs LLOneBot, 10-round avg)

| Action | Waylay | LLOneBot | Note |
|--------|--------|----------|------|
| `get_login_info` | 0.7ms | 6.3ms | |
| `get_friend_list` | 1.0ms | 47.9ms | |
| `get_group_list` | 0.8ms | 27.3ms | |
| `get_group_info` | 0.6ms | 28.4ms | |
| `get_group_member_list` | 1.0ms | 10.2ms | |
| `get_group_member_info` | 0.5ms | 12.0ms | |
| `send_group_msg` | 403ms | 457ms | QQ server bound |

> Waylay's query speed advantage comes from its event-driven in-memory cache design. Message sending latency is comparable — both are bounded by QQ server network round-trip.

### Architecture Overview

```
NapCatQQ:
  Bot Framework ←→ NapCat-OneBot ←→ NapCat-Core ←→ wrapper.node ←→ QQ Server

LLOneBot:
  Bot Framework ←→ LLBot ←→ PMHQ (memory injection) ←→ QQNT ←→ QQ Server

Waylay:
  Bot Framework ←→ Waylay ←→ wrapper.node ←→ QQ Server
```

## OneBot v11 Protocol

### Connection Modes

- **Forward WebSocket** — Bot framework connects to `ws://host:3001/`
- **Reverse WebSocket** — Waylay connects to framework (e.g., `ws://host:2536/OneBotv11`)

### Supported Actions

<details>
<summary>Click to expand full list</summary>

#### Core

| Action | Description |
|--------|-------------|
| `get_login_info` | Get login info |
| `get_version_info` | Get version info |
| `get_status` | Get running status |

#### Messages

| Action | Description |
|--------|-------------|
| `send_msg` | Send message (auto-detect private/group) |
| `send_group_msg` | Send group message |
| `send_private_msg` | Send private message |
| `delete_msg` | Recall message |
| `get_msg` | Get message details |
| `send_group_forward_msg` | Send group forward message (native combined card) |
| `send_private_forward_msg` | Send private forward message (native combined card) |
| `get_forward_msg` | Get forward message content |

#### Friends / Users

| Action | Description |
|--------|-------------|
| `get_friend_list` | Get friend list |
| `get_stranger_info` | Get stranger info |
| `send_like` | Send profile like |
| `set_friend_add_request` | Handle friend request |

#### Groups

| Action | Description |
|--------|-------------|
| `get_group_list` | Get group list |
| `get_group_info` | Get group info |
| `get_group_member_list` | Get group member list |
| `get_group_member_info` | Get group member info |
| `set_group_ban` | Ban group member |
| `set_group_whole_ban` | Whole group ban |
| `set_group_kick` | Kick member |
| `set_group_admin` | Set/unset admin |
| `set_group_card` | Set group card |
| `set_group_name` | Set group name |
| `set_group_leave` | Leave group |
| `set_group_add_request` | Handle group request |
| `group_poke` | Group poke |

#### Group Files

| Action | Description |
|--------|-------------|
| `get_group_file_system_info` | Get group file system info |
| `get_group_root_files` | List root directory files |
| `get_group_files_by_folder` | List files in subfolder |
| `upload_group_file` | Upload group file |
| `move_group_file` | Move group file to folder |
| `delete_group_file` | Delete group file |
| `create_group_file_folder` | Create group folder |
| `delete_group_folder` | Delete group folder |

#### Media

| Action | Description |
|--------|-------------|
| `get_image` | Get image |
| `get_record` | Get voice record |
| `can_send_image` | Check image capability |
| `can_send_record` | Check voice capability |

</details>

### Supported Events

| Type | Event | Description |
|------|-------|-------------|
| **Message** | `message.group` | Group message |
| | `message.private` | Private message |
| **Notice** | `notice.group_recall` | Group message recall |
| | `notice.friend_recall` | Friend message recall |
| | `notice.group_increase` | Member joined group |
| | `notice.group_decrease` | Member left/kicked |
| | `notice.group_ban` | Group ban |
| | `notice.group_admin` | Admin change |
| | `notice.group_upload` | Group file upload |
| | `notice.friend_add` | Friend added |
| | `notice.notify.poke` | Poke |
| | `notice.notify.lucky_king` | Lucky king |
| | `notice.notify.honor` | Group honor change |
| **Request** | `request.friend` | Friend request |
| | `request.group.add` | Group join request |
| | `request.group.invite` | Group invite |
| **Meta** | `meta_event.lifecycle` | Lifecycle |
| | `meta_event.heartbeat` | Heartbeat |

### Supported Message Segments

| Type | Recv | Send | Description |
|------|:----:|:----:|-------------|
| `text` | ✅ | ✅ | Plain text |
| `at` | ✅ | ✅ | Mention (including @all) |
| `face` | ✅ | ✅ | QQ emoji |
| `image` | ✅ | ✅ | Image (base64/URL/local path) |
| `reply` | ✅ | ✅ | Reply |
| `record` | ✅ | ✅ | Voice |
| `video` | ✅ | ✅ | Video |
| `file` | ✅ | ✅ | File |
| `json` | ✅ | ✅ | JSON card |
| `forward` | ✅ | ✅ | Forward message |
| `dice` | ✅ | ✅ | Dice |
| `rps` | ✅ | ✅ | Rock-paper-scissors |
| `shake` | ✅ | — | Shake/poke |
| `mface` | ✅ | — | Market face (sticker) |
| `markdown` | ✅ | — | Markdown |
| `music` | — | ✅ | Music share (`qq` / `163` / `kugou` / `migu` / `kuwo` / `custom` via `MUSIC_SIGN_URL`; QQ rejects unsigned music Ark cards) |

## OneBot v12 Support

OneBot v12 is off by default. Keep your existing v11 or Milky settings and set `ONEBOT12_WS_PORT` to enable forward WebSocket and HTTP on the same instance. This example runs protocol mode with a local signing service.

```bash
SIGN_API_URL=http://127.0.0.1:8089 \
ONEBOT12_WS_HOST=127.0.0.1 \
ONEBOT12_WS_PORT=3002 \
ONEBOT12_TOKEN=your_token \
node src/index.js --mode=protocol
```

- **Forward WS and HTTP** — Connect to `ws://127.0.0.1:3002/` or send a `POST` request to `http://127.0.0.1:3002/` with `Authorization: Bearer your_token`. Replace `your_token` with your own secret. The same port serves the `/file/` media proxy.
- **Reverse WS** — Set `ONEBOT12_WS_REVERSE_URLS='["ws://127.0.0.1:2537/OneBotv12"]'` to connect to your framework. Reverse-only connections need no listening port. See [handshake headers and authentication](docs/onebot12.md#快速开始).
- **Docker Compose** — Port 3002 is unpublished by default. For host access, add `"127.0.0.1:3002:3002"` under `ports` and keep the default bind address of `0.0.0.0` inside the container.

Supports `send_message`, `delete_message`, `get_self_info`, `get_user_info`, `get_friend_list`, `get_group_*`, `set_group_name`, `leave_group`, plus message / notice / request events and `meta.connect` / `meta.heartbeat` / `meta.status_update`. Also supports HTTP polling and `qq.`-prefixed extension actions (member card, admin, mute, kick, nudge, like). Guild and channel support includes messages, recalls, and queries. Protocol mode returns `34001` for channel operations. See [docs/onebot12.md](docs/onebot12.md) for the full mapping.

## Milky Protocol

Set `MILKY_HTTP_PORT` to enable the adapter. The supplied Compose file uses port `8082`. With `MILKY_TOKEN` configured, include an `Authorization: Bearer <token>` header when connecting.

| Transport | Endpoint |
|---|---|
| HTTP actions | `POST /api/:action` |
| Server-sent events | `GET /event` |
| WebSocket events | `ws://host:port/event` |
| Webhook events | URLs configured in `MILKY_WEBHOOK_URLS` |

## Acknowledgements

Waylay is inspired by and grateful to the following projects:

- [NapCatQQ](https://github.com/NapNeko/NapCatQQ) — Feature-rich NTQQ framework
- [LLOneBot](https://github.com/LLOneBot/LLOneBot) — Multi-protocol QQ Bot solution
- [Lagrange.Core](https://github.com/LagrangeDev/Lagrange.Core) — Elegant C# protocol implementation
- [OneBot v11](https://github.com/botuniverse/onebot-11) — Unified Bot protocol standard
- [OneBot v12](docs/onebot12.md) — Supported actions, events and message segments (Chinese)

## License

[Apache License 2.0](LICENSE) — Free to use, attribution required.

Copyright 2026 Micuks
