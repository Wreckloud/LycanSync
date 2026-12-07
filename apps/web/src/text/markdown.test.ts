import { expect, it } from 'vitest';
import { renderMarkdown, renderMarkdownDocument } from './markdown';

it('聊天保留普通空白并识别中英文 URL', () => {
  const { html: text } = renderMarkdown('手册 https://example.com/攻略。测试 http://localhost:4173/a');
  expect(text).toContain('href="https://example.com/%E6%94%BB%E7%95%A5"');
  expect(text).toContain('https://example.com/攻略</a>。');
  expect(text).toContain('href="http://localhost:4173/a"');
  expect(renderMarkdown('example.com 或 user@example.com').html).not.toContain('<a ');
  expect(renderMarkdown('第一行  有两个空格\n   下一行')).toEqual({ html: '第一行  有两个空格\n   下一行', plain: true });
});

it('聊天渲染井号标题，保留标签和普通分隔线', () => {
  expect(renderMarkdown('# 集合\n## 时间\n### 地点\n**现在**出发')).toEqual({
    html: '<h1>集合</h1>\n<h2>时间</h2>\n<h3>地点</h3>\n<p><strong>现在</strong>出发</p>\n',
    plain: false,
  });
  expect(renderMarkdown('#集合\n---')).toEqual({ html: '#集合\n---', plain: true });
});

it('用现成解析器渲染列表和代码', () => {
  expect(renderMarkdown('- 第一项\n- 第二项').html).toContain('<ul>\n<li>第一项</li>');
  expect(renderMarkdown('```js\nconst x = "<abc>";\n```').html).toContain('<pre><code class="language-js">const x = &quot;&lt;abc&gt;&quot;;');
});

it('文档正文和大纲共用标题，中文和重名标题各有唯一锚点', () => {
  const { html, headings } = renderMarkdownDocument('# 文档\n\n## **开源** 组件\n\n### 开源 组件\n\n'
    + '## 开源组件\n\n## 开源组件-2\n\n## 开源组件\n\n> ## 引用标题\n\n```md\n## 示例标题\n```');
  expect(headings).toEqual([
    { id: '开源-组件', title: '开源 组件', level: 2 },
    { id: '开源-组件-2', title: '开源 组件', level: 3 },
    { id: '开源组件', title: '开源组件', level: 2 },
    { id: '开源组件-2', title: '开源组件-2', level: 2 },
    { id: '开源组件-3', title: '开源组件', level: 2 },
  ]);
  expect(html).toContain('<h1 tabindex="-1">文档</h1>');
  expect(html).toContain('<h3 id="开源-组件-2" tabindex="-1">开源 组件</h3>');
});

it('原始 HTML 与图片只显示文字，外部链接限 HTTP(S)', () => {
  const { html } = renderMarkdown('[手册](https://example.com/) [本地文件](file:///notes) [相对路径](/account)\n'
    + '![外部图片](https://example.com/image.png) <img src="https://example.com/other.png">');
  expect(html.match(/<a\s/g)).toHaveLength(2);
  expect(html).toContain('href="https://example.com/" target="_blank" rel="noopener noreferrer"');
  expect(html).toContain('外部图片');
  expect(html).toContain('&lt;img');
  expect(html).not.toContain('<img');
});
