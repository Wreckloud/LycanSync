const { execFile } = require('node:child_process');
const { mkdir, mkdtemp, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { saveChatDownload } = require('./chat-download.cjs');

const run = promisify(execFile);
const retentionMs = 24 * 60 * 60_000;
const folderPrefix = 'video-';
const fileDropCommand = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$files = New-Object System.Collections.Specialized.StringCollection',
  '[void]$files.Add($env:LYCANSYNC_CLIPBOARD_VIDEO)',
  '[System.Windows.Forms.Clipboard]::SetFileDropList($files)',
].join('; ');

async function writeWindowsFileClipboard(filePath) {
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 路径通过环境变量传入，文件名不参与 PowerShell 命令解析。
  await run(executable, ['-NoProfile', '-NonInteractive', '-STA', '-Command', fileDropCommand], {
    env: { ...process.env, LYCANSYNC_CLIPBOARD_VIDEO: filePath }, windowsHide: true, timeout: 10_000,
  });
}

function createChatVideoClipboard(directory) {
  async function clean() {
    const folders = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const copies = folders.filter(folder => folder.isDirectory() && /^video-\d{13}-[A-Za-z0-9]{6}$/.test(folder.name))
      .sort((left, right) => right.name.localeCompare(left.name));
    await Promise.all(copies.filter((folder, index) => index >= 2 || Date.now() - Number(folder.name.slice(6, 19)) >= retentionMs)
      .map(folder => rm(join(directory, folder.name), { recursive: true, force: true })));
  }

  async function copy(leaf, response, size, signal, commit, progress) {
    await mkdir(directory, { recursive: true });
    const folder = await mkdtemp(join(directory, folderPrefix + Date.now() + '-'));
    let copied = false;
    try {
      const path = join(folder, leaf);
      await saveChatDownload(path, response, size, signal, progress);
      await commit(() => {
        signal.throwIfAborted();
        return writeWindowsFileClipboard(path);
      });
      copied = true;
    } finally {
      if (!copied) await rm(folder, { recursive: true, force: true });
    }
  }

  return { copy, clean };
}

module.exports = { createChatVideoClipboard };
