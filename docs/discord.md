# Discord Outbound Adapter (`discord`)

The `discord` adapter provides pure outbound Discord REST API v10 and Webhook delivery through `orca-im-bridge` and its MCP tools (`im_send_message`, `im_list_chats`, `im_bridge_status`).

It **intentionally never connects to the Discord Gateway WebSocket**, so it can run safely alongside native Discord Gateway integrations without competing for sessions or generating duplicate replies.

## Delivery Modes

| Mode | Credentials | Multi-Channel Push | Startup Verification |
| --- | --- | --- | --- |
| **Bot Token REST** | `botToken` | Push to any channel snowflake the Bot has access to (`POST /channels/{channelId}/messages`) | `GET /users/@me` (non-fatal degradation on transient network failure) |
| **Channel Webhooks** | `webhooks` (`{ "<channelId>": "https://discord.com/api/webhooks/..." }`) | Push to mapped channels (`POST <webhook_url>?wait=true`) | None required |
| **Hybrid** | Both `botToken` and `webhooks` | Uses mapped Webhook when present for `chat_id`, otherwise falls back to Bot REST | `GET /users/@me` |

## Key Capabilities

- **Dual-Constraint Smart Chunking (`src/adapters/discord/chunker.ts`)**:
  - **Character ceiling**: Strictly enforces `maxMessageChars` (default `1950`, configurable `500..2000`, counted in Unicode code points under Discord's 2,000-character limit).
  - **Embed ceiling**: Strictly enforces `maxEmbedsPerMessage` (default `5`, configurable `1..10`) to stay within Discord's 5-embed-per-message expansion cap.
  - Accurately counts non-suppressed `http(s)://` links (bare URLs and `[label](https://...)`) while counting `<https://...>`, `[label](<https://...>)`, inline code spans, and fenced code blocks as `0` embeds.
  - Automatically splits dense single lines (e.g. 6+ preview links joined by ` · `) at clean separator boundaries without losing links.
  - Preserves native Discord Markdown (`#`, `**`, `>`, `[label](<url>)`, `[preview](url)`), keeps headings anchored to their content, never tears `[label](url)` links, closes/reopens fenced code blocks across chunks, and omits noisy `[1/N]` prefixes by default (`addPartPrefix: false`).
- **Rate-Limit & Retry Hygiene**: Automatically backs off on HTTP `429 Too Many Requests` using Discord's `retry_after` JSON field or `Retry-After` header, retries transient `5xx`/network errors up to `maxRetries`, and spaces multi-chunk sends by `chunkDelayMs` (default `350` ms).
- **Attachment Upload (`media_path`)**: Uploads images or files via `multipart/form-data` (`payload_json` + `files[0]`) in both Bot REST and Webhook modes.
- **Cold-Start Channel Registration & Allowlist**: Pre-registers `channels` / `knownChats` and `defaultChatId` in `ChatStore` on startup for `im_list_chats(adapter="discord")`. Optional `allowedChannels` enforces a fail-closed channel allowlist; when omitted, Bot REST accepts any valid 17–20 digit Discord snowflake.
- **Optional Outbound CONNECT Proxy**: Supports `outboundProxyUrl` (same HTTP/HTTPS CONNECT tunnel implementation as `wecom-app`). When omitted, respects direct networking or system transparent proxies.
- **Zero-Leak Redaction**: `botToken`, Webhook token path segments (`/webhooks/<id>/<token>`), and proxy credentials are scrubbed from all errors, structured logs, and `im_bridge_status` details.
- **Long Multi-Chunk Send Timeout**: `HttpBridgeClient` uses a dedicated `sendTimeoutMs` (default `90_000` ms, configurable via `control.sendTimeoutMs` / `BRIDGE_CONTROL_SEND_TIMEOUT_MS`) for `/v1/messages/send` and `/v1/messages/reply` while keeping `/health`, `/v1/status`, and `/v1/chats` at the fast `15_000` ms timeout.

## Configuration

### Option A: Bot Token REST Mode (Recommended for Multi-Channel Push)

```json
{
  "defaultAdapter": "wecom-app",
  "control": {
    "host": "127.0.0.1",
    "port": 14190,
    "token": "replace-with-strong-random-control-token",
    "sendTimeoutMs": 90000
  },
  "adapters": {
    "discord": {
      "enabled": true,
      "botToken": "replace-with-your-discord-bot-token",
      "defaultChatId": "123456789012345678",
      "defaultChatLabel": "Daily Digest",
      "channels": {
        "123456789012345678": "Daily Digest",
        "234567890123456789": "Build Alerts"
      },
      "allowedChannels": [
        "123456789012345678",
        "234567890123456789"
      ],
      "maxMessageChars": 1950,
      "maxEmbedsPerMessage": 5,
      "addPartPrefix": false,
      "chunkDelayMs": 350,
      "maxRetries": 4,
      "requestTimeoutMs": 15000
    }
  }
}
```

### Option B: Webhook-Only Mode (No Bot Token Required)

```json
{
  "defaultAdapter": "discord",
  "adapters": {
    "discord": {
      "enabled": true,
      "defaultChatId": "123456789012345678",
      "channels": {
        "123456789012345678": "Daily Digest"
      },
      "webhooks": {
        "123456789012345678": "https://discord.com/api/webhooks/123456789012345678/replace-with-webhook-token"
      }
    }
  }
}
```

### Environment Variable Overrides

- `DISCORD_BOT_TOKEN`
- `DISCORD_WEBHOOKS_JSON` (JSON object mapping `channelId` to Webhook URL)
- `DISCORD_DEFAULT_CHAT_ID` / `DISCORD_DEFAULT_CHAT_LABEL`
- `DISCORD_CHANNELS_JSON` (JSON object mapping `channelId` to label)
- `DISCORD_ALLOWED_CHANNELS` (comma-separated channel IDs; fail-closed when set)
- `DISCORD_OUTBOUND_PROXY_URL`
- `DISCORD_API_BASE_URL` (default `https://discord.com/api/v10`)
- `DISCORD_MAX_MESSAGE_CHARS` (`500..2000`, default `1950`)
- `DISCORD_MAX_EMBEDS_PER_MESSAGE` (`1..10`, default `5`)
- `DISCORD_ADD_PART_PREFIX` (`true` / `false`, default `false`)
- `DISCORD_CHUNK_DELAY_MS` (default `350`)
- `DISCORD_MAX_RETRIES` (default `4`)
- `DISCORD_REQUEST_TIMEOUT_MS` (default `15000`)
- `BRIDGE_CONTROL_SEND_TIMEOUT_MS` (default `90000`)

## MCP Usage Examples

List pre-registered Discord channels:

```json
{
  "adapter": "discord"
}
```

Send a long Markdown report to `defaultChatId` (returns `chunkCount`, `providerMessageId`, and `providerMessageIds`):

```json
{
  "adapter": "discord",
  "text": "# Daily Report\n\n[Model](<https://example.com/model>) · [Preview](https://cdn.example.com/1.webp)"
}
```

Send an image or file attachment to a specific channel:

```json
{
  "adapter": "discord",
  "chat_id": "234567890123456789",
  "text": "Summary chart",
  "media_path": "/path/to/chart.png",
  "media_type": "image"
}
```
