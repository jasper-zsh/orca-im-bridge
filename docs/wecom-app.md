# WeCom Self-Built Application Adapter (`wecom-app`)

The `wecom-app` adapter connects a WeCom (企业微信) self-built application to Orca via standard encrypted HTTP callbacks and the WeCom server API. It works in both the WeCom client and personal WeChat via WeCom's **WeChat Plugin (微信插件 / 微工作台)**.

## Choosing Between `wecom` and `wecom-app`

| Mode | Adapter Name | Transport | Personal WeChat (WeChat Plugin) | Public HTTPS Callback | Fixed Egress IP Whitelist |
|---|---|---|---|---|---|
| WeCom AI Bot | `wecom` | WebSocket long connection | Limited | Not required | Not required |
| WeCom Self-Built App | `wecom-app` | HTTPS callback + REST API | Full bidirectional + unlimited proactive push | Required | Required (direct or via `outboundProxyUrl`) |

Both adapters can run independently or side-by-side in the same `orca-im-bridge` process.

## Key Capabilities

- **Standard WXBizMsgCrypt (`node:crypto`)**: Constant-time SHA-1 verification, AES-256-CBC decryption, 32-byte block PKCS#7 padding validation, and strict `CorpID` + `AgentID` verification.
- **Fast 5-Second Callback Compliance**: Decrypts, deduplicates by `MsgId` (in-memory LRU/TTL), enqueues async webhook forwarding to Orca, and immediately replies `200 OK` with an empty body.
- **Fail-Closed Sender Allowlist**: Empty `allowedUsers` rejects all senders by default; explicitly list authorized WeCom `UserID` values (or `["*"]` to allow all members).
- **WeChat Plugin Plain-Text Rendering**: WeCom's WeChat Plugin does not render `msgtype: "markdown"`. With `renderMode: "wechat-plugin-text"` (default), outbound Markdown is cleanly rendered into readable plain text and chunked safely within WeCom's 2048-byte UTF-8 limit (`maxTextBytes: 2000` by default).
- **Single-Flight `access_token` Management**: Caches tokens for 7200s, refreshes proactively before expiry, deduplicates concurrent refreshes, and automatically retries once on WeCom expired-token error codes (`40001` / `40014` / `42001`).
- **Optional Outbound Proxy (`outboundProxyUrl`)**: Supports routing WeCom API calls through any standard HTTP/HTTPS CONNECT proxy (with optional Basic authentication) when the bridge host does not have a static public IP in WeCom's trusted IP whitelist.
- **Cold-Start Proactive Push via MCP**: Configure `defaultChatId` to automatically pre-register the default recipient in `ChatStore` on startup. Any Orca Bot or scheduled automation can then call `im_send_message(text="...")` without specifying `chat_id`.
- **Media Support**: Supports inbound image download (`media/get` when `mediaDir` is configured) and outbound image/file upload (`media/upload` via `media_path` / `media_type`).

## Configuration

Add `adapters.wecomApp` to your `config.json` (see `config.example.json`):

```json
{
  "defaultAdapter": "wecom-app",
  "adapters": {
    "wecomApp": {
      "enabled": true,
      "corpId": "ww-your-corp-id",
      "agentId": 1000002,
      "secret": "your-app-secret",
      "token": "your-callback-token",
      "encodingAesKey": "43-char-base64-encoding-aes-key",
      "allowedUsers": ["your-userid"],
      "defaultChatId": "your-userid",
      "callback": {
        "listenHost": "127.0.0.1",
        "listenPort": 14191,
        "path": "/wecom-app/<high-entropy-random-path>/callback"
      },
      "outboundProxyUrl": "http://proxy-user:proxy-pass@proxy.example.internal:3128",
      "renderMode": "wechat-plugin-text",
      "maxTextBytes": 2000,
      "chunkDelayMs": 200,
      "mediaDir": ".orca-im-bridge/inbox-media"
    }
  }
}
```

### Environment Variable Overrides

- `WECOM_APP_CORP_ID`
- `WECOM_APP_AGENT_ID`
- `WECOM_APP_SECRET`
- `WECOM_APP_TOKEN`
- `WECOM_APP_ENCODING_AES_KEY`
- `WECOM_APP_ALLOWED_USERS` (comma-separated `UserID` list)
- `WECOM_APP_DEFAULT_CHAT_ID`
- `WECOM_APP_CALLBACK_HOST` / `WECOM_APP_CALLBACK_PORT` / `WECOM_APP_CALLBACK_PATH`
- `WECOM_APP_OUTBOUND_PROXY_URL`
- `WECOM_APP_API_BASE_URL`
- `WECOM_APP_RENDER_MODE` (`wechat-plugin-text` or `markdown`)
- `WECOM_APP_MAX_TEXT_BYTES`
- `WECOM_APP_MEDIA_DIR`

## Reverse Proxy & WeCom Admin Console Setup Order

> **Important**: WeCom requires verifying the **Receive Message Callback URL** before unlocking the **Trusted Enterprise IP** whitelist setting.

1. Create a self-built application in the WeCom Admin Console and record `CorpID`, `AgentId`, `Secret`, and your `UserID`.
2. In **My Enterprise → WeChat Plugin (微信插件)**, enable the plugin and check **"Allow members to receive and reply to messages in WeChat Plugin"**. Do **not** enable **"Always enter homepage in micro-workbench"**.
3. Expose `callback.path` over HTTPS through your own reverse proxy (Nginx, Caddy, Ingress, etc.) forwarding to `callback.listenHost:callback.listenPort`. Restrict the proxy route to your exact high-entropy path and enable rate limiting.
4. Put `corpId`, `agentId`, `secret`, `token`, `encodingAesKey`, `allowedUsers`, and your Orca `webhook.call` URL into a `0600`-permission `config.json` and start `orca-im-bridge bridge`.
5. In the WeCom Admin Console under **Receive Messages → Set API Receive**, enter `https://im.example.com/wecom-app/<random>/callback`, `Token`, and `EncodingAESKey`, then click **Save** to complete `GET echostr` verification.
6. Once verified, configure **Trusted Enterprise IP (企业可信IP)** with the static public IPv4 address used by the bridge (or by your `outboundProxyUrl` egress proxy).
7. Scan the WeChat Plugin QR code in personal WeChat and ensure **"Receive messages in WeCom app only"** is disabled.
