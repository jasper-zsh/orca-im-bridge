export interface WeComEncryptedEnvelope {
  toUserName?: string;
  agentId?: number;
  encrypt: string;
}

export interface WeComAppPlainMessage {
  toUserName: string;
  fromUserName: string;
  createTime: number;
  msgType: string;
  content?: string;
  msgId?: string;
  mediaId?: string;
  picUrl?: string;
  agentId?: number;
  event?: string;
  eventKey?: string;
}

const DISALLOWED_XML_CONSTRUCT_RE = /<!(?:DOCTYPE|ENTITY)\b/i;

function unescapeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTagValue(xml: string, tagName: string): string | undefined {
  const re = new RegExp(
    `<${tagName}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*?))\\s*</${tagName}>`,
    'i',
  );
  const match = re.exec(xml);
  if (!match) {
    return undefined;
  }
  if (match[1] !== undefined) {
    return match[1];
  }
  return match[2] !== undefined ? unescapeXmlEntities(match[2].trim()) : undefined;
}

function assertSafeXml(xml: string): void {
  if (DISALLOWED_XML_CONSTRUCT_RE.test(xml)) {
    throw new Error('Rejected XML containing disallowed DOCTYPE or ENTITY declaration');
  }
}

/**
 * Extracts the encrypted `<Encrypt>` envelope from an inbound WeCom POST callback XML body.
 */
export function parseWeComEncryptedEnvelope(xml: string): WeComEncryptedEnvelope {
  assertSafeXml(xml);
  const encrypt = extractTagValue(xml, 'Encrypt')?.trim();
  if (!encrypt) {
    throw new Error('Missing <Encrypt> element in WeCom callback XML');
  }
  const toUserName = extractTagValue(xml, 'ToUserName')?.trim() || undefined;
  const rawAgentId = extractTagValue(xml, 'AgentID')?.trim();
  const parsedAgentId = rawAgentId && /^\d+$/.test(rawAgentId) ? Number(rawAgentId) : undefined;

  return {
    ...(toUserName ? { toUserName } : {}),
    ...(parsedAgentId !== undefined ? { agentId: parsedAgentId } : {}),
    encrypt,
  };
}

/**
 * Parses a decrypted WeCom self-built app callback XML message.
 */
export function parseWeComPlainMessage(xml: string): WeComAppPlainMessage {
  assertSafeXml(xml);
  const toUserName = extractTagValue(xml, 'ToUserName')?.trim() ?? '';
  const fromUserName = extractTagValue(xml, 'FromUserName')?.trim() ?? '';
  const msgType = extractTagValue(xml, 'MsgType')?.trim().toLowerCase() ?? '';
  const rawCreateTime = extractTagValue(xml, 'CreateTime')?.trim();
  const createTime = rawCreateTime && /^\d+$/.test(rawCreateTime) ? Number(rawCreateTime) : Math.floor(Date.now() / 1000);

  if (!fromUserName || !msgType) {
    throw new Error('Decrypted WeCom XML is missing required FromUserName or MsgType');
  }

  const content = extractTagValue(xml, 'Content');
  const msgId = extractTagValue(xml, 'MsgId')?.trim() || undefined;
  const mediaId = extractTagValue(xml, 'MediaId')?.trim() || undefined;
  const picUrl = extractTagValue(xml, 'PicUrl')?.trim() || undefined;
  const rawAgentId = extractTagValue(xml, 'AgentID')?.trim();
  const agentId = rawAgentId && /^\d+$/.test(rawAgentId) ? Number(rawAgentId) : undefined;
  const event = extractTagValue(xml, 'Event')?.trim().toLowerCase() || undefined;
  const eventKey = extractTagValue(xml, 'EventKey')?.trim() || undefined;

  return {
    toUserName,
    fromUserName,
    createTime,
    msgType,
    ...(content !== undefined ? { content } : {}),
    ...(msgId ? { msgId } : {}),
    ...(mediaId ? { mediaId } : {}),
    ...(picUrl ? { picUrl } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(event ? { event } : {}),
    ...(eventKey ? { eventKey } : {}),
  };
}
