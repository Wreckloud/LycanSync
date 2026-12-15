'use strict';
let checkedFragment;
let generation = 0;
let previewController;
// 保留片段以支持安装后刷新；片段不会随 HTTP 请求或 Referer 发往服务器。
const status = document.getElementById('status');
const open = document.getElementById('open');
const retry = document.getElementById('retry');
const error = document.getElementById('error');
const defaultPageTitle = document.title;
const headings = ['title', 'kind', 'subtitle'].map(id => {
  const element = document.getElementById(id);
  return { element, initial: element.textContent };
});
const kinds = {
  ACTIVATE: { label: '激活服务器', subtitle: '开启你的朋友小天地' },
  OWNER_LOGIN: { label: '服主登录', subtitle: '仅供服主本人使用，请勿转发' },
  INVITE: { label: '邀请加入', subtitle: '和朋友一起开黑，一起看' },
  RECOVERY: { label: '恢复登录', subtitle: '回到你的朋友身边' },
};
const labels = { PENDING: '链接有效，请在应用中确认。', COMPLETED: '此链接已使用。如需恢复登录，请联系服主。', EXPIRED: '此链接已过期，请联系服主重新生成。', REVOKED: '此链接已撤销，请联系服主。' };
document.getElementById('server').textContent = location.host;

open.addEventListener('click', () => {
  if (open.disabled || checkedFragment !== location.hash) return;
  location.href = `lycansync://access?server=${encodeURIComponent(location.origin)}${checkedFragment}`;
});
document.getElementById('download').addEventListener('click', () => {
  document.getElementById('instruction').textContent = '安装完成后，点击本页“打开应用”继续。';
});
retry.addEventListener('click', checkLink);
// 浏览器可能复用同一网页，只更换片段；新链接必须重新核验，不能沿用旧状态。
window.addEventListener('hashchange', checkLink);
checkLink();

async function checkLink() {
  const currentFragment = location.hash;
  if (retry.disabled && currentFragment === checkedFragment) return;
  checkedFragment = currentFragment;
  const task = ++generation;
  previewController?.abort();
  previewController = undefined;
  retry.disabled = true;
  retry.hidden = true;
  open.disabled = true;
  error.textContent = '';
  document.title = defaultPageTitle;
  for (const { element, initial } of headings) element.textContent = initial;
  const fields = new URLSearchParams(currentFragment.slice(1));
  const token = fields.get('token') ?? '';
  const groupCode = fields.get('group') ?? '';
  if (fields.size === 1 && /^[A-Za-z0-9_-]{16}$/.test(groupCode)) {
    document.getElementById('title').textContent = '群组邀请';
    document.getElementById('kind').textContent = '· 加入群组';
    document.getElementById('subtitle').textContent = '打开应用，用本服账号确认加入。';
    document.title = 'LycanSync · 加入群组';
    status.textContent = '还没有本服账号？请向服主获取注册邀请。';
    open.disabled = false;
    retry.disabled = false;
    return;
  }
  if (fields.size !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    status.textContent = '链接不完整，请重新打开收到的邀请。';
    retry.disabled = false;
    return;
  }
  status.textContent = '正在检查链接…';
  const request = new AbortController();
  previewController = request;
  try {
    const response = await fetch('/api/auth/access/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'omit', cache: 'no-store', body: JSON.stringify({ token }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    const result = await response.json().catch(() => { throw new Error('服务器暂时无法检查链接，请稍后重试。'); });
    if (task !== generation) return;
    if (!response.ok) throw new Error(result.detail || '无法检查链接，请稍后重试。');
    if (!result || !Object.hasOwn(kinds, result.kind) || !Object.hasOwn(labels, result.status) || typeof result.serverName !== 'string') {
      throw new Error('链接状态无法确认，请稍后重试。');
    }
    document.getElementById('title').textContent = result.serverName;
    document.getElementById('kind').textContent = `· ${kinds[result.kind].label}`;
    document.getElementById('subtitle').textContent = result.kind === 'INVITE' && typeof result.groupName === 'string' && result.groupName
      ? `注册后直接加入「${result.groupName}」` : kinds[result.kind].subtitle;
    document.title = `LycanSync · ${kinds[result.kind].label}`;
    status.textContent = result.kind === 'OWNER_LOGIN' && result.status !== 'PENDING'
      ? '登录链接已失效，请在服务器终端重新生成。' : labels[result.status];
    open.disabled = result.status !== 'PENDING';
    retry.hidden = true;
  } catch (exception) {
    if (task !== generation) return;
    status.textContent = '链接检查未完成';
    error.textContent = exception instanceof Error && exception.name === 'Error' ? exception.message : '无法连接服务器，请检查网络后重试。';
    retry.hidden = false;
  } finally {
    if (task === generation) {
      retry.disabled = false;
      previewController = undefined;
    }
  }
}
