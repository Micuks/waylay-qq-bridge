# OneBot v12 支持（基础收发）

Waylay 在原有 OneBot v11 / Milky 之外，提供一个 OneBot v12（OneBot 12 标准候选）适配器。
它复用 v11 的 NTQQ 内核与事件翻译器，只在协议层做重写：**v12 请求 → v11 动作 → NTQQ**，**NTQQ 事件 → v11 事件 → v12 事件**。
v12 关闭时没有任何代码路径被激活；v11 与 v12 同时开启时共用同一条发送管线与媒体代理。

本适配器覆盖基础收发：连接、鉴权、消息事件、通知/请求事件、元事件、消息发送与撤回、常用查询，以及 HTTP 轮询（`get_latest_events`）、`qq.` 扩展动作和 QQ 频道（Guild / Channel）收发与查询。

## 快速开始

```bash
WAYLAY_MODE=protocol \
SIGN_API_URL=http://127.0.0.1:8089 \
ONEBOT12_WS_PORT=3002 \
ONEBOT12_WS_REVERSE_URLS='["ws://127.0.0.1:2537/OneBotv12"]' \
ONEBOT12_TOKEN=your_token \
node src/index.js --mode=protocol
```

- 正向 WebSocket：`ws://host:3002/`（同端口提供 `/file/` 媒体代理与 HTTP 动作接口）
- 反向 WebSocket：Waylay 主动连接应用端，带 `X-Self-ID`、`X-Client-Role: Universal`、`Sec-WebSocket-Protocol: 12.waylay`、`Authorization: Bearer <token>`；应用端不回显 `12.waylay` 子协议时会退化为普通握手重连并打印告警
- HTTP：`POST http://host:<ws_port 或 http_port>/`，请求体为 `{ action, params, echo }`；也支持 `POST /<action>` 直接以参数为请求体

鉴权：`Authorization: Bearer <token>`，或 `?access_token=<token>`（与 v12 规范一致）。正向 WS 在握手阶段直接返回 HTTP 401，不会先建立连接再关闭。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ONEBOT12_WS_PORT` | `0` | 正向 WS 端口（0 = 禁用） |
| `ONEBOT12_WS_HOST` | `ONEBOT_WS_HOST` 或 `0.0.0.0` | 正向 WS 监听地址 |
| `ONEBOT12_WS_REVERSE_URLS` | `[]` | 反向 WS URL 列表（JSON 数组） |
| `ONEBOT12_TOKEN` | — | 鉴权 Token |
| `ONEBOT12_HTTP_PORT` | `0` | 独立 HTTP API 端口（0 = 不单独监听，仅用正向 WS 端口） |
| `ONEBOT12_HTTP_HOST` | `ONEBOT12_WS_HOST` | HTTP API 监听地址 |
| `ONEBOT12_HEARTBEAT_INTERVAL_MS` | `30000` | 心跳间隔（毫秒） |
| `ONEBOT12_EVENT_BUFFER_SIZE` | `1000` | `get_latest_events` 事件缓冲区条数（0 = 不限） |

命令行参数：`--onebot12-ws-port`、`--onebot12-ws-host`、`--onebot12-ws-reverse`、`--onebot12-token`、`--onebot12-http-port`、`--onebot12-http-host`。

Docker Compose 默认不映射 3002；启用正向 WS 时请自行在 `ports` 中加入 `- "3002:3002"`，避免宿主机端口被无条件占用。

## 动作

响应统一为 `{ status, retcode, data, message, echo }`，`echo` 原样返回。
返回码沿用 OneBot 12 规范：`0` 成功、`10001` 请求无效、`10002` 不支持的动作、`10003` 参数缺失/类型错误、`10004` 不支持的参数、`10005` 不支持的消息段、`10006` 消息段参数错误、`10007` 不支持的消息段参数、`20002` 内部错误。

| 动作 | 参数 | 说明 |
| --- | --- | --- |
| `get_version` | — | `{ impl, version, onebot_version: "12" }` |
| `get_status` | — | `{ good, bots: [{ self, online }] }` |
| `get_latest_events` | `limit`, `timeout` | 从事件缓冲区取事件（HTTP 轮询用） |
| `get_self_info` | — | 机器人自身信息 |
| `get_user_info` | `user_id` | 好友或陌生人信息 |
| `get_friend_list` | — | 好友列表 |
| `get_group_info` | `group_id` | 群信息 |
| `get_group_list` | — | 群列表 |
| `get_group_member_info` | `group_id`, `user_id`, `no_cache` | 群成员信息 |
| `get_group_member_list` | `group_id` | 群成员列表 |
| `set_group_name` | `group_id`, `group_name` | 设置群名 |
| `leave_group` | `group_id` | 退群；`is_dismiss=true` 返回 `10004`（内核无解散群能力，暂不支持） |
| `send_message` | `detail_type`, `group_id`/`user_id`/`guild_id`+`channel_id`, `message` | `detail_type` 支持 `group`、`private`、`channel`；频道消息被平台明确拒绝时返回 `34000`，异步媒体上传仍等 `onAddSendMsg` |
| `delete_message` | `message_id` | 撤回（含频道消息）；无法定位消息时返回 `35000`，平台拒绝时返回 `34000` |
| `get_guild_list` | — | 群组（Guild）列表 |
| `get_guild_info` | `guild_id` | 群组信息 |
| `set_guild_name` | `guild_id`, `guild_name` | 设置群组名称 |
| `get_guild_member_list` | `guild_id` | 群组成员列表；每页 200 人，最多 100 页，超出时结果可能不完整 |
| `get_guild_member_info` | `guild_id`, `user_id` | 群组成员信息；分页被上限截断且未找到时返回 `34000` 并说明结果不完整 |
| `leave_guild` | `guild_id` | 退出群组；离线时返回 `34000` |
| `get_channel_list` | `guild_id`, `joined_only` | 频道列表 |
| `get_channel_info` | `guild_id`, `channel_id` | 频道信息 |
| `set_channel_name` | `guild_id`, `channel_id`, `channel_name` | 设置频道名称 |
| `get_channel_member_list` | `guild_id`, `channel_id` | 频道成员列表 |
| `get_channel_member_info` | `guild_id`, `channel_id`, `user_id` | 频道成员信息 |
| `leave_channel` | `guild_id`, `channel_id` | 退出频道 |

## QQ 扩展动作

OneBot 12 核心动作之外，QQ 专有能力以 `qq.` 前缀扩展。带前缀与不带前缀两种写法都接受（`qq.set_group_member_mute` ≡ `set_group_member_mute`）。
参数非法（缺参、类型错误、非整数时长等）统一返回 `10003`；平台拒绝返回 `34000`；未实现的扩展动作明确报错，不返回成功空数据。

| 动作 | 参数 | 说明 |
| --- | --- | --- |
| `qq.set_group_member_card` | `group_id`, `user_id`, `card` | 设置群名片；`card` 必填（空字符串表示清空），平台拒绝返回 `34000` |
| `qq.set_group_member_admin` | `group_id`, `user_id`, `enable` | 设置/取消管理员；`enable` 必须为布尔，平台拒绝返回 `34000` |
| `qq.set_group_member_mute` | `group_id`, `user_id`, `duration` | 单人禁言，秒；`duration` 必填且为非负整数（0 表示解除），平台拒绝返回 `34000` |
| `qq.set_group_whole_mute` | `group_id`, `duration` | 全员禁言；`duration` 必填且为非负整数，`> 0` 开启、0 关闭，平台拒绝返回 `34000` |
| `qq.kick_group_member` | `group_id`, `user_id`, `reject_add_request` | 踢人；`reject_add_request` 必须是布尔，平台拒绝返回 `34000` |
| `qq.send_nudge` | `user_id`, `group_id?`, `target_id?` | 戳一戳；带 `group_id` 走群戳，否则好友戳 |
| `qq.get_group_msg_history` | — | 暂不支持，返回 `10002`（v11 侧为空桩，不假装成功） |
| `qq.send_like` | `user_id`, `times` | 点赞；`times` 为正整数（默认 10，上限 20），平台拒绝返回 `34000` |

## 事件

公共字段：`id`（UUID）、`time`（Unix 秒）、`type`、`detail_type`、`sub_type`、`self: { platform: "qq", user_id }`。
所有 ID 均为字符串，符合 v12 规范。

### 消息事件

`type: "message"`，`detail_type` 为 `group` / `private`，附带 `message_id`、`message`、`alt_message`、`user_id`、`group_id`（群聊）。
另附扩展字段：`qq.sender`（`user_id` / `user_name` / `user_displayname` / `role`）、`qq.chat_type`（`friend` / `temp` / `group`）。

### 频道消息事件

`type: "message"`，`detail_type: "channel"`，附带 `guild_id`、`channel_id`、`message_id`、`message`、`alt_message`、`user_id`。
频道消息由适配器直接从内核 `chatType=3` 的消息构造（v11 翻译器只处理私聊/群聊），`user_id` 为频道内的 `tinyId`，19 位 ID 一律按字符串保留，不经 `Number` 转换。
回复段里的 `message_id` 会映射成与事件相同的短 ID，客户端可以直接拿事件里的 `message_id` 回发。

### 通知事件

| v11 通知 | v12 detail_type | sub_type |
| --- | --- | --- |
| `group_recall` | `group_message_delete` | — |
| `friend_recall` | `private_message_delete` | — |
| `group_increase` | `group_member_increase` | `join` / `invite` |
| `group_decrease` | `group_member_decrease` | `leave` / `kick` |
| `group_admin` | `group_admin_change` | `set` / `unset` |
| `group_ban` | `group_ban` | `ban` / `lift_ban` |
| `friend_add` | `friend_increase` | — |
| `group_upload` | `qq.group_file_upload` | — |
| `notify.poke` | `qq.nudge` | `poke` |
| `notify.lucky_king` | `qq.lucky_king` | — |
| `notify.honor` | `qq.group_honor` | — |
| 频道消息撤回（chatType=3） | `channel_message_delete` | — |

### 请求事件

`type: "request"`，`detail_type` 为 `friend` / `group`，`sub_type` 为 `add` / `invite`，附 `comment` 与 `qq.flag`。

### 元事件

- `meta.connect`：连接建立后第一个事件，带 `version`，**不含 `self`**
- `meta.heartbeat`：按 `ONEBOT12_HEARTBEAT_INTERVAL_MS` 推送
- `meta.status_update`：连接建立时与登录完成后推送 `{ good, bots: [{ self, online }] }`

## 动作请求的 `self`

单账号连接下 `self` 可以缺省；一旦指定，必须是当前登录账号。`self.platform` 非 `qq` 或 `self.user_id` 与当前账号不一致时返回 `10102 Unknown Self`，不会用当前账号代替发送。元动作（`get_version` / `get_status`）忽略 `self`。

## HTTP 通信方式

- `POST /`：请求体 `{ "action": "...", "params": {...}, "echo": "..." }`，响应为动作响应。
- `POST /<action>`：请求体直接是 `params`，动作名取自路径（`POST /get_version`）。
- `Content-Type` 必须是 `application/json`（可带 charset）；其它类型（含 `application/msgpack`）返回 415。
- 鉴权与 WS 相同：`Authorization: Bearer <token>` 或 `?access_token=<token>`，失败返回 HTTP 401。
- 请求体非法 JSON：读完请求体后返回 HTTP 200 + `retcode: 10001`；超过 8 MiB 返回 413。
- 非 `POST` / `GET /file/` 的请求返回 405，不提供匿名状态入口。
- `get_latest_events`：仅支持 HTTP 轮询（WS 上调用返回 `10002`）；`limit` 为非负整数（0 = 取全部）；`timeout` 为非负整数，单位是**秒**，`timeout > 0` 时最多等待该秒数等首条事件；缓冲区由 `ONEBOT12_EVENT_BUFFER_SIZE` 控制（0 = 不限）。客户端断开时对应的等待者会被清理，事件留在缓冲区给下一次轮询。
- WS 连接会实时推送事件，同时事件也会进入缓冲区，供 HTTP 轮询读取。

## 频道（Guild / Channel）能力边界

频道消息收发走 `msgService` + `peer { chatType: 3, peerUid: <channel_id>, guildId }`，与群聊共用同一条发送管线，因此：

- 频道消息收发与查询都依赖 NTQQ 的 `GuildService`。**纯协议模式（`WAYLAY_MODE=protocol`）没有 GuildService，也没有 `chatType=3` 的收发路由**（直接发送会退化成好友消息），因此 `detail_type: "channel"` 的发送、频道消息撤回与所有频道查询都会返回 `retcode: 34001` 并说明缺失项，而不是发错地方或返回空列表；
- `desktop` / `standalone` 模式下会做方法探测（`getGuildList` / `getChannelList` / `getGuildMemberList` / `getChannelMemberList` / `setGuildName` / `setChannelName` / `quitGuild` / `quitChannel` 等），内核提供哪个就用哪个，未提供则同样返回 `34001`；
- 内核返回 `{ result: 非 0, errMsg }` 视为平台拒绝，返回 `34000` 并带上 `errMsg`，不会当成成功的空列表；
- 群组成员列表按 `hasMore` 分页拉取（每页 200，最多 100 页）；查不到成员或频道时返回 `35000`，不再返回空名字的成功结果；
- 频道查询会在每次内核调用后复核 `session epoch`，账号切换或会话重置后旧请求直接作废（`34000`），不会把新账号的数据回给旧请求；
- 频道成员增减、频道新建/删除这类通知依赖内核的 Guild 监听事件，当前未接线，因此不会推送。

## 消息段

| v12 消息段 | 收 | 发 | 说明 |
| --- | --- | --- | --- |
| `text` | ✅ | ✅ | `data.text` |
| `mention` | ✅ | ✅ | `data.user_id`，附带 `qq.name` |
| `mention_all` | ✅ | ✅ | — |
| `image` | ✅ | ✅ | `data.file_id`（优先媒体代理 URL），扩展 `qq.file` / `qq.url` / `qq.file_size` |
| `voice` | ✅ | ✅ | `data.file_id` |
| `audio` | — | ✅ | 按语音发送 |
| `video` | ✅ | ✅ | `data.file_id` |
| `file` | ✅ | ✅ | `data.file_id` 优先给可解析的路径 / URL（`fileUuid` 无法回发），扩展 `qq.file`（文件名） |
| `reply` | ✅ | ✅ | `data.message_id` |
| `location` | — | — | 暂不支持（返回 10005） |
| `qq.face` | ✅ | ✅ | `data.id` |
| `qq.mface` | ✅ | ❌ | 接收可解析；发送返回 `10005`（v11 发送管线无法构造） |
| `qq.dice` / `qq.rps` | ✅ | ✅ | `data.result` |
| `qq.light_app` | ✅ | ✅ | `data.json_payload`（JSON 卡片） |
| `qq.markdown` | ✅ | ❌ | 接收可解析；发送返回 `10005` |
| `qq.node` | ✅ | ❌ | 接收可解析；发送返回 `10005`（转发请走后续独立能力） |
| `qq.music` | — | ✅ | 需配置 `MUSIC_SIGN_URL` |
| `qq.shake` | ✅ | ❌ | 接收可解析；发送返回 `10005` |

`message` 字段可以是消息段数组、单个消息段，或纯字符串（按单个 `text` 段处理）。
`file_id` 回传时可直接使用事件里给出的值（图片/语音/视频/文件均会给出可解析的 URL 或文件名）。

## 双开与兼容性

- **媒体代理归属**：媒体代理基址由第一个声明它的适配器设置。v11 已启用时 v12 不再改写，因此只开 v11 反向 WS 的用户不会看到图片地址被换成 v12 端口。
- **媒体下载只触发一次**：v12 的翻译器在 v11 适配器存在时不重复调用 `downloadRichMedia`，同一张图不会请求两次。
- **平台拒绝不再静默成功**：群写操作（改群名、退群等）会 `await` 内核调用，失败时返回 `34000` 而不是先回 `ok`；也不会留下未处理的 Promise rejection 把进程带崩。
- **同 peer 发送串行化**：`sendMessage` 按 `chatType:peerUid` 串行执行，避免 v11 / v12 并发发送时互相取走对方的 `onAddSendMsg`，导致返回错误 msgId、撤回错消息。
- v12 关闭时（`ONEBOT12_WS_PORT=0`、`ONEBOT12_HTTP_PORT=0` 且无反向 URL）适配器不会被实例化，现有行为完全不变。

## 后续（不在本次范围）

- 频道成员增减、频道新建/删除通知
- `upload_file`、MessagePack、Webhook 推送
