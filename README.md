# orca-im-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

Extensible IM bridge (**MCP + Webhook**) connecting IM platforms not natively supported by Orca to Orca Bots and Agents. Supported adapters:
- **`wecom`**: WeCom AI Bot WebSocket long-connection mode (no public IP or domain required).
- **`wecom-app`**: WeCom Self-Built Application HTTPS callback + REST API mode (supports personal WeChat via WeCom's WeChat Plugin / 微工作台; see [docs/wecom-app.md](docs/wecom-app.md)).
- **`discord`**: Pure outbound Discord REST API v10 & Webhook adapter with dual character/embed-cap smart chunking and attachment uploads (never opens Discord Gateway WebSocket; see [docs/discord.md](docs/discord.md)).

## Architecture

The bridge runs as a lightweight daemon (`orca-im-bridge bridge`) paired with a low-token-footprint `stdio` MCP server (`orca-im-bridge mcp`) that talks to the daemon over `127.0.0.1`.

```mermaid
flowchart LR
  IM["WeCom / Future IM Platforms"] <-- "WebSocket Long Connection (wss://openws.work.weixin.qq.com)" --> Adapter["WeComAdapter / IMAdapter"]
  Adapter --> Registry["AdapterRegistry"]
  Registry --> Service["BridgeService"]
  Service --> Store["ChatStore (.orca-im-bridge/chats.json)"]
  Service --> Forwarder["WebhookForwarder (HMAC + Retries)"]
  Forwarder -- "POST JSON (flat payload)" --> OrcaHook["Orca webhook.call"]
  OrcaBot["Orca Bot / Agent / mcpproxy"] <-- "MCP stdio (4 tools)" --> Mcp["MCP Server (orca-im-bridge mcp)"]
  Mcp <-- "HTTP 127.0.0.1 + Bearer Token" --> Control["ControlHttpServer"]
  Control --> Service
```

### Key Design Choices

- **No public IP, domain, or manual AES decryption**: Uses `@wecom/aibot-node-sdk` (`BotID` + `Secret` over WebSocket long-connection mode).
- **3-tier WeCom reply fallback & multi-chunk delivery**:
  1. `aibot_respond_msg` (`wsClient.replyStream(..., true)` using the inbound `req_id`, reusable within its TTL)
  2. `response_url` (single-use HTTP compatibility fallback; succeeds only with JSON `errcode: 0`)
  3. `aibot_send_msg` (`wsClient.sendMessage(chatId, ...)` proactive fallback to the cached original chat)
  - When a long message splits into multiple chunks, chunk 1 uses the 3-tier reply chain above and continuation chunks (`2..N`) are sent sequentially via `aibot_send_msg` (preserving order and returning `chunkCount`, `deliveryMethods`, and `messageIds` metadata).
- **Native WeCom files and images**: Uploads local media with the official SDK, then uses contextual `replyMedia` or proactive `sendMediaMessage` over WebSocket. Captions follow only after the attachment ACK. Missing or uncertain WS ACKs fail without automatic resends; partial failures identify confirmed parts. An ACK confirms provider acceptance, not recipient receipt. See [delivery and operations notes](docs/wecom-native-delivery.md).
- **Table-safe UTF-8 Markdown chunking**: Automatically splits outbound Markdown exceeding WeCom's UTF-8 byte ceiling (default `4000` bytes, safely under WeCom's `4096`-byte limit—critical for CJK characters at 3 bytes each). Keeps small tables intact, splits oversized tables strictly at row boundaries while repeating the header + separator row in every continuation chunk, closes/reopens fenced code blocks across chunks, avoids dangling headings/orphan headers, and safely splits oversized single lines on valid UTF-8 grapheme/codepoint boundaries.
- **Adapter Registry (`src/adapters/`)**: Clean `IMAdapter` interface and `AdapterRegistry` allow adding future adapters (e.g., personal WeChat) without touching the webhook forwarder, chat store, or MCP tools.
- **Orca-friendly flat webhook payload**: Top-level JSON fields (`adapter`, `chat_id`, `chat_type`, `sender_id`, `reply_token`, `text`, `message_id`, `subject`) work directly with Orca's `webhook.call` `where=`, `pick=`, and `subject-from=` filters.
- **Minimal MCP token footprint**: Exposes only 4 focused tools (`im_send_message`, `im_reply_message`, `im_list_chats`, `im_bridge_status`).
- **Discord embed-safe smart chunking (`discord`)**: Splits long Markdown reports while enforcing both Discord's 2,000-character limit (`maxMessageChars: 1950`) and 5-embed expansion cap (`maxEmbedsPerMessage: 5`), preserving native Markdown and `<url>` suppression, handling `429 retry_after` backoff, and supporting both Bot Token REST and per-channel Webhooks (`?wait=true`). See [docs/discord.md](docs/discord.md).

---

## 1. Create a WeCom AI Bot (Long-Connection Mode)

1. Open the **WeCom Admin Console** (企业微信管理后台) → **应用管理 / 安全与管理 → 智能机器人** (AI Bot).
2. Create a new AI Bot and choose **API 模式 → 长连接 (WebSocket)** mode.
3. Copy the generated **`BotID`** and **`Secret`**.
   - No callback URL, public IP, domain, or `EncodingAESKey` is required in long-connection mode.
4. Add the bot to target internal groups (or enable direct chats) so users can message it directly or `@bot` in groups.

---

## 2. Install & Build

Requires **Node.js >= 20**.

```bash
npm install
npm run build
```

---

## 3. Configure & Run the Bridge Daemon

Never commit real secrets (`config.json` and `.env` are gitignored). Copy either `.env.example` or `config.example.json`:

### Option A: JSON config (`config.json`)

```bash
cp config.example.json config.json
# Edit config.json with your WeCom BotID/Secret, Orca webhook URL, and local Bearer token
```

```json
{
  "defaultAdapter": "wecom",
  "logLevel": "info",
  "chatStorePath": ".orca-im-bridge/chats.json",
  "control": {
    "host": "127.0.0.1",
    "port": 14190,
    "token": "replace-with-local-bearer-token"
  },
  "adapters": {
    "wecom": {
      "enabled": true,
      "botId": "your-wecom-bot-id",
      "secret": "your-wecom-bot-secret",
      "maxMarkdownBytes": 4000,
      "chunkDelayMs": 150
    }
  },
  "webhooks": [
    {
      "name": "orca-main",
      "url": "https://your-orca-webhook-url",
      "signingSecret": "optional-hmac-secret",
      "signatureHeader": "X-Orca-IM-Signature",
      "timeoutMs": 10000,
      "maxRetries": 3,
      "retryBaseDelayMs": 500
    }
  ],
  "chats": [
    {
      "adapter": "wecom",
      "chatId": "example-group-chat-id",
      "chatType": "group",
      "label": "Engineering Alerts"
    }
  ]
}
```

Start the bridge daemon:

```bash
npm run start:bridge
# or with an explicit path:
node dist/cli.js bridge --config /path/to/config.json
```

### Option B: Environment variables

```bash
export WECOM_BOT_ID="your-wecom-bot-id"
export WECOM_BOT_SECRET="your-wecom-bot-secret"
# Optional WeCom chunking overrides (defaults: 4000 UTF-8 bytes, 150ms delay)
# export WECOM_MAX_MARKDOWN_BYTES="4000"
# export WECOM_CHUNK_DELAY_MS="150"
export ORCA_WEBHOOK_URL="https://your-orca-webhook-url"
export BRIDGE_CONTROL_HOST="127.0.0.1"
export BRIDGE_CONTROL_PORT="14190"
export BRIDGE_CONTROL_TOKEN="replace-with-local-bearer-token"

npm run start:bridge
```

All bridge logs are written as JSON lines to `stderr` with secret/token fields automatically redacted.

---

## 4. Wire the Orca `webhook.call` Automation

1. Create a bot automation in Orca using `--on "webhook.call ..."` (run `orca automations trigger-options --bot <bot-name>` to inspect your Orca version's supported filter flags):

```bash
orca automations create \
  --bot my-assistant \
  --name "WeCom IM Bridge" \
  --on 'webhook.call where=adapter=wecom pick=adapter,chat_type,chat_id,chat_label,sender_id,reply_token,text,message_id subject-from=subject' \
  --prompt "An IM message arrived via webhook. Read the picked fields, handle the request, and reply using MCP tool im_reply_message with reply_token (and chat_id as fallback)."
```

2. Open the newly created automation card in Orca, click **Copy URL**, and place that URL in `webhooks[].url` (or `ORCA_WEBHOOK_URL`).

### Inbound Webhook Payload Shape

Each inbound IM message posts a flat JSON object:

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
  "text": "@bot what is the deploy status?",
  "timestamp": "2026-12-07T11:00:00.000Z",
  "timestamp_ms": 1796641200000,
  "subject": "wecom:wrGroupChatId123"
}
```

If `signingSecret` is configured, the request includes `X-Orca-IM-Signature: sha256=<hex-hmac-sha256>`.

---

## 5. Attach the MCP Server

Start the MCP server in `stdio` mode (`orca-im-bridge mcp`). It communicates with the running bridge daemon over `127.0.0.1` and never writes non-JSON-RPC output to `stdout`.

### Direct MCP Client Config (Orca / Claude / Antigravity)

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

### Via `mcpproxy` (`upstream_servers`)

Register as a `stdio` upstream server in `mcpproxy` using:

- `protocol`: `"stdio"`
- `command`: `"node"`
- `args`: `["/abs/path/to/orca-im-bridge/dist/cli.js", "mcp"]`
- `env`: `{ "BRIDGE_CONTROL_URL": "http://127.0.0.1:14190", "BRIDGE_CONTROL_TOKEN": "replace-with-local-bearer-token" }`

### Exposed MCP Tools

| Tool | Read-Only | Purpose |
| --- | --- | --- |
| `im_send_message` | No | Proactively send a text, markdown, or media message to a `chat_id` on an adapter (`wecom`, `wecom-app`, or `discord`); returns `chunkCount` and `providerMessageIds` for multi-chunk deliveries. |
| `im_reply_message` | No | Reply to an inbound message using its `reply_token` (with automatic `chat_id` fallback). |
| `im_list_chats` | Yes | List configured and recently discovered chats (`chat_id`, `chat_type`, `adapter`, `last_seen_at`, `label`). |
| `im_bridge_status` | Yes | Report bridge uptime, webhook count, and connected adapter health. |

### Local Control HTTP API

When `control.token` (`BRIDGE_CONTROL_TOKEN`) is set, all `/v1/*` routes require `Authorization: Bearer <token>`.

- `GET /health` — liveness probe (`200 { "ok": true }`)
- `GET /v1/status` — bridge & adapter status
- `GET /v1/chats?adapter=&chat_type=&limit=` — list known chats
- `POST /v1/messages/send` — proactive send (`{ adapter?, chat_id, chat_type?, text, format? }`)
- `POST /v1/messages/reply` — contextual reply (`{ adapter?, reply_token?, chat_id?, chat_type?, text, format? }`)

---

## 6. Adding a New IM Adapter (e.g., Personal WeChat)

1. Implement `IMAdapter` from `src/adapters/types.ts` under `src/adapters/<platform>/`:
   - `start()` / `stop()` / `status()`
   - `onMessage(handler)` emitting normalized `InboundMessage` objects with `formatReplyToken('<platform>', token)`
   - `reply(replyToken, content, options?)` and `send(target, content)`
2. Add optional config schema fields under `adapters` in `src/config/index.ts`.
3. Register the adapter instance on `AdapterRegistry` in `src/cli.ts`.

The `WebhookForwarder`, `ChatStore`, `BridgeService`, `ControlHttpServer`, and all 4 MCP tools work automatically with any registered `IMAdapter`.

---

## Development & Verification

```bash
npm run typecheck
npm run build
npm test
```
