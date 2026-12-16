'use strict';
let checkedFragment;
let generation = 0;
let previewController;
let manualInstruction;
// 保留片段以支持安装后刷新；片段不会随 HTTP 请求或 Referer 发往服务器。
const status = document.getElementById('status');
const open = document.getElementById('open');
const retry = document.getElementById('retry');
const error = document.getElementById('error');
const defaultPageTitle = document.title;
const instruction = document.getElementById('instruction');
const linkDetails = ['title', 'kind', 'subtitle', 'registration', 'instruction'].map(id => {
  const element = document.getElementById(id);
  return { element, initial: element.textContent };
});
const kinds = {
  ACTIVATE: { label: '激活服务器', entry: '首次激活服主', subtitle: '确认后将创建服主账号。此链接仅供服主本人使用，请勿转发。' },
  OWNER_LOGIN: { label: '服主登录', entry: '服主登录', subtitle: '确认后其他设备会退出登录，待确认的服主转让也会取消。请勿转发此链接。' },
  INVITE: { label: '注册邀请', entry: '更多', subtitle: '确认后将创建本服账号。注册后，请打开朋友发来的入群链接。' },
  RECOVERY: { label: '恢复登录', entry: '更多', subtitle: '确认后将登录原账号，其他设备会退出登录。请勿转发此链接。' },
};
const labels = {
  PENDING: '链接有效，请在 Windows 应用中确认。',
  COMPLETED: '此链接已使用。如需恢复登录，请联系服主。',
  EXPIRED: '此链接已过期，请向发送者索取新链接。',
  REVOKED: '此链接已撤销，请联系发送者。',
};
document.getElementById('server').textContent = location.host;

open.addEventListener('click', () => {
  if (open.disabled || checkedFragment !== location.hash) return;
  instruction.textContent = manualInstruction;
  location.href = `lycansync://access?server=${encodeURIComponent(location.origin)}${checkedFragment}`;
});
document.getElementById('download').addEventListener('click', () => {
  instruction.textContent = '安装完成后，回到本页点「打开应用」继续。';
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
  for (const { element, initial } of linkDetails) element.textContent = initial;
  const fields = new URLSearchParams(currentFragment.slice(1));
  const token = fields.get('token') ?? '';
  const groupCode = fields.get('group') ?? '';
  if (fields.size === 1 && /^[A-Za-z0-9_-]{16}$/.test(groupCode)) {
    document.getElementById('title').textContent = '群组邀请';
    document.getElementById('subtitle').textContent = '请在 Windows 应用中登录本服账号，确认加入群组。';
    document.title = 'LycanSync · 群组邀请';
    status.textContent = '还没有本服账号？';
    document.getElementById('registration').textContent = '先问群主能否邀请你注册进群。也可以向服主索取注册邀请，注册后再打开这条链接。';
    manualInstruction = '应用没打开？登录后点「＋」→「加入群聊」，粘贴这条链接。';
    open.disabled = false;
    retry.disabled = false;
    return;
  }
  if (fields.size !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    status.textContent = '链接不完整，请从原消息中复制完整链接再试。';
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
    const kind = kinds[result.kind];
    const groupInvite = result.kind === 'INVITE' && typeof result.groupName === 'string' && result.groupName.length > 0;
    const label = groupInvite ? '新人邀请' : kind.label;
    document.getElementById('title').textContent = result.serverName;
    document.getElementById('kind').textContent = `· ${label}`;
    document.title = `LycanSync · ${label}`;
    status.textContent = labels[result.status];
    if (result.status === 'PENDING') {
      document.getElementById('subtitle').textContent = groupInvite
        ? `注册后会直接加入「${result.groupName}」。此链接只能使用一次。` : kind.subtitle;
      manualInstruction = `应用没打开？在登录页点「${kind.entry}」，粘贴这条链接。`;
    } else if (result.kind === 'OWNER_LOGIN') {
      status.textContent = '登录链接已失效，请在服务器终端重新生成。';
    } else if (result.kind === 'ACTIVATE') {
      status.textContent = result.status === 'COMPLETED'
        ? '此激活链接已使用，请使用服主账号登录。' : '激活链接已失效，请在服务器上获取新的激活链接。';
    }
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
