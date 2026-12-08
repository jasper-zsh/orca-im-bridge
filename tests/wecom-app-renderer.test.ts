import { describe, expect, it } from 'vitest';
import {
  chunkPlainText,
  renderMarkdownForWeChatPlugin,
} from '../src/adapters/wecom-app/index.js';
import { utf8ByteLength } from '../src/utils/markdown-chunker.js';

describe('WeCom self-built app WeChat Plugin text renderer & UTF-8 chunker', () => {
  it('renders Markdown headings, lists, links, tables, and code fences cleanly for WeChat Plugin', () => {
    const md = [
      '# Daily Summary',
      '',
      '## Key Items',
      '- **Status**: `healthy`',
      '- Details at [Release Notes](https://example.com/releases)',
      '',
      '> Reminder: check alerts',
      '',
      '| Service | Latency |',
      '| --- | --- |',
      '| API | 42ms |',
      '| Worker | 18ms |',
      '',
      '```bash',
      'echo "ok"',
      '```',
    ].join('\n');

    const rendered = renderMarkdownForWeChatPlugin(md);
    expect(rendered).toContain('【Daily Summary】');
    expect(rendered).toContain('▍Key Items');
    expect(rendered).toContain('• Status: healthy');
    expect(rendered).toContain('Release Notes (https://example.com/releases)');
    expect(rendered).toContain('│ Reminder: check alerts');
    expect(rendered).toContain('• Service: API | Latency: 42ms');
    expect(rendered).toContain('  echo "ok"');
    expect(rendered).not.toContain('**');
    expect(rendered).not.toContain('```');
  });

  it('chunks long Chinese UTF-8 text strictly within 2000 bytes without corrupting characters', () => {
    const paragraph = '这是一段用于测试企业微信自建应用微信插件纯文本发送长度上限的中文内容，包含标点符号与数字123456。';
    const longText = Array.from({ length: 50 }, (_, idx) => `第${idx + 1}条：${paragraph}`).join('\n');
    expect(utf8ByteLength(longText)).toBeGreaterThan(6000);

    const chunks = chunkPlainText(longText, { maxBytes: 2000 });
    expect(chunks.length).toBeGreaterThan(3);

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(2000);
      expect(chunk.startsWith(`[${i + 1}/${chunks.length}]\n`)).toBe(true);
      expect(chunk).not.toContain('\uFFFD');
    }

    const reassembled = chunks.map((c) => c.replace(/^\[\d+\/\d+\]\n/, '')).join('\n');
    expect(reassembled).toContain('第1条：');
    expect(reassembled).toContain('第50条：');
  });
});
