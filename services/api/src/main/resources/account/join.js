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
const registration = document.getElementById('registration');
const title = document.getElementById('title');
const defaultTitle = title.textContent;
const kindLabel = document.getElementById('kind');
const kinds = {
  ACTIVATE: { label: '激活服务器', entry: '首次激活服主', message: '确认后将创建服主账号。请勿转发此链接。' },
  OWNER_LOGIN: { label: '服主登录', entry: '服主登录', message: '登录后其他设备会退出，待确认的服主转让也会取消。请勿转发此链接。' },
  INVITE: { label: '注册邀请', entry: '更多', message: '在应用中创建账号后，用朋友发来的入群链接加入群组。' },
  RECOVERY: { label: '恢复登录', entry: '更多', message: '恢复登录后，其他设备会退出登录。请勿转发此链接。' },
};
const inactiveMessages = {
  COMPLETED: '此链接已使用。如需恢复登录，请联系服主。',
  EXPIRED: '此链接已过期，请向发送者索取新链接。',
  REVOKED: '此链接已撤销，请联系发送者。',
};
const credential = /^[A-Za-z0-9_-]{43}$/;
const oldGroupCode = /^[A-Za-z0-9_-]{16}$/;
document.getElementById('server').textContent = location.host;

open.addEventListener('click', () => {
  if (open.disabled || checkedFragment !== location.hash) return;
  instruction.textContent = manualInstruction;
  location.href = `lycansync://access?server=${encodeURIComponent(location.origin)}${checkedFragment}`;
});
document.getElementById('download').addEventListener('click', () => {
  if (!open.disabled) instruction.textContent = '安装完成后，回到本页点「打开应用」。';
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
  title.textContent = defaultTitle;
  kindLabel.textContent = '';
  instruction.textContent = '';
  registration.hidden = true;
  const fields = new URLSearchParams(currentFragment.slice(1));
  const token = fields.get('token') ?? '';
  const groupCode = fields.get('group') ?? '';
  if (fields.size === 1 && oldGroupCode.test(groupCode)) {
    title.textContent = '群组邀请';
    document.title = 'LycanSync · 群组邀请';
    status.textContent = '旧邀请码已失效，请索取新链接。';
    return;
  }
  const groupInvite = fields.size === 1 && credential.test(groupCode);
  if (!groupInvite && (fields.size !== 1 || !credential.test(token))) {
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
      credentials: 'omit', cache: 'no-store', body: JSON.stringify({ token: groupInvite ? groupCode : token }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    const result = await response.json().catch(() => { throw new Error('服务器暂时无法检查链接，请稍后重试。'); });
    if (task !== generation) return;
    if (!response.ok) throw new Error(result.detail || '无法检查链接，请稍后重试。');
    const pending = result?.status === 'PENDING';
    if (!result || !Object.hasOwn(kinds, result.kind) || (!pending && !Object.hasOwn(inactiveMessages, result.status)) || typeof result.serverName !== 'string') {
      throw new Error('链接状态无法确认，请稍后重试。');
    }
    if (groupInvite && (result.kind !== 'INVITE' || typeof result.groupId !== 'string' || !result.groupId
        || typeof result.registrationAllowed !== 'boolean')) {
      throw new Error('链接状态无法确认，请稍后重试。');
    }
    const kind = kinds[result.kind];
    const groupName = typeof result.groupName === 'string' ? result.groupName : '';
    const label = groupInvite ? '群组邀请' : result.kind === 'INVITE' && groupName ? '新人邀请' : kind.label;
    title.textContent = result.serverName;
    kindLabel.textContent = `· ${label}`;
    document.title = `LycanSync · ${label}`;
    if (pending) {
      if (groupInvite) {
        status.textContent = result.registrationAllowed
          ? `登录本服账号后确认加入「${groupName}」，新朋友也可以注册并加入。`
          : `请使用本服已有账号登录后确认加入「${groupName}」。`;
        manualInstruction = '应用没打开？在登录页点「更多」，粘贴这条链接。';
      } else {
        status.textContent = groupName
          ? `注册后直接加入「${groupName}」。邀请仅限使用一次。` : kind.message;
        manualInstruction = `应用没打开？在登录页点「${kind.entry}」，粘贴这条链接。`;
      }
    } else if (result.kind === 'OWNER_LOGIN') {
      status.textContent = '登录链接已失效，请在服务器终端重新生成。';
    } else if (result.kind === 'ACTIVATE') {
      status.textContent = result.status === 'COMPLETED'
        ? '此激活链接已使用，请使用服主账号登录。' : '激活链接已失效，请在服务器上获取新的激活链接。';
    } else {
      status.textContent = groupInvite && result.status === 'COMPLETED' ? '邀请次数已用完，请向邀请人索取新链接。' : inactiveMessages[result.status];
    }
    open.disabled = !pending;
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
