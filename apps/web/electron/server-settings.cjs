const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { writeSettings } = require('./write-settings.cjs');

function serverUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw new Error('请填写有效的 HTTPS 服务器地址。');
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('请填写有效的 HTTPS 服务器地址。'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !['http:', 'https:'].includes(url.protocol)
      || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('请输入 HTTPS 服务器地址，不要附带路径、用户名或密码。本机开发地址可使用 HTTP。');
  }
  return url.origin;
}

function loadServerSettings({ packaged, userDirectory, resourcesDirectory, developmentUrl }) {
  // 显式开发地址独立生效，不依赖另一套本机或安装包配置能否读取。
  if (!packaged && developmentUrl) return serverUrl(developmentUrl);
  const userFile = resolve(userDirectory, 'server-config.json');
  const localFile = resolve(resourcesDirectory, 'server-config.local.json');
  // 用户选择优先于安装包默认值，升级只替换默认值。
  const file = existsSync(userFile) ? userFile : !packaged && existsSync(localFile)
    ? localFile : resolve(resourcesDirectory, 'server-config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  return serverUrl(config.apiUrl);
}

async function saveServerSettings(userDirectory, value) {
  const apiUrl = serverUrl(value);
  const file = resolve(userDirectory, 'server-config.json');
  await writeSettings(file, `${JSON.stringify({ apiUrl }, null, 2)}\n`);
  return apiUrl;
}

module.exports = { serverUrl, loadServerSettings, saveServerSettings };
