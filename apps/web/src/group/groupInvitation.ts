const groupCode = /^[A-Za-z0-9_-]{43}$/;
const oldGroupCode = /^[A-Za-z0-9_-]{16}$/;
const invalidInput = '请输入完整的入群链接或邀请码。';
const expiredCode = '旧邀请码已失效，请索取新链接。';

export function groupInvitationUrl(server: string, code: string) {
  return new URL(`/join#group=${encodeURIComponent(code)}`, server).href;
}

export function groupCodeFromInput(input: string, server: string) {
  const value = input.trim();
  if (groupCode.test(value)) return value;
  if (oldGroupCode.test(value)) throw new Error(expiredCode);
  let link: URL;
  try { link = new URL(value); }
  catch { throw new Error(invalidInput); }
  const hash = new URLSearchParams(link.hash.slice(1));
  const code = hash.get('group') ?? '';
  if (link.pathname !== '/join' || link.username || link.password || link.search || hash.size !== 1) {
    throw new Error(invalidInput);
  }
  if (link.origin !== server) throw new Error('此邀请来自其他服务器，请登录该服务器后重试。');
  if (oldGroupCode.test(code)) throw new Error(expiredCode);
  if (!groupCode.test(code)) throw new Error(invalidInput);
  return code;
}
