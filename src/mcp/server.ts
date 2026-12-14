import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { BridgeClient } from '../control/client.js';

export interface CreateMcpServerOptions {
  name?: string;
  version?: string;
}

function jsonContent(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorContent(error: unknown) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: error instanceof Error ? error.message : String(error),
      },
    ],
  };
}

/**
 * Creates a low-token-footprint MCP server exposing 4 focused IM bridge tools.
 */
export function createImBridgeMcpServer(
  client: BridgeClient,
  options: CreateMcpServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: options.name ?? 'orca-im-bridge',
    version: options.version ?? '0.1.0',
  });

  server.registerTool(
    'im_send_message',
    {
      title: 'Send IM Message',
      description:
        'Send a proactive text, markdown, or media message to an IM chat. Omit chat_id to use the adapter defaultChatId when configured.',
      inputSchema: {
        adapter: z
          .string()
          .min(1)
          .optional()
          .describe('IM adapter name (defaults to bridge default, e.g. "wecom", "wecom-app", or "discord")'),
        chat_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Target chat or channel ID (e.g. group chatid, direct userid, or Discord channel snowflake); optional when adapter defaultChatId is configured',
          ),
        chat_type: z
          .enum(['group', 'direct'])
          .optional()
          .describe('Optional target chat type'),
        text: z.string().min(1).optional().describe('Message text or markdown content'),
        format: z
          .enum(['text', 'markdown'])
          .optional()
          .describe('Message format (default: "markdown")'),
        media_path: z
          .string()
          .min(1)
          .optional()
          .describe('Optional local file path of an image or file attachment to upload and send'),
        media_type: z
          .enum(['image', 'file'])
          .optional()
          .describe('Attachment media type when media_path is provided (default: "file")'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      if (!args.text && !args.media_path) {
        return errorContent(new Error('Provide text or media_path.'));
      }
      try {
        const result = await client.sendMessage({
          adapter: args.adapter,
          chatId: args.chat_id,
          chatType: args.chat_type,
          text: args.text,
          format: args.format,
          ...(args.media_path
            ? {
                media: {
                  type: args.media_type ?? 'file',
                  filePath: args.media_path,
                },
              }
            : {}),
        });
        return jsonContent(result);
      } catch (error) {
        return errorContent(error);
      }
    },
  );

  server.registerTool(
    'im_reply_message',
    {
      title: 'Reply to IM Message',
      description:
        'Reply to an inbound IM message using its reply_token (falls back to proactive send if expired) or chat_id.',
      inputSchema: {
        adapter: z
          .string()
          .min(1)
          .optional()
          .describe('IM adapter name (inferred from reply_token prefix if omitted)'),
        reply_token: z
          .string()
          .min(1)
          .optional()
          .describe('Opaque reply_token from the inbound webhook payload'),
        chat_id: z
          .string()
          .min(1)
          .optional()
          .describe('Fallback chat_id when reply_token is omitted or expired'),
        chat_type: z
          .enum(['group', 'direct'])
          .optional()
          .describe('Optional target chat type'),
        text: z.string().min(1).optional().describe('Reply text or markdown content'),
        format: z
          .enum(['text', 'markdown'])
          .optional()
          .describe('Message format (default: "markdown")'),
        media_path: z
          .string()
          .min(1)
          .optional()
          .describe('Optional local file path of an image or file attachment to upload and send'),
        media_type: z
          .enum(['image', 'file'])
          .optional()
          .describe('Attachment media type when media_path is provided (default: "file")'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      if (!args.reply_token && !args.chat_id) {
        return errorContent(new Error('Provide reply_token or chat_id.'));
      }
      if (!args.text && !args.media_path) {
        return errorContent(new Error('Provide text or media_path.'));
      }
      try {
        const result = await client.replyMessage({
          adapter: args.adapter,
          replyToken: args.reply_token,
          chatId: args.chat_id,
          chatType: args.chat_type,
          text: args.text,
          format: args.format,
          ...(args.media_path
            ? {
                media: {
                  type: args.media_type ?? 'file',
                  filePath: args.media_path,
                },
              }
            : {}),
        });
        return jsonContent(result);
      } catch (error) {
        return errorContent(error);
      }
    },
  );

  server.registerTool(
    'im_list_chats',
    {
      title: 'List IM Chats',
      description:
        'List configured and recently seen IM chats (chat_id, chat_type, adapter, last_seen_at, label).',
      inputSchema: {
        adapter: z
          .string()
          .min(1)
          .optional()
          .describe('Filter by adapter name (e.g. "wecom", "wecom-app", or "discord")'),
        chat_type: z
          .enum(['group', 'direct'])
          .optional()
          .describe('Filter by chat type'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum number of chats to return (default: 50)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const chats = await client.listChats({
          adapter: args.adapter,
          chatType: args.chat_type,
          limit: args.limit ?? 50,
        });
        return jsonContent({
          count: chats.length,
          chats: chats.map((chat) => ({
            adapter: chat.adapter,
            chat_id: chat.chatId,
            chat_type: chat.chatType,
            ...(chat.label ? { label: chat.label } : {}),
            ...(chat.lastSeenAt ? { last_seen_at: chat.lastSeenAt } : {}),
            ...(chat.lastSenderId ? { last_sender_id: chat.lastSenderId } : {}),
            source: chat.source,
          })),
        });
      } catch (error) {
        return errorContent(error);
      }
    },
  );

  server.registerTool(
    'im_bridge_status',
    {
      title: 'Get IM Bridge Status',
      description: 'Report connection health and status for the IM bridge and registered adapters.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const status = await client.getStatus();
        return jsonContent(status);
      } catch (error) {
        return errorContent(error);
      }
    },
  );

  return server;
}

/**
 * Starts the MCP server attached to stdio (stdin/stdout) while keeping all logs on stderr.
 */
export async function startMcpStdioServer(
  client: BridgeClient,
  options: CreateMcpServerOptions = {},
): Promise<McpServer> {
  const server = createImBridgeMcpServer(client, options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
