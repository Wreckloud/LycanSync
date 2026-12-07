import MarkdownIt from 'markdown-it';

export function markdownHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch { return undefined; }
}

function createMarkdown(breaks: boolean) {
  const markdown = new MarkdownIt({ html: false, linkify: true, breaks });
  markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  markdown.validateLink = url => markdownHttpUrl(url) !== undefined;
  // 图片内容保留文字说明，图片本身统一走应用的附件功能。
  markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
  markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
    return renderer.renderToken(tokens, index, options);
  };
  return markdown;
}

const chat = createMarkdown(true).disable(['table', 'lheading', 'hr', 'code', 'reference']);
// 正文已有 pre-wrap。显式换行只输出一次，避免 HTML 中的换行再加一行。
chat.renderer.rules.softbreak = chat.renderer.rules.hardbreak = () => '<br>';
const document = createMarkdown(false);

export interface DocumentHeading {
  id: string;
  title: string;
  level: 2 | 3;
}

export interface MarkdownDocument {
  html: string;
  headings: DocumentHeading[];
}

export function renderMarkdownDocument(content: string): MarkdownDocument {
  const env = {};
  const tokens = document.parse(content, env);
  const headings: DocumentHeading[] = [];
  const ids = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'heading_open' || token.level !== 0) continue;
    if (token.tag === 'h1') token.attrSet('tabindex', '-1');
    if (token.tag !== 'h2' && token.tag !== 'h3') continue;
    const title = (tokens[index + 1].children ?? [])
      .filter(child => ['text', 'code_inline', 'image'].includes(child.type))
      .map(child => child.content).join('').trim();
    if (!title) continue;
    const base = title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'section';
    let id = base;
    for (let suffix = 2; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
    token.attrSet('id', id);
    token.attrSet('tabindex', '-1');
    headings.push({ id, title, level: token.tag === 'h2' ? 2 : 3 });
  }
  return { html: document.renderer.render(tokens, document.options, env), headings };
}

export function renderMarkdown(content: string): { html: string; plain: boolean } {
  const env = {};
  const tokens = chat.parse(content, env);
  // 无格式的消息保留原空白和单段文本布局，避免改变拖选和紧凑排列。
  const plain = tokens.every(token => ['paragraph_open', 'paragraph_close'].includes(token.type)
    || token.type === 'inline' && token.children?.every(child => ['text', 'softbreak', 'hardbreak'].includes(child.type)
      || ['link_open', 'link_close'].includes(child.type) && child.markup === 'linkify'));
  if (!plain) return { html: chat.renderer.render(tokens, chat.options, env), plain: false };
  const escape = chat.utils.escapeHtml;
  let html = '';
  let position = 0;
  for (const link of chat.linkify.match(content) ?? []) {
    const url = markdownHttpUrl(link.url);
    if (!url) continue;
    html += escape(content.slice(position, link.index));
    html += `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(link.raw)}</a>`;
    position = link.lastIndex;
  }
  return { html: html + escape(content.slice(position)), plain: true };
}
