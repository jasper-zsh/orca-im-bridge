export const DEFAULT_MAX_MARKDOWN_BYTES = 4000;

export interface MarkdownChunkOptions {
  /** Maximum UTF-8 byte length allowed per emitted chunk (default: 4000). */
  maxBytes?: number;
}

type MarkdownBlock =
  | {
      type: 'heading';
      sepBefore: string;
      line: string;
    }
  | {
      type: 'table';
      sepBefore: string;
      headerLine: string;
      separatorLine: string;
      rows: string[];
    }
  | {
      type: 'code_fence';
      sepBefore: string;
      openLine: string;
      closeLine: string;
      bodyLines: string[];
      originallyClosed: boolean;
    }
  | {
      type: 'text';
      sepBefore: string;
      lines: string[];
    };

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]+.*|[ \t]*)$/;
const BOLD_TITLE_RE = /^\s*(?:\*\*[^*\n]+\*\*|__[^_\n]+__)\s*[:：]?\s*$/;
const CODE_FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CODE_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SEPARATOR_CELL_RE = /^:?-{1,}:?$/;
const PREFERRED_BREAK_UNITS = new Set([' ', '\t', '，', '。', '；', '！', '？', '、']);

/**
 * Returns the exact UTF-8 byte length of a string.
 */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

interface FenceOpener {
  indent: string;
  markerChar: '`' | '~';
  markerLength: number;
  openLine: string;
  closeLine: string;
}

function matchFenceOpener(line: string): FenceOpener | null {
  const match = CODE_FENCE_OPEN_RE.exec(line);
  if (!match) {
    return null;
  }
  const indent = match[1] ?? '';
  const fence = match[2] ?? '';
  const info = match[3] ?? '';
  const markerChar = fence[0] as '`' | '~';

  // CommonMark: backtick fence info strings cannot contain backticks.
  if (markerChar === '`' && info.includes('`')) {
    return null;
  }

  return {
    indent,
    markerChar,
    markerLength: fence.length,
    openLine: line,
    closeLine: `${indent}${markerChar.repeat(fence.length)}`,
  };
}

function isFenceCloser(line: string, opener: FenceOpener): boolean {
  const match = CODE_FENCE_CLOSE_RE.exec(line);
  if (!match) {
    return false;
  }
  const fence = match[1] ?? '';
  return fence[0] === opener.markerChar && fence.length >= opener.markerLength;
}

/**
 * Splits a Markdown table line on unescaped `|` characters and strips optional
 * leading/trailing table border pipes. Returns null when no unescaped `|` exists.
 */
function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  const cells: string[] = [];
  let current = '';
  let unescapedPipeCount = 0;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '|') {
      unescapedPipeCount += 1;
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);

  if (unescapedPipeCount === 0) {
    return null;
  }

  if (cells.length > 1 && cells[0] === '') {
    cells.shift();
  }
  if (cells.length > 1 && cells[cells.length - 1] === '') {
    cells.pop();
  }

  return cells.length > 0 ? cells : null;
}

function isTableSeparatorRow(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) {
    return 0;
  }
  const cells = splitTableCells(trimmed);
  if (!cells || cells.length === 0) {
    return 0;
  }
  for (const cell of cells) {
    if (!SEPARATOR_CELL_RE.test(cell.trim())) {
      return 0;
    }
  }
  return cells.length;
}

function isTableHeaderRow(line: string, expectedCols: number): boolean {
  if (expectedCols < 1) {
    return false;
  }
  const trimmed = line.trim();
  if (!trimmed || ATX_HEADING_RE.test(line) || matchFenceOpener(line) !== null || /^ {0,3}>/.test(line)) {
    return false;
  }
  const cells = splitTableCells(trimmed);
  return cells !== null && cells.length === expectedCols;
}

function isTableStartAt(lines: string[], index: number): number {
  if (index + 1 >= lines.length) {
    return 0;
  }
  const sepCols = isTableSeparatorRow(lines[index + 1]!);
  if (sepCols === 0) {
    return 0;
  }
  return isTableHeaderRow(lines[index]!, sepCols) ? sepCols : 0;
}

function startsTableOrFenceAfterBlanks(lines: string[], index: number): boolean {
  let k = index;
  while (k < lines.length && lines[k]!.trim() === '') {
    k += 1;
  }
  if (k >= lines.length) {
    return false;
  }
  const candidate = lines[k]!;
  return matchFenceOpener(candidate) !== null || isTableStartAt(lines, k) > 0;
}

function parseMarkdownBlocks(normalized: string): MarkdownBlock[] {
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let sawBlankLine = false;
  let i = 0;

  const consumeSepBefore = (): string => {
    if (blocks.length === 0) {
      sawBlankLine = false;
      return '';
    }
    const sep = sawBlankLine ? '\n\n' : '\n';
    sawBlankLine = false;
    return sep;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      sawBlankLine = true;
      i += 1;
      continue;
    }

    const fence = matchFenceOpener(line);
    if (fence) {
      const sepBefore = consumeSepBefore();
      const bodyLines: string[] = [];
      let originallyClosed = false;
      i += 1;
      while (i < lines.length) {
        const inner = lines[i]!;
        if (isFenceCloser(inner, fence)) {
          originallyClosed = true;
          i += 1;
          break;
        }
        bodyLines.push(inner);
        i += 1;
      }
      blocks.push({
        type: 'code_fence',
        sepBefore,
        openLine: fence.openLine,
        closeLine: fence.closeLine,
        bodyLines,
        originallyClosed,
      });
      continue;
    }

    if (isTableStartAt(lines, i) > 0) {
      const sepBefore = consumeSepBefore();
      const headerLine = line;
      const separatorLine = lines[i + 1]!;
      const rows: string[] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        const trimmed = rowLine.trim();
        if (
          trimmed === '' ||
          matchFenceOpener(rowLine) !== null ||
          ATX_HEADING_RE.test(rowLine) ||
          /^ {0,3}>/.test(rowLine) ||
          isTableStartAt(lines, i) > 0 ||
          splitTableCells(trimmed) === null
        ) {
          break;
        }
        rows.push(rowLine);
        i += 1;
      }
      blocks.push({
        type: 'table',
        sepBefore,
        headerLine,
        separatorLine,
        rows,
      });
      continue;
    }

    if (ATX_HEADING_RE.test(line) || (BOLD_TITLE_RE.test(line) && startsTableOrFenceAfterBlanks(lines, i + 1))) {
      blocks.push({
        type: 'heading',
        sepBefore: consumeSepBefore(),
        line,
      });
      i += 1;
      continue;
    }

    const sepBefore = consumeSepBefore();
    const textLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (
        next.trim() === '' ||
        matchFenceOpener(next) !== null ||
        isTableStartAt(lines, i) > 0 ||
        ATX_HEADING_RE.test(next) ||
        (BOLD_TITLE_RE.test(next) && startsTableOrFenceAfterBlanks(lines, i + 1))
      ) {
        break;
      }
      textLines.push(next);
      i += 1;
    }
    blocks.push({
      type: 'text',
      sepBefore,
      lines: textLines,
    });
  }

  return blocks;
}

function findLastPreferredBreak(text: string): { index: number; bytes: number } {
  let lastIndex = -1;
  let lastBytes = 0;
  let offset = 0;
  let bytes = 0;

  for (const cp of text) {
    offset += cp.length;
    bytes += utf8ByteLength(cp);
    if (PREFERRED_BREAK_UNITS.has(cp)) {
      lastIndex = offset;
      lastBytes = bytes;
    }
  }

  return { index: lastIndex, bytes: lastBytes };
}

/**
 * Splits a single line strictly within `maxBytes` UTF-8 bytes without breaking
 * grapheme clusters (when <= maxBytes), UTF-16 surrogate pairs, or multi-byte characters.
 */
function splitLineByBytes(line: string, maxBytes: number): string[] {
  if (line.length === 0) {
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

  const pieces: string[] = [];
  const minPreferredBreakBytes = Math.floor(maxBytes * 0.5);
  let current = '';
  let currentBytes = 0;
  let lastBreakIndex = -1;
  let lastBreakBytes = 0;

  for (const unit of units) {
    const unitBytes = utf8ByteLength(unit);
    if (currentBytes + unitBytes > maxBytes) {
      if (lastBreakIndex > 0 && lastBreakBytes >= minPreferredBreakBytes) {
        const head = current.slice(0, lastBreakIndex);
        const tail = current.slice(lastBreakIndex);
        const tailBytes = currentBytes - lastBreakBytes;
        pieces.push(head);

        if (tailBytes + unitBytes <= maxBytes) {
          current = `${tail}${unit}`;
          currentBytes = tailBytes + unitBytes;
          const tailBreak = findLastPreferredBreak(current);
          lastBreakIndex = tailBreak.index;
          lastBreakBytes = tailBreak.bytes;
          continue;
        }

        if (tail.length > 0) {
          pieces.push(tail);
        }
        current = unit;
        currentBytes = unitBytes;
      } else {
        pieces.push(current);
        current = unit;
        currentBytes = unitBytes;
      }

      if (PREFERRED_BREAK_UNITS.has(unit)) {
        lastBreakIndex = current.length;
        lastBreakBytes = currentBytes;
      } else {
        lastBreakIndex = -1;
        lastBreakBytes = 0;
      }
      continue;
    }

    current += unit;
    currentBytes += unitBytes;
    if (PREFERRED_BREAK_UNITS.has(unit)) {
      lastBreakIndex = current.length;
      lastBreakBytes = currentBytes;
    }
  }

  if (current.length > 0) {
    pieces.push(current);
  }

  return pieces;
}

function getFullTableText(block: Extract<MarkdownBlock, { type: 'table' }>): string {
  const prefix = `${block.headerLine}\n${block.separatorLine}`;
  return block.rows.length > 0 ? `${prefix}\n${block.rows.join('\n')}` : prefix;
}

function getFullCodeFenceText(block: Extract<MarkdownBlock, { type: 'code_fence' }>): string {
  const parts = [block.openLine, ...block.bodyLines];
  if (block.originallyClosed) {
    parts.push(block.closeLine);
  }
  return parts.join('\n');
}

function computeHeadingAnchor(
  headingRunText: string,
  nextBlock: MarkdownBlock | undefined,
  maxBytes: number,
): string {
  if (!nextBlock) {
    return '';
  }

  if (nextBlock.type === 'table') {
    const fullTable = getFullTableText(nextBlock);
    if (utf8ByteLength(`${headingRunText}${nextBlock.sepBefore}${fullTable}`) <= maxBytes) {
      return `${nextBlock.sepBefore}${fullTable}`;
    }
    const tablePrefix = `${nextBlock.headerLine}\n${nextBlock.separatorLine}`;
    const firstRow = nextBlock.rows.length > 0 ? `${tablePrefix}\n${nextBlock.rows[0]!}` : tablePrefix;
    return `${nextBlock.sepBefore}${firstRow}`;
  }

  if (nextBlock.type === 'code_fence') {
    const fullCode = getFullCodeFenceText(nextBlock);
    if (utf8ByteLength(`${headingRunText}${nextBlock.sepBefore}${fullCode}`) <= maxBytes) {
      return `${nextBlock.sepBefore}${fullCode}`;
    }
    const minCode =
      nextBlock.bodyLines.length > 0
        ? `${nextBlock.openLine}\n${nextBlock.bodyLines[0]!}\n${nextBlock.closeLine}`
        : nextBlock.originallyClosed
          ? `${nextBlock.openLine}\n${nextBlock.closeLine}`
          : nextBlock.openLine;
    return `${nextBlock.sepBefore}${minCode}`;
  }

  if (nextBlock.type === 'text') {
    return `${nextBlock.sepBefore}${nextBlock.lines[0] ?? ''}`;
  }

  return '';
}

/**
 * Splits Markdown content into UTF-8 byte-bounded chunks while keeping small
 * tables intact, repeating table headers+separators across split tables,
 * closing/reopening split code fences, and avoiding dangling headings.
 */
export function chunkMarkdown(text: string, options: MarkdownChunkOptions = {}): string[] {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MARKDOWN_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 4) {
    throw new RangeError(`maxBytes must be an integer >= 4 (received ${String(maxBytes)})`);
  }

  if (text.length === 0) {
    return [];
  }

  if (utf8ByteLength(text) <= maxBytes) {
    return [text];
  }

  const normalized = text.replace(/\r\n?/g, '\n');
  const blocks = parseMarkdownBlocks(normalized);
  if (blocks.length === 0) {
    return splitLineByBytes(normalized, maxBytes);
  }

  const chunks: string[] = [];
  let currentChunk = '';
  let endsWithHeading = false;

  const flush = (): void => {
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
      currentChunk = '';
    }
    endsWithHeading = false;
  };

  const appendLinesPacked = (lines: string[], firstLineSep: string): void => {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      const sep = idx === 0 ? firstLineSep : '\n';
      if (currentChunk.length > 0) {
        const candidate = `${currentChunk}${sep}${line}`;
        if (utf8ByteLength(candidate) <= maxBytes) {
          currentChunk = candidate;
          continue;
        }
        flush();
      }
      if (utf8ByteLength(line) <= maxBytes) {
        currentChunk = line;
      } else {
        const pieces = splitLineByBytes(line, maxBytes);
        for (let p = 0; p < pieces.length - 1; p += 1) {
          chunks.push(pieces[p]!);
        }
        currentChunk = pieces[pieces.length - 1]!;
      }
    }
  };

  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b]!;

    if (block.type === 'heading') {
      let hEnd = b;
      const headingLines: string[] = [block.line];
      let headingRunText = block.line;
      while (hEnd + 1 < blocks.length && blocks[hEnd + 1]!.type === 'heading') {
        hEnd += 1;
        const nextHeading = blocks[hEnd] as Extract<MarkdownBlock, { type: 'heading' }>;
        headingLines.push(nextHeading.line);
        headingRunText += `${nextHeading.sepBefore}${nextHeading.line}`;
      }

      if (currentChunk.length > 0) {
        const anchor = computeHeadingAnchor(headingRunText, blocks[hEnd + 1], maxBytes);
        const testText = `${currentChunk}${block.sepBefore}${headingRunText}${anchor}`;
        if (utf8ByteLength(testText) > maxBytes) {
          flush();
        }
      }

      if (currentChunk.length > 0 && utf8ByteLength(`${currentChunk}${block.sepBefore}${headingRunText}`) <= maxBytes) {
        currentChunk = `${currentChunk}${block.sepBefore}${headingRunText}`;
      } else if (currentChunk.length === 0 && utf8ByteLength(headingRunText) <= maxBytes) {
        currentChunk = headingRunText;
      } else {
        // Pack heading lines individually (preserving internal separators where possible).
        for (let hIdx = b; hIdx <= hEnd; hIdx += 1) {
          const hBlock = blocks[hIdx] as Extract<MarkdownBlock, { type: 'heading' }>;
          appendLinesPacked([hBlock.line], hBlock.sepBefore);
        }
      }
      endsWithHeading = true;
      b = hEnd;
      continue;
    }

    if (block.type === 'table') {
      const tablePrefix = `${block.headerLine}\n${block.separatorLine}`;
      const fullTable = getFullTableText(block);

      if (currentChunk.length > 0 && utf8ByteLength(`${currentChunk}${block.sepBefore}${fullTable}`) <= maxBytes) {
        currentChunk = `${currentChunk}${block.sepBefore}${fullTable}`;
        endsWithHeading = false;
        continue;
      }

      if (currentChunk.length === 0 && utf8ByteLength(fullTable) <= maxBytes) {
        currentChunk = fullTable;
        endsWithHeading = false;
        continue;
      }

      const canKeepHeadingWithFirstRow =
        endsWithHeading &&
        currentChunk.length > 0 &&
        block.rows.length > 0 &&
        utf8ByteLength(`${currentChunk}${block.sepBefore}${tablePrefix}\n${block.rows[0]!}`) <= maxBytes;

      if (!canKeepHeadingWithFirstRow && utf8ByteLength(fullTable) <= maxBytes) {
        flush();
        currentChunk = fullTable;
        endsWithHeading = false;
        continue;
      }

      if (block.rows.length === 0) {
        flush();
        if (utf8ByteLength(tablePrefix) <= maxBytes) {
          currentChunk = tablePrefix;
        } else {
          appendLinesPacked([block.headerLine, block.separatorLine], '');
        }
        endsWithHeading = false;
        continue;
      }

      let inTable = false;
      let headerEmittedOnce = false;
      let sepForFirst = block.sepBefore;
      let r = 0;

      while (r < block.rows.length) {
        const row = block.rows[r]!;
        if (inTable) {
          const candidate = `${currentChunk}\n${row}`;
          if (utf8ByteLength(candidate) <= maxBytes) {
            currentChunk = candidate;
            r += 1;
            continue;
          }
          flush();
          inTable = false;
          continue;
        }

        const prefix = currentChunk.length > 0 ? `${currentChunk}${sepForFirst}` : '';
        const candidate = `${prefix}${tablePrefix}\n${row}`;
        if (utf8ByteLength(candidate) <= maxBytes) {
          currentChunk = candidate;
          inTable = true;
          headerEmittedOnce = true;
          endsWithHeading = false;
          r += 1;
          continue;
        }

        if (currentChunk.length > 0) {
          flush();
          sepForFirst = '';
          continue;
        }

        // Single row + header + separator exceeds maxBytes in an empty chunk.
        const availableForRow = maxBytes - utf8ByteLength(tablePrefix) - 1;
        if (availableForRow >= Math.max(16, Math.floor(maxBytes / 4))) {
          const slices = splitLineByBytes(row, availableForRow);
          for (const slice of slices) {
            chunks.push(`${tablePrefix}\n${slice}`);
          }
          headerEmittedOnce = true;
          r += 1;
          continue;
        }

        // Extreme fallback: header + separator itself leaves too little room for rows.
        if (!headerEmittedOnce) {
          if (utf8ByteLength(tablePrefix) <= maxBytes) {
            chunks.push(tablePrefix);
          } else {
            chunks.push(...splitLineByBytes(block.headerLine, maxBytes));
            chunks.push(...splitLineByBytes(block.separatorLine, maxBytes));
          }
          headerEmittedOnce = true;
        }
        chunks.push(...splitLineByBytes(row, maxBytes));
        r += 1;
      }
      endsWithHeading = false;
      continue;
    }

    if (block.type === 'code_fence') {
      const fullCode = getFullCodeFenceText(block);

      if (currentChunk.length > 0 && utf8ByteLength(`${currentChunk}${block.sepBefore}${fullCode}`) <= maxBytes) {
        currentChunk = `${currentChunk}${block.sepBefore}${fullCode}`;
        endsWithHeading = false;
        continue;
      }

      if (currentChunk.length === 0 && utf8ByteLength(fullCode) <= maxBytes) {
        currentChunk = fullCode;
        endsWithHeading = false;
        continue;
      }

      const availableForCodeLine = maxBytes - utf8ByteLength(block.openLine) - utf8ByteLength(block.closeLine) - 2;
      if (availableForCodeLine < 4) {
        const rawLines = [block.openLine, ...block.bodyLines, ...(block.originallyClosed ? [block.closeLine] : [])];
        appendLinesPacked(rawLines, block.sepBefore);
        endsWithHeading = false;
        continue;
      }

      const firstCodeChunkMin =
        block.bodyLines.length > 0
          ? `${block.openLine}\n${block.bodyLines[0]!}\n${block.closeLine}`
          : block.originallyClosed
            ? `${block.openLine}\n${block.closeLine}`
            : block.openLine;

      const canKeepHeadingWithFirstCodeLine =
        endsWithHeading &&
        currentChunk.length > 0 &&
        utf8ByteLength(`${currentChunk}${block.sepBefore}${firstCodeChunkMin}`) <= maxBytes;

      if (!canKeepHeadingWithFirstCodeLine && utf8ByteLength(fullCode) <= maxBytes) {
        flush();
        currentChunk = fullCode;
        endsWithHeading = false;
        continue;
      }

      if (
        currentChunk.length > 0 &&
        utf8ByteLength(`${currentChunk}${block.sepBefore}${firstCodeChunkMin}`) > maxBytes
      ) {
        flush();
      }

      if (block.bodyLines.length === 0) {
        const emptyFence = block.originallyClosed ? `${block.openLine}\n${block.closeLine}` : block.openLine;
        const withPrefix = currentChunk.length > 0 ? `${currentChunk}${block.sepBefore}${emptyFence}` : emptyFence;
        if (utf8ByteLength(withPrefix) <= maxBytes) {
          currentChunk = withPrefix;
        } else {
          flush();
          if (utf8ByteLength(emptyFence) <= maxBytes) {
            currentChunk = emptyFence;
          } else {
            appendLinesPacked(
              block.originallyClosed ? [block.openLine, block.closeLine] : [block.openLine],
              '',
            );
          }
        }
        endsWithHeading = false;
        continue;
      }

      let prefix = currentChunk.length > 0 ? `${currentChunk}${block.sepBefore}` : '';
      let codeLines: string[] = [];

      const wrapCode = (lines: string[], closed: boolean): string =>
        `${prefix}${block.openLine}\n${lines.join('\n')}${closed ? `\n${block.closeLine}` : ''}`;

      let idx = 0;
      while (idx < block.bodyLines.length) {
        const line = block.bodyLines[idx]!;
        const candidate = wrapCode([...codeLines, line], true);
        if (utf8ByteLength(candidate) <= maxBytes) {
          codeLines.push(line);
          idx += 1;
          continue;
        }

        if (codeLines.length > 0) {
          chunks.push(wrapCode(codeLines, true));
          currentChunk = '';
          prefix = '';
          codeLines = [];
          continue;
        }

        if (prefix.length > 0) {
          flush();
          prefix = '';
          continue;
        }

        const slices = splitLineByBytes(line, availableForCodeLine);
        for (let p = 0; p < slices.length - 1; p += 1) {
          chunks.push(`${block.openLine}\n${slices[p]!}\n${block.closeLine}`);
        }
        codeLines = [slices[slices.length - 1]!];
        idx += 1;
      }

      if (codeLines.length > 0) {
        currentChunk = wrapCode(codeLines, block.originallyClosed);
      } else {
        currentChunk = '';
      }
      endsWithHeading = false;
      continue;
    }

    // text block
    const fullText = block.lines.join('\n');
    if (currentChunk.length > 0 && utf8ByteLength(`${currentChunk}${block.sepBefore}${fullText}`) <= maxBytes) {
      currentChunk = `${currentChunk}${block.sepBefore}${fullText}`;
      endsWithHeading = false;
      continue;
    }

    if (currentChunk.length === 0 && utf8ByteLength(fullText) <= maxBytes) {
      currentChunk = fullText;
      endsWithHeading = false;
      continue;
    }

    if (!endsWithHeading && utf8ByteLength(fullText) <= maxBytes) {
      flush();
      currentChunk = fullText;
      endsWithHeading = false;
      continue;
    }

    appendLinesPacked(block.lines, block.sepBefore);
    endsWithHeading = false;
  }

  flush();

  if (chunks.length === 0 && normalized.length > 0) {
    return splitLineByBytes(normalized, maxBytes);
  }

  return chunks;
}
