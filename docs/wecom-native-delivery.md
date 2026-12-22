# Native file and image delivery with the WeCom AI Bot

The `wecom` adapter uses the official WebSocket long-connection SDK to upload and send native attachments. These notes describe delivery acknowledgements, compatibility fallbacks, and deployment considerations.

## Sending attachments

- `media.type` supports `file` and `image`. `filePath` must identify a readable, nonempty regular file on the machine running the bridge. The SDK upload limit is 100 chunks of 512 KiB (50 MiB); WeCom may impose additional limits for individual media types and returns errors for unsupported uploads.
- The adapter calls `uploadMedia(Buffer, { type, filename })` and requires a nonempty `media_id` before sending. Invalid files, read errors, upload failures, and missing media IDs fail the request before sending the attachment or its caption.
- While the cached inbound request is valid, replies use `replyMedia({ headers: { req_id } }, type, mediaId)`. Expired requests use `sendMediaMessage(originalChatId, type, mediaId)`. The adapter checks expiry again after uploading.
- A cached reply always uses its original chat, including proactive fallback after expiry. An explicit `fallbackTarget` applies only when the reply token is no longer cached. Direct sends use the caller's target chat.
- Attachments require a connected WebSocket. Captions are sent sequentially over WebSocket only after the attachment receives a successful ACK. Long captions follow the existing UTF-8 Markdown chunking rules. Each caption chunk uses the contextual reply while valid, then the original chat if the context expires.

## Text compatibility and acknowledgements

Text-only replies try WebSocket `aibot_respond_msg` first. An explicit negative ACK, an unavailable WebSocket, or an expired contextual request allows the single-use HTTP `response_url` compatibility fallback, followed by proactive WebSocket delivery to the original chat. For long text-only replies, the first chunk uses this fallback chain and continuation chunks use proactive delivery.

HTTP replies succeed only with a successful HTTP status and a JSON object containing numeric `errcode: 0`. Empty responses, HTML, malformed JSON, missing error codes, string `"0"`, nonzero error codes, and non-2xx statuses do not confirm delivery. An unconfirmed HTTP response may still have been accepted by WeCom, so the subsequent text compatibility fallback can produce duplicate text. Attachments never use this HTTP fallback.

The installed SDK resolves sends with a complete ACK frame, rejects negative acknowledgements with the raw frame, and rejects timeouts with an Error. The adapter requires `errcode === 0` and a nonempty ACK `headers.req_id`; contextual replies also require that it match the inbound request ID. An unknown WebSocket outcome fails without a fallback resend.

`ok: true` means all requested operations received successful provider acknowledgements. It does not confirm that the recipient received or opened the attachment. `messageId` and `messageIds` contain ACK request IDs rather than independent recipient message IDs; an attachment and its caption may share a contextual request ID. For attachment requests, `chunkCount` counts the attachment plus caption chunks, and `deliveryMethods` and `messageIds` follow operation order.

## Failure handling and retries

A negative attachment ACK, missing or invalid ACK, or timeout immediately fails the request without retrying through another channel or sending the caption. An uncertain outcome includes `delivery unknown, do not automatically resend`. Confirm the actual delivery state before retrying.

If an attachment is acknowledged but a caption fails, the error reports `partial delivery: attachment ACK confirmed, X/Y caption chunk(s) ACK confirmed`. Do not resend the whole request or its confirmed parts. Verify the missing content and send only what is still needed. The bridge does not persist outbound idempotency records, so a new independent request can send the same attachment again.

The SDK's bounded retries for upload chunks are separate from attachment message sends. SDK diagnostics may contain callback capabilities or media responses. The adapter emits fixed SDK event labels and safe operation errors, preserving numeric error codes while omitting raw SDK messages, arbitrary upstream error text, response bodies, and reply tokens.

## Validation

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The offline regression suite covers file and image replies and proactive sends, captions, invalid local files, upload failures, media IDs, negative and uncertain ACKs, partial caption delivery, disconnections, expiry during upload, original-chat routing, WebSocket-first text replies, and strict HTTP confirmation. MCP-to-control-API integration tests cover attachments and failure propagation. SDK contract tests exercise the installed package's upload serialization and ACK queue with synthetic data and a replaced socket write; they do not connect to WeCom.

## Deployment and rollback

Use Node.js 20 or later. Install dependencies from the lockfile, run the checks above, and build before starting `node dist/cli.js bridge` with your existing configuration. The local media file must be readable by the bridge process. Keep credentials and session data outside source archives and logs. Stop the previous process before starting the replacement: simultaneous connections using the same BotID can disconnect each other.

In an authorized test conversation, verify text, files, images, captions, proactive delivery, and expired replies. Record upload success, send acknowledgement, and recipient confirmation separately.

Retain a complete previous release and its dependencies for rollback. Stop the new process before restoring that release and its configuration. Reply tokens and inbound deduplication state are held in memory and reset on restart; use a new inbound message to obtain fresh context. Rollback cannot recall accepted messages or uploaded media, so do not replay earlier requests to test it. Releases that ignore `content.media` may report success for text while omitting attachments; disable attachment use when reverting to such a release.
