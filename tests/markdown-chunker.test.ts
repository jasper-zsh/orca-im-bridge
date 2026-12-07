import { describe, expect, it } from 'vitest';
import {
  chunkMarkdown,
  DEFAULT_MAX_MARKDOWN_BYTES,
  utf8ByteLength,
} from '../src/utils/markdown-chunker.js';

function buildTable(headers: string[], rows: string[][]): string {
  const headerLine = `| ${headers.join(' | ')} |`;
  const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
  const rowLines = rows.map((row) => `| ${row.join(' | ')} |`);
  return [headerLine, sepLine, ...rowLines].join('\n');
}

function expectValidUtf8(chunk: string): void {
  expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk);
}

describe('markdown-chunker', () => {
  it('handles empty input and validates maxBytes', () => {
    expect(chunkMarkdown('')).toEqual([]);
    expect(() => chunkMarkdown('hello', { maxBytes: 0 })).toThrow(RangeError);
    expect(() => chunkMarkdown('hello', { maxBytes: 3 })).toThrow(RangeError);
    expect(() => chunkMarkdown('hello', { maxBytes: -10 })).toThrow(RangeError);
    expect(() => chunkMarkdown('hello', { maxBytes: 12.5 })).toThrow(RangeError);
    expect(() => chunkMarkdown('hello', { maxBytes: Number.NaN })).toThrow(RangeError);
  });

  it('returns short and exact-boundary messages unchanged on single-chunk fast path', () => {
    const shortMsg = '# Summary\r\n\r\n| Col1 | Col2 |\r\n| --- | --- |\r\n| a | b |\r\n\r\nTrailing  ';
    expect(chunkMarkdown(shortMsg)).toEqual([shortMsg]);

    const exact = 'a'.repeat(DEFAULT_MAX_MARKDOWN_BYTES);
    expect(utf8ByteLength(exact)).toBe(DEFAULT_MAX_MARKDOWN_BYTES);
    expect(chunkMarkdown(exact)).toEqual([exact]);

    const exactCjk = '汉'.repeat(100);
    expect(utf8ByteLength(exactCjk)).toBe(300);
    expect(chunkMarkdown(exactCjk, { maxBytes: 300 })).toEqual([exactCjk]);
  });

  it('splits CJK-heavy Markdown where JS .length < 4096 but UTF-8 byte length > 4096', () => {
    // 1800 CJK chars => .length is ~1850 (< 4096), UTF-8 bytes > 5400 (> 4096).
    const lines = Array.from({ length: 30 }, (_, idx) => `- 第${idx + 1}条记忆摘要：${'中文'.repeat(25)}完成同步。`);
    const doc = lines.join('\n');
    expect(doc.length).toBeLessThan(4096);
    expect(utf8ByteLength(doc)).toBeGreaterThan(4096);

    const chunks = chunkMarkdown(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(DEFAULT_MAX_MARKDOWN_BYTES);
      expectValidUtf8(chunk);
    }
    expect(chunks.join('\n')).toBe(doc);
  });

  it('preserves table headers across split Hemory-style 6-table CJK reports with no orphan headers or dangling headings', () => {
    const tables = Array.from({ length: 6 }, (_, tIdx) => {
      const title = tIdx % 2 === 0 ? `## 表 ${tIdx + 1}：项目记忆汇总` : `**表 ${tIdx + 1}：周度明细**：`;
      const rowCount = tIdx === 0 ? 4 : 18; // Table 1 small (stays intact), others large
      const headers = ['模块', '状态', '关键变更与说明'];
      const rows = Array.from({ length: rowCount }, (_, rIdx) => [
        `模块-${tIdx + 1}-${rIdx + 1}`,
        rIdx % 3 === 0 ? '已完成' : '进行中',
        `T${tIdx + 1}R${rIdx + 1}: 完成企业微信长连接表格分片与多字节边界校验记录`,
      ]);
      return {
        title,
        headerLine: `| ${headers.join(' | ')} |`,
        sepLine: '| --- | --- | --- |',
        rows: rows.map((r) => `| ${r.join(' | ')} |`),
        markdown: `${title}\n\n${buildTable(headers, rows)}`,
      };
    });

    const report = `# Hemory 每周汇总报告\n\n${tables.map((t) => t.markdown).join('\n\n')}`;
    const chunks = chunkMarkdown(report, { maxBytes: 1200 });

    expect(chunks.length).toBeGreaterThan(4);

    // Every chunk strictly obeys byte limit and UTF-16 validity
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(1200);
      expectValidUtf8(chunk);

      // No chunk may end with an orphan table separator or a dangling heading
      const trimmedLines = chunk.trimEnd().split('\n');
      const lastLine = trimmedLines[trimmedLines.length - 1] ?? '';
      expect(lastLine).not.toMatch(/^\|\s*---/);
      expect(lastLine).not.toMatch(/^##?\s+/);
      expect(lastLine).not.toMatch(/^\*\*表\s+\d+/);
    }

    // Small Table 1 should remain completely intact in chunk 0
    expect(chunks[0]).toContain(tables[0]!.markdown);

    // Every data row across all 6 tables must appear once in exact order,
    // and every split chunk containing rows must also carry its header+separator
    const observedRows: string[] = [];
    for (const chunk of chunks) {
      const chunkLines = chunk.split('\n');
      for (let i = 0; i < chunkLines.length; i += 1) {
        const line = chunkLines[i]!;
        const match = /^\| 模块-(\d+)-(\d+) \|/.exec(line);
        if (match) {
          observedRows.push(line);
          const tableIdx = Number(match[1]) - 1;
          const expectedHeader = tables[tableIdx]!.headerLine;
          const expectedSep = tables[tableIdx]!.sepLine;
          // Header + separator must appear before this row in the same chunk
          const headerPos = chunkLines.lastIndexOf(expectedHeader, i - 1);
          expect(headerPos).toBeGreaterThanOrEqual(0);
          expect(chunkLines[headerPos + 1]).toBe(expectedSep);
        }
      }
    }

    const expectedAllRows = tables.flatMap((t) => t.rows);
    expect(observedRows).toEqual(expectedAllRows);
  });

  it('handles escaped pipes, alignment colons, zero-row tables, horizontal rules, and pipes inside code blocks', () => {
    const md = [
      'Title Under Setext',
      '---',
      '',
      '```markdown',
      '| fake | table | inside | code |',
      '| :--- | :---: | ---: | --- |',
      '| row1 | a | b | c |',
      '| row2 | a | b | c |',
      '```',
      '',
      '| 表达式 | 对齐 |',
      '| :--- | ---: |',
      '| `a \\| b` | 100 |',
      '| `c \\| d` | 200 |',
      '| `e \\| f` | 300 |',
      '| `g \\| h` | 400 |',
      '| `i \\| j` | 500 |',
      '| `k \\| l` | 600 |',
      '| `m \\| n` | 700 |',
      '| `o \\| p` | 800 |',
      '| `q \\| r` | 900 |',
      '',
      '---',
      '',
      '| 空表头A | 空表头B |',
      '| --- | --- |',
    ].join('\n');

    const chunks = chunkMarkdown(md, { maxBytes: 180 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(180);
    }

    // Setext heading should NOT trigger repeating "| :--- |" or treat "Title Under Setext" as a table header
    expect(chunks[0]).toContain('Title Under Setext\n---');

    // Escaped pipe table splits must repeat its header+separator
    const chunksWithEscapedRows = chunks.filter((c) => c.includes('\\|'));
    expect(chunksWithEscapedRows.length).toBeGreaterThan(1);
    for (const chunk of chunksWithEscapedRows) {
      expect(chunk).toContain('| 表达式 | 对齐 |\n| :--- | ---: |');
    }

    // Code block pipe rows must NOT gain a markdown table separator duplication outside the code fence
    const allTextJoined = chunks.join('\n');
    expect(allTextJoined).toContain('| 空表头A | 空表头B |\n| --- | --- |');
  });

  it('closes and reopens fenced code blocks across split chunks for backtick and tilde fences', () => {
    const tsLines = Array.from({ length: 18 }, (_, i) => `console.log("row-${i + 1}: 企业微信日志记录");`);
    const pyLines = Array.from({ length: 14 }, (_, i) => `print("item_${i + 1}_数据统计")`);
    const md = [
      '### Code Sample 1',
      '',
      '```typescript',
      ...tsLines,
      '```',
      '',
      '~~~python',
      ...pyLines,
      '~~~',
    ].join('\n');

    const chunks = chunkMarkdown(md, { maxBytes: 320 });
    expect(chunks.length).toBeGreaterThan(3);

    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(320);

      // Every opened ```typescript fence in a chunk must be balanced by a closing ```
      const backtickOpeners = (chunk.match(/^```typescript$/gm) ?? []).length;
      const backtickClosers = (chunk.match(/^```$/gm) ?? []).length;
      expect(backtickOpeners).toBe(backtickClosers);

      // Every opened ~~~python fence in a chunk must be balanced by a closing ~~~
      const tildeOpeners = (chunk.match(/^~~~python$/gm) ?? []).length;
      const tildeClosers = (chunk.match(/^~~~$/gm) ?? []).length;
      expect(tildeOpeners).toBe(tildeClosers);
    }

    // Verify all code lines preserved without loss
    const combined = chunks.join('\n');
    for (const line of [...tsLines, ...pyLines]) {
      expect(combined).toContain(line);
    }
  });

  it('splits oversized lines inside code fences and unclosed fences safely', () => {
    const longCodeLine = `const payload = "${'数据'.repeat(60)}";`;
    const md = ['```js', longCodeLine, 'const end = true;', '```', '', '```text', 'unclosed tail line 1', 'unclosed tail line 2'].join('\n');

    const chunks = chunkMarkdown(md, { maxBytes: 120 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(120);
      expectValidUtf8(chunk);
    }

    const reconstructedJs = chunks
      .filter((c) => c.includes('```js'))
      .map((c) => c.replace(/^```js\n/, '').replace(/\n```$/, ''))
      .join('');
    expect(reconstructedJs).toContain('数据'.repeat(60));
    expect(chunks.join('\n')).toContain('unclosed tail line 2');
  });

  it('safely splits oversized single lines (URLs, CJK, 4-byte emoji, ZWJ emoji, and huge table rows) on UTF-8 boundaries', () => {
    const hugeUrl = `https://example.com/report?token=${'abcd1234'.repeat(40)}`;
    const hugeCjk = '中'.repeat(120);
    const hugeEmoji = '🚀'.repeat(40);
    const hugeZwj = '👨‍👩‍👧‍👦'.repeat(12);
    const hugeTableRow = `| 项目A | ${'超长单元格内容'.repeat(25)} |`;
    const hugeTable = `| 名称 | 详情 |\n| --- | --- |\n${hugeTableRow}\n| 项目B | 正常行 |`;

    for (const sample of [hugeUrl, hugeCjk, hugeEmoji, hugeZwj]) {
      const chunks = chunkMarkdown(sample, { maxBytes: 80 });
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(80);
        expect(utf8ByteLength(chunk)).toBeGreaterThan(0);
        expectValidUtf8(chunk);
      }
      expect(chunks.join('')).toBe(sample);
    }

    // ZWJ emoji cluster integrity when maxBytes >= cluster byte size (25 bytes)
    const zwjChunks = chunkMarkdown(hugeZwj, { maxBytes: 60 });
    expect(zwjChunks.join('')).toBe(hugeZwj);
    for (const chunk of zwjChunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(60);
      // 60 bytes holds two 25-byte ZWJ clusters (50 bytes), never splits mid-cluster
      expect(chunk.match(/👨‍👩‍👧‍👦/g)?.length).toBe(2);
    }

    // Oversized single table row repeats header+separator on every slice
    const tableChunks = chunkMarkdown(hugeTable, { maxBytes: 120 });
    expect(tableChunks.length).toBeGreaterThan(2);
    for (const chunk of tableChunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(120);
      expect(chunk).toContain('| 名称 | 详情 |\n| --- | --- |');
      expectValidUtf8(chunk);
    }
    expect(tableChunks[tableChunks.length - 1]).toContain('| 项目B | 正常行 |');
  });

  it('handles extreme table where header+separator leaves minimal room without infinite loops', () => {
    const hugeHeader = `| ${'表头列'.repeat(15)} | ${'第二列'.repeat(15)} |`;
    const sep = '| --- | --- |';
    const row = '| 数值一 | 数值二 |';
    const md = `${hugeHeader}\n${sep}\n${row}`;

    const chunks = chunkMarkdown(md, { maxBytes: 80 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(80);
      expectValidUtf8(chunk);
    }
    expect(chunks.join('\n')).toContain(row);
  });

  it('normalizes CRLF line endings when splitting across chunks and prefers blank-line boundaries', () => {
    const p1 = `第一段：${'甲'.repeat(40)}`;
    const p2 = `第二段：${'乙'.repeat(40)}`;
    const p3 = `第三段：${'丙'.repeat(40)}`;
    const crlf = `${p1}\r\n\r\n${p2}\r\n\r\n${p3}`;

    const chunks = chunkMarkdown(crlf, { maxBytes: 160 });
    expect(chunks).toEqual([p1, p2, p3]);
  });

  it('never leaves an orphan heading when heading + fullTable > maxBytes even if fullTable <= maxBytes', () => {
    const md = [
      '## Table Title 标题',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| r1 | data_1 |',
      '| r2 | data_2 |',
      '| r3 | data_3 |',
    ].join('\n');

    // Heading = 21 bytes, fullTable = 69 bytes, maxBytes = 80 (< 21 + 2 + 69 = 92)
    const chunks = chunkMarkdown(md, { maxBytes: 80 });
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toContain('## Table Title 标题');
    expect(chunks[0]).toContain('| r1 | data_1 |');
    expect(chunks[1]).toContain('| 列A | 列B |\n| --- | --- |');
    expect(chunks[1]).toContain('| r3 | data_3 |');
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(80);
    }
  });
});
