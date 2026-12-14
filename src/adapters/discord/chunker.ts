export const DEFAULT_DISCORD_MAX_MESSAGE_CHARS = 1950;
export const DEFAULT_DISCORD_MAX_EMBEDS_PER_MESSAGE = 5;

export interface DiscordChunkOptions {
  /** Maximum Unicode character count per emitted Discord message (default: 1950). */
  maxMessageChars?: number;
  /** Maximum non-suppressed expandable URLs/embeds per Discord message (default: 5). */
  maxEmbedsPerMessage?: number;
  /** Prefix multi-part messages with `[i/N]\n` while staying within limits (default: false). */
  addPartPrefix?: boolean;
}

interface InlineToken {
  kind: 'code_span' | 'md_link' | 'suppressed_url' | 'bare_url' | 'plain' | 'sep';
  text: string;
  embeds: 0 | 1;
}

interface FenceOpener {
  indent: string;
  markerChar: '`' | '~';
  markerLength: number;
  openLine: string;
  closeLine: string;
}

type DiscordMarkdownBlock =
  | {
      type: 'heading';
      sepBefore: string;
      line: string;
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
      type: 'paragraph';
      sepBefore: string;
      lines: string[];
    };

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]+.*|[ \t]*)$/;
const CODE_FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CODE_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SUPPRESSED_URL_RE = /^<(https?:\/\/[^\s<>]+)>/i;
const BARE_URL_RE = /^https?:\/\/[^\s<>\]"']+/i;
const PLAIN_SEP_SPLIT_RE = /([ \t]*·[ \t]*|[ \t]*\|[ \t]*|[ \t]*•[ \t]*|[ \t]+\/[ \t]+|[ \t]+)/;
const PURE_SEP_RE = /^(?:[ \t]*[·|•][ \t]*|[ \t]+\/[ \t]+|[ \t]+)$/;
const PREFERRED_BREAK_UNITS = new Set([
  ' ',
  '\t',
  '。',
  '！',
  '？',
  '；',
  '，',
  '、',
  '.',
  '!',
  '?',
  ';',
  ',',
]);
const TRAILING_URL_PUNCT = new Set([
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '，',
  '。',
  '；',
  '：',
  '！',
  '？',
  '、',
  '）',
  '】',
  '》',
  '」',
  '』',
]);

/**
 * Counts Unicode code points (matching `[...text].length` and Discord's message length limit).
 */
export function unicodeCharLength(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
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

function findMatchingBackticks(line: string, startIndex: number, tickLen: number): number {
  let i = startIndex;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < line.length && line[runEnd] === '`') {
      runEnd += 1;
    }
    if (runEnd - i === tickLen) {
      return i;
    }
    i = runEnd;
  }
  return -1;
}

function tryParseMarkdownLink(
  line: string,
  startIndex: number,
): { endIndex: number; embeds: 0 | 1 } | null {
  const isImage = line[startIndex] === '!' && line[startIndex + 1] === '[';
  const openBracket = isImage ? startIndex + 1 : startIndex;
  if (line[openBracket] !== '[') {
    return null;
  }

  let depth = 0;
  let closeBracket = -1;
  let i = openBracket;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === '`') {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const closeTick = findMatchingBackticks(line, runEnd, tickLen);
      if (closeTick !== -1) {
        i = closeTick + tickLen;
        continue;
      }
      i = runEnd;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
    i += 1;
  }

  if (closeBracket === -1 || line[closeBracket + 1] !== '(') {
    return null;
  }

  let cursor = closeBracket + 2;
  while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) {
    cursor += 1;
  }
  if (cursor >= line.length) {
    return null;
  }

  // Case 1: Angle-bracketed suppressed destination `(<https://...>)`
  if (line[cursor] === '<') {
    const angleClose = line.indexOf('>', cursor + 1);
    if (angleClose === -1) {
      return null;
    }
    const inner = line.slice(cursor + 1, angleClose);
    if (inner.includes('<') || /\s/.test(inner)) {
      return null;
    }
    let afterAngle = angleClose + 1;
    while (afterAngle < line.length && (line[afterAngle] === ' ' || line[afterAngle] === '\t')) {
      afterAngle += 1;
    }
    if (line[afterAngle] === '"' || line[afterAngle] === "'") {
      const quote = line[afterAngle]!;
      afterAngle += 1;
      while (afterAngle < line.length && line[afterAngle] !== quote) {
        if (line[afterAngle] === '\\' && afterAngle + 1 < line.length) {
          afterAngle += 2;
          continue;
        }
        afterAngle += 1;
      }
      if (afterAngle >= line.length) {
        return null;
      }
      afterAngle += 1;
      while (afterAngle < line.length && (line[afterAngle] === ' ' || line[afterAngle] === '\t')) {
        afterAngle += 1;
      }
    }
    if (line[afterAngle] !== ')') {
      return null;
    }
    return { endIndex: afterAngle + 1, embeds: 0 };
  }

  // Case 2: Standard destination `(https://... "optional title")`
  const destStart = cursor;
  let parenDepth = 0;
  while (cursor < line.length) {
    const ch = line[cursor]!;
    if (ch === '\\' && cursor + 1 < line.length) {
      cursor += 2;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      break;
    }
    if (ch === '(') {
      parenDepth += 1;
      cursor += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        break;
      }
      parenDepth -= 1;
      cursor += 1;
      continue;
    }
    cursor += 1;
  }

  const dest = line.slice(destStart, cursor).trim();
  if (!dest) {
    return null;
  }

  let afterDest = cursor;
  while (afterDest < line.length && (line[afterDest] === ' ' || line[afterDest] === '\t')) {
    afterDest += 1;
  }
  if (line[afterDest] === '"' || line[afterDest] === "'") {
    const quote = line[afterDest]!;
    afterDest += 1;
    while (afterDest < line.length && line[afterDest] !== quote) {
      if (line[afterDest] === '\\' && afterDest + 1 < line.length) {
        afterDest += 2;
        continue;
      }
      afterDest += 1;
    }
    if (afterDest >= line.length) {
      return null;
    }
    afterDest += 1;
    while (afterDest < line.length && (line[afterDest] === ' ' || line[afterDest] === '\t')) {
      afterDest += 1;
    }
  }

  if (line[afterDest] !== ')') {
    return null;
  }

  const isExpandableHttp = /^https?:\/\/\S+$/i.test(dest);
  return {
    endIndex: afterDest + 1,
    embeds: isExpandableHttp ? 1 : 0,
  };
}

function trimTrailingBareUrlPunctuation(rawUrl: string): string {
  let end = rawUrl.length;
  while (end > 0) {
    const last = rawUrl[end - 1]!;
    if (TRAILING_URL_PUNCT.has(last)) {
      end -= 1;
      continue;
    }
    if (last === ')') {
      let opens = 0;
      let closes = 0;
      for (let k = 0; k < end; k += 1) {
        if (rawUrl[k] === '(') opens += 1;
        else if (rawUrl[k] === ')') closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return rawUrl.slice(0, end);
}

/**
 * Scans a single non-code-block Markdown line into atomic inline tokens so link
 * counting and line splitting never tear `[label](url)`, `[label](<url>)`,
 * `<url>`, bare URLs, or inline code spans.
 */
function scanInlineTokens(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let plainBuf = '';

  const flushPlain = (): void => {
    if (plainBuf.length > 0) {
      tokens.push({ kind: 'plain', text: plainBuf, embeds: 0 });
      plainBuf = '';
    }
  };

  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;

    if (ch === '\\' && i + 1 < line.length && '`[]\\'.includes(line[i + 1]!)) {
      plainBuf += line.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '`') {
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === '`') {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const closeTick = findMatchingBackticks(line, runEnd, tickLen);
      if (closeTick !== -1) {
        flushPlain();
        tokens.push({
          kind: 'code_span',
          text: line.slice(i, closeTick + tickLen),
          embeds: 0,
        });
        i = closeTick + tickLen;
        continue;
      }
      plainBuf += line.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    if (ch === '[' || (ch === '!' && line[i + 1] === '[')) {
      const link = tryParseMarkdownLink(line, i);
      if (link) {
        flushPlain();
        tokens.push({
          kind: 'md_link',
          text: line.slice(i, link.endIndex),
          embeds: link.embeds,
        });
        i = link.endIndex;
        continue;
      }
      plainBuf += ch;
      i += 1;
      continue;
    }

    if (ch === '<') {
      const match = SUPPRESSED_URL_RE.exec(line.slice(i));
      if (match) {
        flushPlain();
        tokens.push({
          kind: 'suppressed_url',
          text: match[0],
          embeds: 0,
        });
        i += match[0].length;
        continue;
      }
      plainBuf += ch;
      i += 1;
      continue;
    }

    if ((ch === 'h' || ch === 'H') && (i === 0 || !/[A-Za-z0-9]/.test(line[i - 1]!))) {
      const match = BARE_URL_RE.exec(line.slice(i));
      if (match) {
        const cleaned = trimTrailingBareUrlPunctuation(match[0]);
        if (/^https?:\/\/\S+$/i.test(cleaned)) {
          flushPlain();
          tokens.push({
            kind: 'bare_url',
            text: cleaned,
            embeds: 1,
          });
          i += cleaned.length;
          continue;
        }
      }
    }

    plainBuf += ch;
    i += 1;
  }

  flushPlain();
  return tokens;
}

function countLineEmbeds(line: string): number {
  let total = 0;
  for (const token of scanInlineTokens(line)) {
    total += token.embeds;
  }
  return total;
}

/**
 * Counts non-suppressed HTTP(S) links that Discord will expand as embeds.
 * Excludes `<https://...>`, `[label](<https://...>)`, inline code spans, and fenced code blocks.
 */
export function countExpandableEmbeds(text: string): number {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let activeFence: FenceOpener | null = null;
  let total = 0;

  for (const line of lines) {
    if (activeFence) {
      if (isFenceCloser(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const opener = matchFenceOpener(line);
    if (opener) {
      activeFence = opener;
      continue;
    }
    total += countLineEmbeds(line);
  }

  return total;
}

function expandPlainSeparators(tokens: InlineToken[]): InlineToken[] {
  const expanded: InlineToken[] = [];
  for (const token of tokens) {
    if (token.kind !== 'plain') {
      expanded.push(token);
      continue;
    }
    const parts = token.text.split(PLAIN_SEP_SPLIT_RE);
    for (const part of parts) {
      if (part.length === 0) continue;
      expanded.push({
        kind: PURE_SEP_RE.test(part) ? 'sep' : 'plain',
        text: part,
        embeds: 0,
      });
    }
  }
  return expanded;
}

function splitOversizedUnitByChars(
  text: string,
  maxChars: number,
  firstMaxChars?: number,
): string[] {
  if (text.length === 0) {
    return [];
  }
  const initialLimit = firstMaxChars ?? maxChars;
  if (unicodeCharLength(text) <= initialLimit) {
    return [text];
  }

  const units: string[] = [];
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    if (unicodeCharLength(segment) <= maxChars) {
      units.push(segment);
    } else {
      for (const cp of segment) {
        units.push(cp);
      }
    }
  }

  const result: string[] = [];
  const activeLimit = (): number => (result.length === 0 ? initialLimit : maxChars);
  let current = '';
  let currentChars = 0;
  let lastBreakIdx = -1;
  let lastBreakChars = 0;

  const findLastPreferredBreak = (value: string): { idx: number; chars: number } => {
    let idx = -1;
    let chars = 0;
    let offset = 0;
    let seenChars = 0;
    for (const cp of value) {
      offset += cp.length;
      seenChars += 1;
      if (PREFERRED_BREAK_UNITS.has(cp)) {
        idx = offset;
        chars = seenChars;
      }
    }
    return { idx, chars };
  };

  for (const unit of units) {
    const unitChars = unicodeCharLength(unit);
    const limit = activeLimit();
    const minPreferredChars = Math.floor(limit * 0.5);
    if (currentChars + unitChars > limit) {
      if (lastBreakIdx > 0 && lastBreakChars >= minPreferredChars) {
        const head = current.slice(0, lastBreakIdx);
        const tail = current.slice(lastBreakIdx);
        const tailChars = currentChars - lastBreakChars;
        result.push(head);

        const nextLimit = activeLimit();
        if (tailChars + unitChars <= nextLimit) {
          current = `${tail}${unit}`;
          currentChars = tailChars + unitChars;
          const tailBreak = findLastPreferredBreak(current);
          lastBreakIdx = tailBreak.idx;
          lastBreakChars = tailBreak.chars;
          continue;
        }
        if (tail.length > 0) {
          result.push(tail);
        }
        current = unit;
        currentChars = unitChars;
      } else {
        if (current.length > 0) {
          result.push(current);
        }
        current = unit;
        currentChars = unitChars;
      }
      lastBreakIdx = PREFERRED_BREAK_UNITS.has(unit) ? current.length : -1;
      lastBreakChars = lastBreakIdx > 0 ? currentChars : 0;
      continue;
    }

    current += unit;
    currentChars += unitChars;
    if (PREFERRED_BREAK_UNITS.has(unit)) {
      lastBreakIdx = current.length;
      lastBreakChars = currentChars;
    }
  }

  if (current.length > 0) {
    result.push(current);
  }
  return result;
}

/**
 * Splits a single line into pieces where each piece satisfies BOTH
 * `unicodeCharLength(piece) <= maxChars` and `embeds <= maxEmbeds`,
 * preferring separator boundaries (` · `, ` | `, spaces) and never tearing
 * Markdown links or inline code spans (unless an atomic token alone exceeds `maxChars`).
 */
function splitDiscordLine(
  line: string,
  maxChars: number,
  maxEmbeds: number,
  firstMaxChars?: number,
  firstMaxEmbeds?: number,
): string[] {
  if (line.length === 0) {
    return [];
  }
  const lineChars = unicodeCharLength(line);
  const rawTokens = scanInlineTokens(line);
  const lineEmbeds = rawTokens.reduce((sum, token) => sum + token.embeds, 0);
  const initialMaxChars = firstMaxChars ?? maxChars;
  const initialMaxEmbeds = firstMaxEmbeds ?? maxEmbeds;
  if (lineChars <= initialMaxChars && lineEmbeds <= initialMaxEmbeds) {
    return [line];
  }

  const tokens = expandPlainSeparators(rawTokens);

  // Never split an atomic non-plain token (e.g. a Markdown link) solely because
  // `firstMaxChars` is smaller than `maxChars`.
  if (firstMaxChars !== undefined && firstMaxChars < maxChars) {
    const firstNonSep = tokens.find((t) => t.kind !== 'sep');
    if (
      firstNonSep &&
      firstNonSep.kind !== 'plain' &&
      unicodeCharLength(firstNonSep.text) > firstMaxChars
    ) {
      return splitDiscordLine(line, maxChars, maxEmbeds);
    }
  }

  const suffixEmbeds = new Array<number>(tokens.length + 1).fill(0);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    suffixEmbeds[i] = suffixEmbeds[i + 1]! + tokens[i]!.embeds;
  }

  const pieces: string[] = [];
  let currentTokens: InlineToken[] = [];
  let currentChars = 0;
  let currentEmbeds = 0;
  let emittedAny = false;

  const activeMaxChars = (): number => (!emittedAny ? initialMaxChars : maxChars);
  const activeMaxEmbeds = (): number => (!emittedAny ? initialMaxEmbeds : maxEmbeds);

  const flushCurrent = (): void => {
    while (currentTokens.length > 0 && currentTokens[currentTokens.length - 1]!.kind === 'sep') {
      currentTokens.pop();
    }
    if (emittedAny) {
      while (currentTokens.length > 0 && currentTokens[0]!.kind === 'sep') {
        currentTokens.shift();
      }
    }
    if (currentTokens.length > 0) {
      pieces.push(currentTokens.map((t) => t.text).join(''));
      emittedAny = true;
    }
    currentTokens = [];
    currentChars = 0;
    currentEmbeds = 0;
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    const tokenChars = unicodeCharLength(token.text);

    // Avoid leading dangling separators on continuation pieces.
    if (currentTokens.length === 0 && emittedAny && token.kind === 'sep') {
      continue;
    }

    const limitChars = activeMaxChars();
    const limitEmbeds = activeMaxEmbeds();

    // If we have already hit the embed cap for this piece and more embeds remain
    // on this line, split cleanly at the very next separator boundary so prose
    // glue / separators stay clean.
    if (
      currentTokens.length > 0 &&
      currentEmbeds >= limitEmbeds &&
      suffixEmbeds[idx]! > 0 &&
      token.kind === 'sep'
    ) {
      flushCurrent();
      continue;
    }

    const exceedsEmbeds = currentEmbeds + token.embeds > limitEmbeds;
    const exceedsChars = currentChars + tokenChars > limitChars;

    if (exceedsEmbeds || exceedsChars) {
      if (currentTokens.length > 0) {
        flushCurrent();
        if (token.kind === 'sep') {
          continue;
        }
      }

      const nextLimitChars = activeMaxChars();
      if (tokenChars <= nextLimitChars) {
        currentTokens.push(token);
        currentChars = tokenChars;
        currentEmbeds = token.embeds;
      } else {
        const slices = splitOversizedUnitByChars(
          token.text,
          maxChars,
          !emittedAny ? initialMaxChars : undefined,
        );
        for (let s = 0; s < slices.length - 1; s += 1) {
          pieces.push(slices[s]!);
          emittedAny = true;
        }
        const lastSlice = slices[slices.length - 1] ?? '';
        if (lastSlice.length > 0) {
          currentTokens.push({ kind: token.kind, text: lastSlice, embeds: token.embeds });
          currentChars = unicodeCharLength(lastSlice);
          currentEmbeds = token.embeds;
        }
      }
      continue;
    }

    currentTokens.push(token);
    currentChars += tokenChars;
    currentEmbeds += token.embeds;
  }

  flushCurrent();
  return pieces;
}

function parseDiscordBlocks(normalized: string): DiscordMarkdownBlock[] {
  const lines = normalized.split('\n');
  const blocks: DiscordMarkdownBlock[] = [];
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

    if (ATX_HEADING_RE.test(line)) {
      blocks.push({
        type: 'heading',
        sepBefore: consumeSepBefore(),
        line,
      });
      i += 1;
      continue;
    }

    const sepBefore = consumeSepBefore();
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim() === '' || matchFenceOpener(next) !== null || ATX_HEADING_RE.test(next)) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({
      type: 'paragraph',
      sepBefore,
      lines: paraLines,
    });
  }

  return blocks;
}

function getFullCodeFenceText(block: Extract<DiscordMarkdownBlock, { type: 'code_fence' }>): string {
  const parts = [block.openLine, ...block.bodyLines];
  if (block.originallyClosed) {
    parts.push(block.closeLine);
  }
  return parts.join('\n');
}

function computeHeadingAnchor(
  headingRunText: string,
  headingEmbeds: number,
  nextBlock: DiscordMarkdownBlock | undefined,
  maxChars: number,
  maxEmbeds: number,
): { chars: number; embeds: number } {
  if (!nextBlock) {
    return { chars: 0, embeds: 0 };
  }

  const headingChars = unicodeCharLength(headingRunText);
  const sepChars = unicodeCharLength(nextBlock.sepBefore);

  if (nextBlock.type === 'code_fence') {
    const fullCode = getFullCodeFenceText(nextBlock);
    const fullChars = unicodeCharLength(fullCode);
    if (headingChars + sepChars + fullChars <= maxChars) {
      return { chars: sepChars + fullChars, embeds: 0 };
    }
    const minCode =
      nextBlock.bodyLines.length > 0
        ? `${nextBlock.openLine}\n${nextBlock.bodyLines[0]!}\n${nextBlock.closeLine}`
        : nextBlock.originallyClosed
          ? `${nextBlock.openLine}\n${nextBlock.closeLine}`
          : nextBlock.openLine;
    return { chars: sepChars + unicodeCharLength(minCode), embeds: 0 };
  }

  if (nextBlock.type === 'paragraph') {
    const fullParagraph = nextBlock.lines.join('\n');
    const fullChars = unicodeCharLength(fullParagraph);
    const fullEmbeds = nextBlock.lines.reduce((sum, l) => sum + countLineEmbeds(l), 0);

    // If the heading + entire following paragraph fits as one cohesive card in a
    // fresh chunk, anchor to the entire card so cards stay together cleanly.
    if (
      headingChars + sepChars + fullChars <= maxChars &&
      headingEmbeds + fullEmbeds <= maxEmbeds
    ) {
      return { chars: sepChars + fullChars, embeds: fullEmbeds };
    }

    // Otherwise anchor to at least the first line (or its first split piece) so
    // the heading never dangles alone at the end of a chunk.
    const firstLine = nextBlock.lines[0] ?? '';
    const firstPieces = splitDiscordLine(firstLine, maxChars, maxEmbeds);
    const firstPiece = firstPieces[0] ?? firstLine;
    return {
      chars: sepChars + unicodeCharLength(firstPiece),
      embeds: countLineEmbeds(firstPiece),
    };
  }

  return { chars: 0, embeds: 0 };
}

function splitDiscordMarkdownCore(
  normalized: string,
  maxChars: number,
  maxEmbeds: number,
): string[] {
  const blocks = parseDiscordBlocks(normalized);
  if (blocks.length === 0) {
    return splitDiscordLine(normalized, maxChars, maxEmbeds);
  }

  const chunks: string[] = [];
  let currentChunk = '';
  let currentChars = 0;
  let currentEmbeds = 0;
  let endsWithHeading = false;

  const flush = (): void => {
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
      currentChunk = '';
      currentChars = 0;
      currentEmbeds = 0;
    }
    endsWithHeading = false;
  };

  const canAppend = (sep: string, pieceChars: number, pieceEmbeds: number): boolean => {
    const sepChars = currentChunk.length > 0 ? unicodeCharLength(sep) : 0;
    return (
      currentChars + sepChars + pieceChars <= maxChars &&
      currentEmbeds + pieceEmbeds <= maxEmbeds
    );
  };

  const appendRaw = (sep: string, piece: string, pieceChars: number, pieceEmbeds: number): void => {
    if (currentChunk.length > 0) {
      currentChunk = `${currentChunk}${sep}${piece}`;
      currentChars += unicodeCharLength(sep) + pieceChars;
      currentEmbeds += pieceEmbeds;
    } else {
      currentChunk = piece;
      currentChars = pieceChars;
      currentEmbeds = pieceEmbeds;
    }
  };

  const packLines = (lines: string[], firstSep: string): void => {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      const sep = idx === 0 ? firstSep : '\n';
      const lineChars = unicodeCharLength(line);
      const lineEmbeds = countLineEmbeds(line);

      if (currentChunk.length > 0 && canAppend(sep, lineChars, lineEmbeds)) {
        appendRaw(sep, line, lineChars, lineEmbeds);
        endsWithHeading = false;
        continue;
      }

      if (lineChars <= maxChars && lineEmbeds <= maxEmbeds) {
        flush();
        appendRaw('', line, lineChars, lineEmbeds);
        endsWithHeading = false;
        continue;
      }

      // Single line exceeds maxChars or maxEmbeds; split cleanly on token/separator boundaries.
      const remainingChars =
        currentChunk.length > 0 ? maxChars - currentChars - unicodeCharLength(sep) : 0;
      const remainingEmbeds = currentChunk.length > 0 ? maxEmbeds - currentEmbeds : 0;
      const canAttachToCurrent =
        currentChunk.length > 0 &&
        (endsWithHeading || currentEmbeds === 0) &&
        remainingChars >= 32 &&
        remainingEmbeds >= 1;

      const pieces = canAttachToCurrent
        ? splitDiscordLine(line, maxChars, maxEmbeds, remainingChars, remainingEmbeds)
        : splitDiscordLine(line, maxChars, maxEmbeds);
      if (pieces.length === 0) {
        continue;
      }

      const firstPiece = pieces[0]!;
      const firstPieceChars = unicodeCharLength(firstPiece);
      const firstPieceEmbeds = countLineEmbeds(firstPiece);

      if (canAttachToCurrent && canAppend(sep, firstPieceChars, firstPieceEmbeds)) {
        appendRaw(sep, firstPiece, firstPieceChars, firstPieceEmbeds);
        endsWithHeading = false;
        if (pieces.length > 1) {
          flush();
          for (let p = 1; p < pieces.length - 1; p += 1) {
            chunks.push(pieces[p]!);
          }
          const last = pieces[pieces.length - 1]!;
          appendRaw('', last, unicodeCharLength(last), countLineEmbeds(last));
        }
        continue;
      }

      flush();
      for (let p = 0; p < pieces.length - 1; p += 1) {
        chunks.push(pieces[p]!);
      }
      const last = pieces[pieces.length - 1]!;
      appendRaw('', last, unicodeCharLength(last), countLineEmbeds(last));
      endsWithHeading = false;
    }
  };

  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b]!;

    if (block.type === 'heading') {
      let hEnd = b;
      let headingRunText = block.line;
      let headingRunEmbeds = countLineEmbeds(block.line);
      while (hEnd + 1 < blocks.length && blocks[hEnd + 1]!.type === 'heading') {
        hEnd += 1;
        const nextHeading = blocks[hEnd] as Extract<DiscordMarkdownBlock, { type: 'heading' }>;
        headingRunText += `${nextHeading.sepBefore}${nextHeading.line}`;
        headingRunEmbeds += countLineEmbeds(nextHeading.line);
      }

      const headingRunChars = unicodeCharLength(headingRunText);
      if (currentChunk.length > 0) {
        const anchor = computeHeadingAnchor(
          headingRunText,
          headingRunEmbeds,
          blocks[hEnd + 1],
          maxChars,
          maxEmbeds,
        );
        if (!canAppend(block.sepBefore, headingRunChars + anchor.chars, headingRunEmbeds + anchor.embeds)) {
          flush();
        }
      }

      if (canAppend(block.sepBefore, headingRunChars, headingRunEmbeds)) {
        appendRaw(block.sepBefore, headingRunText, headingRunChars, headingRunEmbeds);
      } else {
        for (let hIdx = b; hIdx <= hEnd; hIdx += 1) {
          const hBlock = blocks[hIdx] as Extract<DiscordMarkdownBlock, { type: 'heading' }>;
          packLines([hBlock.line], hBlock.sepBefore);
        }
      }
      endsWithHeading = true;
      b = hEnd;
      continue;
    }

    if (block.type === 'code_fence') {
      const fullCode = getFullCodeFenceText(block);
      const fullCodeChars = unicodeCharLength(fullCode);

      if (canAppend(block.sepBefore, fullCodeChars, 0)) {
        appendRaw(block.sepBefore, fullCode, fullCodeChars, 0);
        endsWithHeading = false;
        continue;
      }

      const openChars = unicodeCharLength(block.openLine);
      const closeChars = unicodeCharLength(block.closeLine);
      const availableForCodeLine = maxChars - openChars - closeChars - 2;
      if (availableForCodeLine < 4) {
        const rawLines = [
          block.openLine,
          ...block.bodyLines,
          ...(block.originallyClosed ? [block.closeLine] : []),
        ];
        packLines(rawLines, block.sepBefore);
        endsWithHeading = false;
        continue;
      }

      const firstCodeChunkMin =
        block.bodyLines.length > 0
          ? `${block.openLine}\n${block.bodyLines[0]!}\n${block.closeLine}`
          : block.originallyClosed
            ? `${block.openLine}\n${block.closeLine}`
            : block.openLine;
      const firstMinChars = unicodeCharLength(firstCodeChunkMin);

      const canKeepHeadingWithFirst =
        endsWithHeading &&
        currentChunk.length > 0 &&
        canAppend(block.sepBefore, firstMinChars, 0);

      if (!canKeepHeadingWithFirst && fullCodeChars <= maxChars) {
        flush();
        appendRaw('', fullCode, fullCodeChars, 0);
        endsWithHeading = false;
        continue;
      }

      if (currentChunk.length > 0 && !canAppend(block.sepBefore, firstMinChars, 0)) {
        flush();
      }

      if (block.bodyLines.length === 0) {
        const emptyFence = block.originallyClosed
          ? `${block.openLine}\n${block.closeLine}`
          : block.openLine;
        const emptyChars = unicodeCharLength(emptyFence);
        if (canAppend(block.sepBefore, emptyChars, 0)) {
          appendRaw(block.sepBefore, emptyFence, emptyChars, 0);
        } else {
          flush();
          if (emptyChars <= maxChars) {
            appendRaw('', emptyFence, emptyChars, 0);
          } else {
            packLines(
              block.originallyClosed ? [block.openLine, block.closeLine] : [block.openLine],
              '',
            );
          }
        }
        endsWithHeading = false;
        continue;
      }

      let prefix = currentChunk.length > 0 ? `${currentChunk}${block.sepBefore}` : '';
      const prefixEmbeds = currentChunk.length > 0 ? currentEmbeds : 0;
      let codeLines: string[] = [];

      const wrapCode = (lines: string[], closed: boolean): string =>
        `${prefix}${block.openLine}\n${lines.join('\n')}${closed ? `\n${block.closeLine}` : ''}`;

      let idx = 0;
      while (idx < block.bodyLines.length) {
        const line = block.bodyLines[idx]!;
        const candidate = wrapCode([...codeLines, line], true);
        if (unicodeCharLength(candidate) <= maxChars) {
          codeLines.push(line);
          idx += 1;
          continue;
        }

        if (codeLines.length > 0) {
          chunks.push(wrapCode(codeLines, true));
          currentChunk = '';
          currentChars = 0;
          currentEmbeds = 0;
          prefix = '';
          codeLines = [];
          continue;
        }

        if (prefix.length > 0) {
          flush();
          prefix = '';
          continue;
        }

        const slices = splitOversizedUnitByChars(line, availableForCodeLine);
        for (let p = 0; p < slices.length - 1; p += 1) {
          chunks.push(`${block.openLine}\n${slices[p]!}\n${block.closeLine}`);
        }
        codeLines = [slices[slices.length - 1]!];
        idx += 1;
      }

      if (codeLines.length > 0) {
        const tailChunk = wrapCode(codeLines, block.originallyClosed);
        currentChunk = tailChunk;
        currentChars = unicodeCharLength(tailChunk);
        currentEmbeds = prefix.length > 0 ? prefixEmbeds : 0;
      } else {
        currentChunk = '';
        currentChars = 0;
        currentEmbeds = 0;
      }
      endsWithHeading = false;
      continue;
    }

    // paragraph block
    const fullParagraph = block.lines.join('\n');
    const fullChars = unicodeCharLength(fullParagraph);
    const fullEmbeds = block.lines.reduce((sum, l) => sum + countLineEmbeds(l), 0);

    if (canAppend(block.sepBefore, fullChars, fullEmbeds)) {
      appendRaw(block.sepBefore, fullParagraph, fullChars, fullEmbeds);
      endsWithHeading = false;
      continue;
    }

    if (!endsWithHeading && fullChars <= maxChars && fullEmbeds <= maxEmbeds) {
      flush();
      appendRaw('', fullParagraph, fullChars, fullEmbeds);
      endsWithHeading = false;
      continue;
    }

    packLines(block.lines, block.sepBefore);
  }

  flush();
  return chunks;
}

/**
 * Splits Markdown for Discord while preserving native Markdown syntax and
 * simultaneously enforcing BOTH:
 * 1. Unicode character ceiling (`maxMessageChars`, default 1950 <= Discord 2000 limit)
 * 2. Expandable embed ceiling (`maxEmbedsPerMessage`, default 5 <= Discord 5-embed limit)
 *
 * Keeps headings anchored to their content, never tears `[label](url)` links or
 * inline code spans, closes/reopens fenced code blocks across chunks, and splits
 * dense preview-link lines cleanly at separators (` · `, ` | `, spaces).
 */
export function chunkDiscordMessage(text: string, options: DiscordChunkOptions = {}): string[] {
  const maxMessageChars = options.maxMessageChars ?? DEFAULT_DISCORD_MAX_MESSAGE_CHARS;
  const maxEmbedsPerMessage = options.maxEmbedsPerMessage ?? DEFAULT_DISCORD_MAX_EMBEDS_PER_MESSAGE;
  const addPartPrefix = options.addPartPrefix ?? false;

  if (!Number.isInteger(maxMessageChars) || maxMessageChars < 32) {
    throw new RangeError(
      `maxMessageChars must be an integer >= 32 (received ${String(maxMessageChars)})`,
    );
  }
  if (!Number.isInteger(maxEmbedsPerMessage) || maxEmbedsPerMessage < 1) {
    throw new RangeError(
      `maxEmbedsPerMessage must be an integer >= 1 (received ${String(maxEmbedsPerMessage)})`,
    );
  }

  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.trim().length === 0) {
    return [];
  }

  if (
    unicodeCharLength(normalized) <= maxMessageChars &&
    countExpandableEmbeds(normalized) <= maxEmbedsPerMessage
  ) {
    return [normalized];
  }

  if (!addPartPrefix) {
    return splitDiscordMarkdownCore(normalized, maxMessageChars, maxEmbedsPerMessage);
  }

  // Reserve room for `[999/999]\n` (10 chars; 12 chars handles up to 9999 parts).
  const headerReserve = 12;
  const bodyBudget = Math.max(20, maxMessageChars - headerReserve);
  const rawChunks = splitDiscordMarkdownCore(normalized, bodyBudget, maxEmbedsPerMessage);
  if (rawChunks.length <= 1) {
    return rawChunks;
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => {
    const prefix = `[${idx + 1}/${total}]\n`;
    const combined = `${prefix}${chunk}`;
    if (unicodeCharLength(combined) <= maxMessageChars) {
      return combined;
    }
    return chunk;
  });
}
