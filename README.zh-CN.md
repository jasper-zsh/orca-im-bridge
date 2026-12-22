# orca-im-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

可扩展的 IM 桥接器（**MCP + Webhook**），用于将 Orca 暂未原生支持的即时通讯平台接入 Orca Bot 与 Agent。当前内置适配器：
- **`wecom`**：企业微信智能机器人 WebSocket 长连接模式（无需公网 IP 或域名）。
- **`wecom-app`**：企业微信自建应用 HTTPS 回调 + 服务端 API 模式（原生支持通过企微「微信插件 / 原微工作台」在个人微信内双向收发与无限主动推送，详见 [docs/wecom-app.md](docs/wecom-app.md)）。
- **`discord`**：纯出站 Discord REST API v10 / Webhook 适配器（绝不占用 Discord Gateway 长连接），内置字符上限 + 5 Embed 展开上限双约束智能分片与附件上传（详见 [docs/discord.md](docs/discord.md)）。

## 架构概览

桥接器由两部分组成：长驻后台守护进程（`orca-im-bridge bridge`）以及通过 `127.0.0.1` 与之通信的低 Token 占用 `stdio` MCP Server（`orca-im-bridge mcp`）。

```mermaid
flowchart LR
  IM["企业微信 / 后续 IM 平台"] <-- "WebSocket 长连接 (wss://openws.work.weixin.qq.com)" --> Adapter["WeComAdapter / IMAdapter"]
  Adapter --> Registry["AdapterRegistry"]
  Registry --> Service["BridgeService"]
  Service --> Store["ChatStore (.orca-im-bridge/chats.json)"]
  Service --> Forwarder["WebhookForwarder (HMAC + 重试)"]
  Forwarder -- "POST 扁平 JSON" --> OrcaHook["Orca webhook.call"]
  OrcaBot["Orca Bot / Agent / mcpproxy"] <-- "MCP stdio (4 个工具)" --> Mcp["MCP Server (orca-im-bridge mcp)"]
  Mcp <-- "HTTP 127.0.0.1 + Bearer Token" --> Control["ControlHttpServer"]
  Control --> Service
```

### 核心特性

- **无需公网 IP、域名或手动 AES 加解密**：基于 `@wecom/aibot-node-sdk`，仅凭 `BotID` + `Secret` 建立 WebSocket 长连接。
- **企业微信三层回复降级通道与多分片顺序投递**：
  1. `aibot_respond_msg`（优先通过长连接 `wsClient.replyStream(..., true)` 透传入站 `req_id`，有效期内可继续回复）
  2. `response_url`（单次 HTTP 兼容回退，仅 JSON 明确返回 `errcode: 0` 才成功）
  3. `aibot_send_msg`（通过 `wsClient.sendMessage(chatId, ...)` 回退到缓存的原会话）
  - 当长消息拆分为多个分片时，第 1 片沿用上述三层回复链路发送，后续第 `2..N` 片按顺序通过 `aibot_send_msg` 投递（并在结果中返回 `chunkCount`、`deliveryMethods` 与 `messageIds` 元数据）。
- **企微原生文件和图片**：通过正式 SDK 上传本地附件，再用 WS `replyMedia` 或 `sendMediaMessage` 发送，附件 ACK 成功后才发送说明文字；缺失或不确定的 WS ACK 不会触发自动重发，部分完成的错误会标明已确认部分。ACK 仅代表企微受理，不等于用户端收件。详见[交付与运维说明](docs/wecom-native-delivery.md)。
- **表格安全的 UTF-8 Markdown 自动分片**：自动按 UTF-8 字节长度（默认 `4000` 字节，在企业微信 `4096` 字节上限内留有安全余量，尤其适配每个汉字占 3 字节的中文长报表）切分出站消息。支持小表格整体保留、大表格按行边界切分并自动重复表头与分隔行、代码块围栏自动闭合与重开、防止孤立表头或悬空标题，以及超长单行在有效 UTF-8 字符/字素边界安全切分。
- **可扩展多适配器注册表（`src/adapters/`）**：通过统一的 `IMAdapter` 接口与 `AdapterRegistry`，新增个人微信、飞书、钉钉等适配器时无需修改 Webhook 转发器或 MCP Server。
- **适配 Orca `webhook.call` 的扁平 JSON**：顶层字段包含 `adapter`、`chat_id`、`chat_type`、`sender_id`、`reply_token`、`text`、`message_id`、`subject`，直接支持 Orca 的 `where=`、`pick=` 与 `subject-from=` 过滤。
- **极简 MCP 工具集**：仅暴露 4 个精简工具（`im_send_message`、`im_reply_message`、`im_list_chats`、`im_bridge_status`），尽量降低 Agent 上下文 Token 消耗。
- **Discord 双约束智能分片（`discord`）**：默认纯出站 REST / Webhook 模式，支持 Bot Token 与频道 Webhook 映射，同时约束单条字符上限（默认 `1950`）与可展开 Embed 上限（默认 `5`，精准区分 `[标签](<url>)` 抑制链接与非抑制预览链接），内置 `429 retry_after` 退避重试与多片长文超时保护，详见 [docs/discord.md](docs/discord.md)。

---

## 1. 创建企业微信智能机器人（长连接模式）

1. 登录 **企业微信管理后台** → **应用管理 / 安全与管理 → 智能机器人**。
2. 新建智能机器人，连接方式选择 **API 模式 → 长连接（WebSocket）**。
3. 记录后台生成的 **`BotID`** 与 **`Secret`**。
   - 长连接模式下无需配置公网回调域名、端口或 `EncodingAESKey`。
4. 将机器人拉入目标内部群，或在单聊中直接启用，使其能接收群聊 `@机器人` 与单聊消息。

---

## 2. 安装与构建

需要 **Node.js >= 20**。

```bash
npm install
npm run build
```

---

## 3. 配置与启动 Bridge 守护进程

切勿将真实密钥提交到 Git 仓库（`.env` 与 `config.json` 已加入 `.gitignore`）。可复制 `.env.example` 或 `config.example.json`：

### 方式 A：使用 `config.json`

```bash
cp config.example.json config.json
# 编辑 config.json，填入企业微信 BotID / Secret、Orca Webhook URL 以及本地控制 API Token
```

启动守护进程：

```bash
npm run start:bridge
# 或指定配置文件路径：
node dist/cli.js bridge --config /path/to/config.json
```

### 方式 B：使用环境变量

```bash
export WECOM_BOT_ID="your-wecom-bot-id"
export WECOM_BOT_SECRET="your-wecom-bot-secret"
# 可选的企业微信分片配置（默认 4000 UTF-8 字节上限，分片间隔 150ms）
# export WECOM_MAX_MARKDOWN_BYTES="4000"
# export WECOM_CHUNK_DELAY_MS="150"
export ORCA_WEBHOOK_URL="https://your-orca-webhook-url"
export BRIDGE_CONTROL_HOST="127.0.0.1"
export BRIDGE_CONTROL_PORT="14190"
export BRIDGE_CONTROL_TOKEN="replace-with-local-bearer-token"

npm run start:bridge
```

所有运行日志均以 JSON Lines 格式输出到 `stderr`（不会污染 MCP `stdout`），并自动脱敏包含 `secret` / `token` 的字段。

---

## 4. 对接 Orca `webhook.call` 自动化

1. 在 Orca 中创建由 `webhook.call` 触发的 Bot 自动化任务（可先运行 `orca automations trigger-options --bot <bot-name>` 查看当前版本支持的过滤语法）：

```bash
orca automations create \
  --bot my-assistant \
  --name "WeCom IM Bridge" \
  --on 'webhook.call where=adapter=wecom pick=adapter,chat_type,chat_id,chat_label,sender_id,reply_token,text,message_id subject-from=subject' \
  --prompt "收到 IM 消息回调。请结合提取字段处理用户请求，并调用 MCP 工具 im_reply_message（传入 reply_token，并附带 chat_id 作为兜底）回复。"
```

2. 在 Orca 界面打开该自动化卡片，点击 **Copy URL** 复制 Webhook 地址，填入 `webhooks[].url` 或 `ORCA_WEBHOOK_URL`。

### 推送给 Orca 的 JSON Payload 示例

```json
{
  "event": "im.message",
  "adapter": "wecom",
  "account_id": "your-wecom-bot-id",
  "chat_id": "wrGroupChatId123",
  "chat_type": "group",
  "chat_label": "Engineering Alerts",
  "sender_id": "zhangsan",
  "message_id": "msg_abc123",
  "reply_token": "wecom:550e8400-e29b-41d4-a716-446655440000",
  "text": "@bot 当前发布状态如何？",
  "timestamp": "2026-12-07T11:00:00.000Z",
  "timestamp_ms": 1796641200000,
  "subject": "wecom:wrGroupChatId123"
}
```

若配置了 `signingSecret`，请求头会附带 `X-Orca-IM-Signature: sha256=<hex-hmac-sha256>`。

---

## 5. 接入 MCP Server

MCP 服务以 `stdio` 模式运行（`orca-im-bridge mcp`），通过本地 HTTP 控制接口调用已启动的 bridge 守护进程。

### 直接挂载（Orca / Claude / Antigravity）

```json
{
  "mcpServers": {
    "im-bridge": {
      "command": "node",
      "args": ["/abs/path/to/orca-im-bridge/dist/cli.js", "mcp"],
      "env": {
        "BRIDGE_CONTROL_URL": "http://127.0.0.1:14190",
        "BRIDGE_CONTROL_TOKEN": "replace-with-local-bearer-token"
      }
    }
  }
}
```

### 通过 `mcpproxy` 注册

在 `mcpproxy` 中以 `stdio` 类型添加 upstream server：

- `protocol`: `"stdio"`
- `command`: `"node"`
- `args`: `["/abs/path/to/orca-im-bridge/dist/cli.js", "mcp"]`
- `env`: `{ "BRIDGE_CONTROL_URL": "http://127.0.0.1:14190", "BRIDGE_CONTROL_TOKEN": "replace-with-local-bearer-token" }`

### 暴露的 MCP 工具

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `im_send_message` | 否 | 向指定 `chat_id` 主动发送文本/Markdown/附件消息（支持 `wecom`、`wecom-app`、`discord` 适配器），多分片时返回 `chunkCount` 与 `providerMessageIds`。 |
| `im_reply_message` | 否 | 使用入站事件中的 `reply_token` 回复消息（过期或已用时自动降级为主动发送），或直接使用 `chat_id` 回复。 |
| `im_list_chats` | 是 | 列出预配置与自动发现的会话列表（`chat_id`、`chat_type`、`adapter`、`last_seen_at`、`label`）。 |
| `im_bridge_status` | 是 | 查询桥接器运行状态及各适配器连接健康情况。 |

---

## 6. 扩展新的 IM 适配器（如个人微信）

1. 在 `src/adapters/<platform>/` 下实现 `src/adapters/types.ts` 中的 `IMAdapter` 接口：
   - 生命周期与状态：`start()`、`stop()`、`status()`
   - 入站消息：`onMessage(handler)`（需生成带前缀的 `formatReplyToken('<platform>', token)`）
   - 出站发送：`reply(replyToken, content, options?)` 与 `send(target, content)`
2. 在 `src/config/index.ts` 的 `adapters` 中补充对应配置 Schema。
3. 在 `src/cli.ts` 中将新适配器注册到 `AdapterRegistry`。

完成注册后，Webhook 转发、会话发现存储、本地控制 API 与 MCP 工具均会自动支持新平台。

---

## 开发与验证

```bash
npm run typecheck
npm run build
npm test
```
