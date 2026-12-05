const { execFile } = require('node:child_process');
const { win32 } = require('node:path');

function createCaptureAccess({ executablePath, runFile = execFile, platform = process.platform }) {
  let preparing;
  let changing = false;

  function run(operation, timeout = 15_000) {
    if (platform !== 'win32' || !win32.isAbsolute(executablePath)) return Promise.reject(new Error('captureAccessUnavailable'));
    return new Promise((resolve, reject) => {
      runFile(executablePath, ['--capture-access', operation], {
        cwd: win32.dirname(executablePath), windowsHide: true, timeout, maxBuffer: 16 * 1024,
      }, (error, stdout) => {
        if (error) {
          reject(new Error(error.code === 1223 ? 'captureAccessCancelled' : 'captureAccessUnavailable'));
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

  function prepare() {
    if (changing) return Promise.reject(new Error('captureAccessBusy'));
    if (!preparing) preparing = run('prepare', 180_000).finally(() => { preparing = undefined; });
    return preparing;
  }

  return { status, setEnabled, prepare };
}

module.exports = { createCaptureAccess };
