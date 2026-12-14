import { describe, expect, it } from 'vitest';
import {
  chunkDiscordMessage,
  countExpandableEmbeds,
  unicodeCharLength,
} from '../src/adapters/discord/chunker.js';

function buildRealistic28KbDailyReport(): {
  report: string;
  suppressedUrls: string[];
  previewUrls: string[];
  modelHeadings: string[];
} {
  const suppressedUrls: string[] = [];
  const previewUrls: string[] = [];
  const modelHeadings: string[] = [];

  const sections: string[] = [
    '# 每日视频与图像生成生态技术日报（2026-12-14）',
    '',
    '> 覆盖 Civitai、Hugging Face、GitHub 与开源推理引擎最新动态；所有模型主页均使用 `<url>` 抑制展开，仅作者公开核验预览图与样片保留原生展开。',
    '',
    '## 一、核心趋势速览',
    '',
    '- **视频生成**：多款基于 DiT + Flow Matching 的轻量化开源视频 LoRA 与蒸馏加速权重在 24GB 显存下实现 4–8 步高动态出片，时间一致性与运动幅度较上周明显提升。',
    '- **图像生态**：新一代写实摄影与皮肤微纹理微调模型持续向原生高分辨率演进，配合双编码器提示词理解与低 CFG 蒸馏流程，单图生成延迟稳定在亚秒级。',
    '- **推理与工作流**：ComfyUI 自定义节点与 FP8/GGUF 量化工具链更新频繁，下方附今日可直接复用的参数片段。',
    '',
    '```yaml',
    '# ComfyUI 推荐采样基线配置',
    'sampler: euler',
    'scheduler: beta',
    'steps: 8',
    'cfg: 1.0',
    'quantization: fp8_e4m3fn',
    'notes: "参考 https://example.test/ignored-inside-code-block.png 不会计入 embed"',
    '```',
  ];

  // Section 2 & 3: 20 realistic model cards (~28 KB total) with Chinese + English prose,
  // suppressed model links, and preview media links — including dense 7-link and 6-link single lines.
  sections.push('', '## 二、重点视频模型与运动 LoRA 更新');

  for (let i = 1; i <= 20; i += 1) {
    if (i === 11) {
      sections.push('', '## 三、重点图像底模与风格微调更新');
    }

    const heading = `### ${i}. ModelCard-${String(i).padStart(2, '0')}（${i <= 10 ? '视频生成 / I2V LoRA' : '写实图像 / 细节增强'}）`;
    modelHeadings.push(heading);

    const modelPageUrl = `https://civitai.example.test/models/${100000 + i}?modelVersionId=${500000 + i}`;
    const repoUrl = `https://huggingface.example.test/org-${i}/model-pack-${i}`;
    suppressedUrls.push(modelPageUrl, repoUrl);

    const previewCount = i === 3 || i === 15 ? 7 : i === 10 ? 6 : (i % 3) + 2;
    const cardPreviewLinks: string[] = [];
    for (let p = 1; p <= previewCount; p += 1) {
      const ext = i <= 10 && p % 2 === 0 ? 'mp4' : 'webp';
      const url = `https://cdn.preview.example.test/m${i}/sample-${p}.${ext}`;
      previewUrls.push(url);
      cardPreviewLinks.push(`[${ext === 'mp4' ? '样片' : '样图'}${p}](${url})`);
    }

    const card = [
      heading,
      `- **来源主页**：[Civitai 模型页](<${modelPageUrl}>) · [HuggingFace 镜像](<${repoUrl}>) · 许可：\`Apache-2.0\` / 权重体量：\`${(1.2 + i * 0.35).toFixed(2)} GB\``,
      `- **技术亮点**：第 ${i} 号候选版本采用分阶段高噪/低噪解耦训练策略，结合动态光流损失与多视角一致性约束，在复杂光影过渡、人物肢体连贯度以及长镜头运动稳定性方面相比前代基线降低伪影约 ${12 + i}%。实测在单卡 24GB 显存环境启用 \`fp8_scaled\` 与分段 VAE 解码后，720p 5 秒片段峰值显存可压在 18.4GB 以内，且对中英文混合自然语言提示词均具备稳定响应能力。`,
      `- **推荐参数**：触发词 \`style_v${i}\`，权重 \`0.65–0.85\`，采样 \`euler / simple\`，推理步数 \`${i <= 10 ? '6+6 (High/Low)' : '20'}\`，建议关闭过高 CFG 以免过饱和。`,
      `- **核验预览**：${cardPreviewLinks.join(' · ')}`,
    ].join('\n');

    sections.push('', card);
  }

  // Section 4: Extra reference digest with suppressed links only
  const refLinks: string[] = [];
  for (let r = 1; r <= 18; r += 1) {
    const url = `https://github.example.test/ecosystem/tool-${r}/releases/tag/v1.${r}.0`;
    suppressedUrls.push(url);
    refLinks.push(`- [Ecosystem Tool ${r} v1.${r}.0](<${url}>)：优化节点内存回收与批处理调度，修复高并发队列下的显存碎片问题。`);
  }
  sections.push('', '## 四、生态工具与节点速报', '', ...refLinks);

  const report = sections.join('\n');
  return { report, suppressedUrls, previewUrls, modelHeadings };
}

describe('Discord Markdown chunker (dual char + embed-cap constraints)', () => {
  it('returns empty array for blank input and preserves native Markdown verbatim when within limits', () => {
    expect(chunkDiscordMessage('')).toEqual([]);
    expect(chunkDiscordMessage('   \n\t  ')).toEqual([]);

    const md = [
      '# Daily Digest',
      '',
      '> Keep **bold**, _italic_, `code`, [model](<https://example.test/m1>), and [preview](https://cdn.example.test/1.jpg).',
    ].join('\n');

    const chunks = chunkDiscordMessage(md);
    expect(chunks).toEqual([md]);
    expect(chunks[0]).not.toMatch(/^\[1\//);
  });

  it('accurately counts expandable embeds while excluding suppressed links and code blocks', () => {
    const sample = [
      'Suppressed bare: <https://example.test/a>',
      'Suppressed md: [Civitai](<https://civitai.example.test/models/123>)',
      'Suppressed nested label: [[Flux] Model](<https://civitai.example.test/models/456> "Model")',
      'Inline code ignored: `https://example.test/in-code.png` and ``[x](https://example.test/in-code2.png)``',
      'Expandable md: [图1](https://cdn.example.test/1.jpg) · ![封面](https://cdn.example.test/2.webp)',
      'Expandable parens URL: [Wiki](https://en.wikipedia.org/wiki/AI_(art))',
      'Expandable bare: 参考 https://cdn.example.test/3.mp4，以及 (https://cdn.example.test/4.png)。',
      '```bash',
      'curl https://example.test/fenced-1.png',
      'curl https://example.test/fenced-2.mp4',
      '```',
    ].join('\n');

    // Only the 5 expandable links outside code/suppression count:
    // 1.jpg, 2.webp, AI_(art), 3.mp4, 4.png
    expect(countExpandableEmbeds(sample)).toBe(5);
  });

  it('respects Unicode character length with CJK and astral emoji without splitting grapheme clusters', () => {
    const exact1950 = '🔥'.repeat(1950);
    expect(unicodeCharLength(exact1950)).toBe(1950);
    expect(chunkDiscordMessage(exact1950, { maxMessageChars: 1950 })).toEqual([exact1950]);

    const overLimit = `${'中'.repeat(1945)}👨‍👩‍👧‍👦🇺🇸🚀🚀🚀`;
    const chunks = chunkDiscordMessage(overLimit, { maxMessageChars: 1950 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(1950);
    }
    // Rejoined text must be completely intact (no broken surrogate pairs or split ZWJ emoji)
    expect(chunks.join('')).toBe(overLimit);
    expect(chunks.some((c) => c.includes('👨‍👩‍👧‍👦'))).toBe(true);
    expect(chunks.some((c) => c.includes('🇺🇸'))).toBe(true);
  });

  it('splits a single line with 6+ preview links joined by " · " at separators while preserving every link', () => {
    const links = Array.from(
      { length: 6 },
      (_, idx) => `[样片${idx + 1}](https://cdn.example.test/clip-${idx + 1}.mp4)`,
    );
    const singleLine = `预览：${links.join(' · ')}`;

    const chunks = chunkDiscordMessage(singleLine, {
      maxMessageChars: 1950,
      maxEmbedsPerMessage: 5,
    });

    expect(chunks).toHaveLength(2);
    expect(countExpandableEmbeds(chunks[0]!)).toBe(5);
    expect(countExpandableEmbeds(chunks[1]!)).toBe(1);
    expect(chunks[0]).not.toMatch(/·\s*$/);
    expect(chunks[1]).not.toMatch(/^\s*·/);

    const combined = chunks.join('\n');
    for (const link of links) {
      expect(combined).toContain(link);
    }
  });

  it('splits a single line with 12 preview links into 5 + 5 + 2 without losing any link', () => {
    const links = Array.from(
      { length: 12 },
      (_, idx) => `[图${idx + 1}](https://cdn.example.test/img-${idx + 1}.jpg)`,
    );
    const chunks = chunkDiscordMessage(links.join(' · '), { maxEmbedsPerMessage: 5 });

    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => countExpandableEmbeds(c))).toEqual([5, 5, 2]);
    for (const link of links) {
      expect(chunks.some((c) => c.includes(link))).toBe(true);
    }
  });

  it('does not split a line containing 10 suppressed links when under maxMessageChars', () => {
    const suppressed = Array.from(
      { length: 10 },
      (_, idx) => `[模型${idx + 1}](<https://civitai.example.test/models/${idx + 1}>)`,
    ).join(' · ');

    const chunks = chunkDiscordMessage(suppressed, {
      maxMessageChars: 1950,
      maxEmbedsPerMessage: 5,
    });
    expect(chunks).toEqual([suppressed]);
    expect(countExpandableEmbeds(chunks[0]!)).toBe(0);
  });

  it('never tears Markdown links when splitting oversized lines by character count', () => {
    const links = Array.from(
      { length: 8 },
      (_, idx) => `[Long Model Entry Name #${idx + 1}](<https://civitai.example.test/models/2000${idx + 1}>)`,
    );
    const line = links.join(' · ');

    const chunks = chunkDiscordMessage(line, { maxMessageChars: 220, maxEmbedsPerMessage: 5 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(220);
    }
    for (const link of links) {
      expect(chunks.some((c) => c.includes(link))).toBe(true);
    }
  });

  it('closes and reopens fenced code blocks cleanly across chunks', () => {
    const codeLines = Array.from(
      { length: 25 },
      (_, idx) => `print("line_${idx + 1}: https://example.test/not-an-embed-${idx + 1}.png")`,
    );
    const md = ['## Code Sample', '', '```python', ...codeLines, '```'].join('\n');

    const chunks = chunkDiscordMessage(md, { maxMessageChars: 320, maxEmbedsPerMessage: 5 });
    expect(chunks.length).toBeGreaterThan(2);

    for (const chunk of chunks) {
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(320);
      expect(countExpandableEmbeds(chunk)).toBe(0);
      const opens = (chunk.match(/^```python$/gm) ?? []).length;
      const closes = (chunk.match(/^```$/gm) ?? []).length;
      expect(opens).toBe(1);
      expect(closes).toBe(1);
    }

    const joined = chunks.join('\n');
    for (const line of codeLines) {
      expect(joined).toContain(line);
    }
  });

  it('keeps headings anchored to their body even when embed cap triggers a chunk break', () => {
    const md = [
      '### Card A',
      '[A1](https://cdn.example.test/a1.jpg) · [A2](https://cdn.example.test/a2.jpg) · [A3](https://cdn.example.test/a3.jpg) · [A4](https://cdn.example.test/a4.jpg)',
      '',
      '### Card B',
      '[B1](https://cdn.example.test/b1.jpg) · [B2](https://cdn.example.test/b2.jpg)',
    ].join('\n');

    const chunks = chunkDiscordMessage(md, { maxMessageChars: 1950, maxEmbedsPerMessage: 5 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain('### Card A');
    expect(chunks[0]).not.toContain('### Card B');
    expect(chunks[1]).toMatch(/^### Card B\n/);
    expect(countExpandableEmbeds(chunks[0]!)).toBe(4);
    expect(countExpandableEmbeds(chunks[1]!)).toBe(2);
  });

  it('supports optional addPartPrefix while honoring maxMessageChars', () => {
    const longText = Array.from({ length: 8 }, (_, idx) => `Paragraph ${idx + 1}: ${'A'.repeat(120)}`).join('\n\n');
    const chunks = chunkDiscordMessage(longText, {
      maxMessageChars: 260,
      addPartPrefix: true,
    });
    expect(chunks.length).toBeGreaterThan(2);
    chunks.forEach((chunk, idx) => {
      expect(chunk.startsWith(`[${idx + 1}/${chunks.length}]\n`)).toBe(true);
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(260);
    });
  });

  it('splits a single line with 6 bare URLs separated by spaces without truncating any URL', () => {
    const urls = Array.from({ length: 6 }, (_, idx) => `https://cdn.example.test/bare-${idx + 1}.jpg`);
    const chunks = chunkDiscordMessage(urls.join(' '), { maxEmbedsPerMessage: 5 });

    expect(chunks).toHaveLength(2);
    expect(countExpandableEmbeds(chunks[0]!)).toBe(5);
    expect(countExpandableEmbeds(chunks[1]!)).toBe(1);
    for (const url of urls) {
      expect(chunks.some((c) => c.includes(url))).toBe(true);
    }
  });

  it('keeps a heading anchored when followed immediately by a >1950-char single-line paragraph', () => {
    const heading = '## 超长无换行段落测试';
    const body = '这是一段用于测试超长单行中文切分的连续正文内容，包含标点符号与完整句子。'.repeat(75);
    expect(unicodeCharLength(body)).toBeGreaterThan(2200);

    const chunks = chunkDiscordMessage(`${heading}\n${body}`, { maxMessageChars: 1950 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.startsWith(`${heading}\n`)).toBe(true);
    for (const chunk of chunks) {
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(1950);
    }
    const reconstructedBody = `${chunks[0]!.slice(heading.length + 1)}${chunks[1]!}`;
    expect(reconstructedBody).toBe(body);
  });

  it('chunks a realistic 28 KB multi-section daily report with <= 1950 chars, <= 5 embeds, and zero lost links', () => {
    const { report, suppressedUrls, previewUrls, modelHeadings } = buildRealistic28KbDailyReport();
    const byteSize = Buffer.byteLength(report, 'utf8');
    expect(byteSize).toBeGreaterThanOrEqual(28_000);
    expect(byteSize).toBeLessThanOrEqual(35_000);

    const expectedTotalEmbeds = countExpandableEmbeds(report);
    expect(expectedTotalEmbeds).toBe(previewUrls.length);

    const chunks = chunkDiscordMessage(report, {
      maxMessageChars: 1950,
      maxEmbedsPerMessage: 5,
      addPartPrefix: false,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(8);

    let sumEmbeds = 0;
    for (const chunk of chunks) {
      expect(chunk.trim().length).toBeGreaterThan(0);
      expect(unicodeCharLength(chunk)).toBeLessThanOrEqual(1950);
      const embeds = countExpandableEmbeds(chunk);
      expect(embeds).toBeLessThanOrEqual(5);
      sumEmbeds += embeds;
      // No noisy [i/N] prefix by default
      expect(chunk).not.toMatch(/^\[\d+\/\d+\]\n/);
      // No chunk should end with a dangling heading
      const lastLine = chunk.trimEnd().split('\n').at(-1) ?? '';
      expect(lastLine).not.toMatch(/^#{1,6}\s+/);
      // Code fences must be balanced in every chunk
      const fenceLines = chunk.match(/^ {0,3}```/gm) ?? [];
      expect(fenceLines.length % 2).toBe(0);
    }

    // Zero expandable preview links lost or duplicated
    expect(sumEmbeds).toBe(expectedTotalEmbeds);

    const combined = chunks.join('\n');
    for (const url of suppressedUrls) {
      expect(combined).toContain(`<${url}>`);
    }
    for (const url of previewUrls) {
      expect(combined).toContain(`(${url})`);
    }
    for (const heading of modelHeadings) {
      expect(combined).toContain(heading);
    }
  });
});
