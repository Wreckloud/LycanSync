const { execFile } = require('node:child_process');
const { win32 } = require('node:path');

const captureAccessPrompt = {
  type: 'question', title: '尝试无黄框共享',
  message: '这个游戏以管理员身份运行',
  detail: '点击「继续授权」后，Windows 会询问是否允许采集组件使用管理员权限。LycanSync 会尝试无黄框采集，不会开启长期授权。\n\n跳过也会继续共享这个窗口，Win10 可能显示系统黄框。',
  buttons: ['跳过并共享', '继续授权'], defaultId: 0, cancelId: 0, noLink: true,
};

function createCaptureAccess({ executablePath, confirmTemporaryAccess, runFile = execFile, platform = process.platform }) {
  let preparing;
  let changing = false;

  function run(operation, timeout = 15_000) {
    if (platform !== 'win32' || !win32.isAbsolute(executablePath)) return Promise.reject(new Error('captureAccessUnavailable'));
    return new Promise((resolve, reject) => {
      runFile(executablePath, ['--capture-access', operation], {
        cwd: win32.dirname(executablePath), windowsHide: true, timeout, maxBuffer: 16 * 1024,
      }, (error, stdout) => {
        if (error) {
          const code = error.code === 1223 ? 'captureAccessCancelled'
            : error.code === 3 && operation === 'prepare' ? 'captureAccessConsentRequired' : 'captureAccessUnavailable';
          reject(new Error(code));
          return;
        }
        resolve(stdout);
      });
    });
  }

  async function status() {
    const raw = await run('status');
    let value;
    try { value = JSON.parse(raw); } catch { throw new Error('captureAccessStatusInvalid'); }
    if (typeof value?.enabled !== 'boolean' || typeof value.available !== 'boolean') throw new Error('captureAccessStatusInvalid');
    return { enabled: value.enabled, available: value.available };
  }

  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('captureAccessArgumentsInvalid');
    if (changing || preparing) throw new Error('captureAccessBusy');
    changing = true;
    try {
      await run(enabled ? 'enable' : 'disable', 180_000);
      const updated = await status();
      if (updated.enabled !== enabled) throw new Error('captureAccessChangeUnconfirmed');
      return updated;
    } finally { changing = false; }
  }

  function prepare(signal) {
    if (changing) return Promise.reject(new Error('captureAccessBusy'));
    if (!preparing) preparing = run('prepare').catch(async error => {
      if (error.message !== 'captureAccessConsentRequired') throw error;
      if (signal?.aborted || !await confirmTemporaryAccess?.(signal) || signal?.aborted) {
        throw new Error('captureAccessCancelled');
      }
      await run('prepare-interactive', 180_000);
    }).finally(() => { preparing = undefined; });
    return preparing;
  }

  return { status, setEnabled, prepare };
}

module.exports = { createCaptureAccess, captureAccessPrompt };
