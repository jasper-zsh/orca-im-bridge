import { utf8ByteLength } from '../../utils/markdown-chunker.js';

export const DEFAULT_WECOM_APP_MAX_TEXT_BYTES = 2000;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const PREFERRED_BREAK_UNITS = new Set([' ', '\t', '。', '！', '？', '；', '，', '、', '.', '!', '?', ';', ',']);
const SEPARATOR_CELL_RE = /^:?-{1,}:?$/;
const CODE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) {
    return null;
  }
  const raw = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = raw.split('|').map((cell) => cell.trim());
  return cells.length > 0 ? cells : null;
}

function isTableSeparatorLine(line: string): boolean {
  const cells = splitTableCells(line);
  if (!cells || cells.length === 0) {
    return false;
  }
  return cells.every((cell) => SEPARATOR_CELL_RE.test(cell));
}

function formatInlineMarkdown(text: string): string {
  let out = text;
  // Images: ![alt](url) -> [Image: alt] (url)
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
    const label = alt.trim();
    return label ? `[${label}] (${url})` : url;
  });
  // Links: [label](url) -> label (url)
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const cleanLabel = label.trim();
    const cleanUrl = url.trim();
    if (!cleanLabel || cleanLabel === cleanUrl) {
      return cleanUrl;
    }
    return `${cleanLabel} (${cleanUrl})`;
  });
  // Inline code: `code` -> code
  out = out.replace(/`([^`\n]+)`/g, '$1');
  // Bold / italic / strikethrough markers
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+)__/g, '$1');
  out = out.replace(/~~([^~\n]+)~~/g, '$1');
  out = out.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s.,!?;:，。！？；：)）])/g, '$1$2');
  return out;
}

/**
 * Converts Markdown into clean, readable plain text tailored for WeCom's
 * WeChat Plugin (micro-workbench), which does not render `msgtype: "markdown"`.
 */
export function renderMarkdownForWeChatPlugin(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const output: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code blocks: strip fence delimiters and gently indent code lines.
    const fenceMatch = CODE_FENCE_RE.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const inner = lines[i]!;
        const closeMatch = CODE_FENCE_RE.exec(inner);
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen && closeMatch[2]!.trim() === '') {
          i += 1;
          break;
        }
        codeLines.push(inner.length > 0 ? `  ${inner}` : '');
        i += 1;
      }
      output.push(...codeLines);
      continue;
    }

    // Markdown table: convert rows into compact key-value lines readable on mobile.
    if (i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitTableCells(line);
      if (headers && headers.length > 0) {
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i]!;
          if (!rowLine.trim() || !rowLine.includes('|') || isTableSeparatorLine(rowLine)) {
            break;
          }
          const cells = splitTableCells(rowLine);
          if (!cells) {
            break;
          }
          const pairs: string[] = [];
          for (let col = 0; col < Math.max(headers.length, cells.length); col += 1) {
            const key = formatInlineMarkdown(headers[col] ?? `Col${col + 1}`);
            const val = formatInlineMarkdown(cells[col] ?? '');
            if (val) {
              pairs.push(`${key}: ${val}`);
            }
          }
          if (pairs.length > 0) {
            output.push(`• ${pairs.join(' | ')}`);
          }
          i += 1;
        }
        continue;
      }
    }

    // Horizontal rule
    if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(line)) {
      output.push('────────');
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const title = formatInlineMarkdown(headingMatch[2]!.trim());
      if (level === 1) {
        output.push(`【${title}】`);
      } else if (level === 2) {
        output.push(`▍${title}`);
      } else {
        output.push(`▸ ${title}`);
      }
      i += 1;
      continue;
    }

    // Blockquote
    const quoteMatch = /^ {0,3}>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      output.push(`│ ${formatInlineMarkdown(quoteMatch[1] ?? '')}`);
      i += 1;
      continue;
    }

    // Unordered list item
    const ulMatch = /^(\s*)[-*+][ \t]+(.*)$/.exec(line);
    if (ulMatch) {
      const indent = ulMatch[1]!.length >= 2 ? '  ' : '';
      output.push(`${indent}• ${formatInlineMarkdown(ulMatch[2] ?? '')}`);
      i += 1;
      continue;
    }

    // Ordered list item
    const olMatch = /^(\s*)(\d+)\.[ \t]+(.*)$/.exec(line);
    if (olMatch) {
      const indent = olMatch[1]!.length >= 2 ? '  ' : '';
      output.push(`${indent}${olMatch[2]}. ${formatInlineMarkdown(olMatch[3] ?? '')}`);
      i += 1;
      continue;
    }

    output.push(formatInlineMarkdown(line));
    i += 1;
  }

  return output
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitLongLineByBytes(line: string, maxBytes: number): string[] {
  if (!line) {
    return [];
  }
  if (utf8ByteLength(line) <= maxBytes) {
    return [line];
  }

  const units: string[] = [];
  for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
    if (utf8ByteLength(segment) <= maxBytes) {
      units.push(segment);
    } else {
      for (const cp of segment) {
        units.push(cp);
      }
    }
  }

  const result: string[] = [];
  const minPreferredBytes = Math.floor(maxBytes * 0.5);
  let current = '';
  let currentBytes = 0;
  let lastBreakIdx = -1;
  let lastBreakBytes = 0;

  for (const unit of units) {
    const unitBytes = utf8ByteLength(unit);
    if (currentBytes + unitBytes > maxBytes) {
      if (lastBreakIdx > 0 && lastBreakBytes >= minPreferredBytes) {
        const head = current.slice(0, lastBreakIdx);
        const tail = current.slice(lastBreakIdx);
        const tailBytes = currentBytes - lastBreakBytes;
        result.push(head);
        if (tailBytes + unitBytes <= maxBytes) {
          current = `${tail}${unit}`;
          currentBytes = tailBytes + unitBytes;
          lastBreakIdx = PREFERRED_BREAK_UNITS.has(unit) ? current.length : -1;
          lastBreakBytes = lastBreakIdx > 0 ? currentBytes : 0;
          continue;
        }
        if (tail.length > 0) {
          result.push(tail);
        }
        current = unit;
        currentBytes = unitBytes;
      } else {
        if (current.length > 0) {
          result.push(current);
        }
        current = unit;
        currentBytes = unitBytes;
      }
      lastBreakIdx = PREFERRED_BREAK_UNITS.has(unit) ? current.length : -1;
      lastBreakBytes = lastBreakIdx > 0 ? currentBytes : 0;
      continue;
    }

    current += unit;
    currentBytes += unitBytes;
    if (PREFERRED_BREAK_UNITS.has(unit)) {
      lastBreakIdx = current.length;
      lastBreakBytes = currentBytes;
    }
  }

  if (current.length > 0) {
    result.push(current);
  }
  return result;
}

function splitPlainTextRaw(text: string, maxBytes: number): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length === 0) {
    return [];
  }
  if (utf8ByteLength(normalized) <= maxBytes) {
    return [normalized];
  }

  const paragraphs = normalized.split('\n\n');
  const chunks: string[] = [];
  let current = '';

  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = '';
    }
  };

  for (const paragraph of paragraphs) {
    if (current.length > 0) {
      const candidate = `${current}\n\n${paragraph}`;
      if (utf8ByteLength(candidate) <= maxBytes) {
        current = candidate;
        continue;
      }
      flush();
    }

    if (utf8ByteLength(paragraph) <= maxBytes) {
      current = paragraph;
      continue;
    }

    const lines = paragraph.split('\n');
    for (const line of lines) {
      if (current.length > 0) {
        const candidate = `${current}\n${line}`;
        if (utf8ByteLength(candidate) <= maxBytes) {
          current = candidate;
          continue;
        }
        flush();
      }

      if (utf8ByteLength(line) <= maxBytes) {
        current = line;
      } else {
        const slices = splitLongLineByBytes(line, maxBytes);
        for (let i = 0; i < slices.length - 1; i += 1) {
          chunks.push(slices[i]!);
        }
        current = slices[slices.length - 1] ?? '';
      }
    }
  }

  flush();
  return chunks;
}

export interface PlainTextChunkOptions {
  /** Maximum UTF-8 bytes per emitted message chunk (default: 2000). */
  maxBytes?: number;
  /** Prefix multi-part messages with `[i/N]\n` while staying within `maxBytes` (default: true). */
  includePartHeader?: boolean;
}

/**
 * Splits plain text into UTF-8 byte-safe chunks for WeCom self-built app `text` messages.
 */
export function chunkPlainText(text: string, options: PlainTextChunkOptions = {}): string[] {
  const maxBytes = options.maxBytes ?? DEFAULT_WECOM_APP_MAX_TEXT_BYTES;
  const includePartHeader = options.includePartHeader ?? true;
  if (!Number.isInteger(maxBytes) || maxBytes < 32) {
    throw new RangeError(`maxBytes must be an integer >= 32 (received ${String(maxBytes)})`);
  }

  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  if (utf8ByteLength(trimmed) <= maxBytes) {
    return [trimmed];
  }

  if (!includePartHeader) {
    return splitPlainTextRaw(trimmed, maxBytes);
  }

  // Reserve enough bytes for `[99/99]\n` (8 bytes; 12 bytes covers up to 9999 parts).
  const headerReserve = 12;
  const bodyBudget = Math.max(20, maxBytes - headerReserve);
  const rawChunks = splitPlainTextRaw(trimmed, bodyBudget);
  if (rawChunks.length <= 1) {
    return rawChunks;
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => {
    const prefix = `[${idx + 1}/${total}]\n`;
    const combined = `${prefix}${chunk}`;
    if (utf8ByteLength(combined) <= maxBytes) {
      return combined;
    }
    return chunk;
  });
}
