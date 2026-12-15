const { mkdir, readFile, rm } = require('node:fs/promises');
const { isAbsolute, join, relative } = require('node:path');
const { writeSettings } = require('./write-settings.cjs');

function createSaveDirectories(dataDirectory, recording) {
  const defaultExport = join(dataDirectory, 'exports');
  const config = join(dataDirectory, 'diagnostic-export-directory.json');
  let changing = false;
  let restored = false;
  let readingExport;

  async function readExportDirectory() {
    let text;
    try {
      text = await readFile(config, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return defaultExport;
      throw error;
    }
    let directory;
    try { directory = JSON.parse(text)?.directory; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (typeof directory === 'string' && isAbsolute(directory) && !directory.includes('\0')) return directory;

    // 只重置确认损坏的位置记录，不触碰导出文件或暂时离线的磁盘。
    await rm(config, { force: true });
    restored = true;
    return defaultExport;
  }

  function exportDirectory() {
    // 设置页和手动导出共用一次读取，避免迟到的重置删掉刚选好的目录配置。
    readingExport ??= readExportDirectory().finally(() => { readingExport = undefined; });
    return readingExport;
  }

  async function location(kind) {
    const isRecording = kind === 'recording';
    const defaultPath = isRecording ? recording.defaultDirectory : defaultExport;
    const path = isRecording ? (await recording.load()).directory : await exportDirectory();
    const current = { path, defaultPath, isDefault: relative(path, defaultPath) === '' };
    if (!isRecording && restored) current.restored = true;
    return current;
  }

  async function operate(kind, action, { allowed, choose, open }) {
    if (!allowed() || !['recording', 'diagnostics'].includes(kind)
        || !['read', 'choose', 'reset', 'open'].includes(action)) throw new Error('目录操作无效');
    const current = await location(kind);
    if (!allowed()) throw new Error('目录操作已结束');
    if (action === 'read') return current;
    if (action === 'open') {
      await mkdir(current.path, { recursive: true });
      if (!allowed()) throw new Error('目录操作已结束');
      if (await open(current.path)) throw new Error('无法打开保存目录');
      return current;
    }
    if (changing || (kind === 'recording' && recording.active)) throw new Error('当前不能更改保存位置');
    changing = true;
    try {
      const path = action === 'reset' ? current.defaultPath : await choose(current.path);
      if (!allowed()) throw new Error('目录操作已结束');
      if (path === null) return current;
      if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('保存目录无效');
      if (relative(current.path, path) === '') return current;
      if (kind === 'recording') await recording.configure({ directory: path });
      else {
        if (relative(path, defaultExport) === '') await rm(config, { force: true });
        else await writeSettings(config, JSON.stringify({ directory: path }));
        restored = false;
      }
      return { path, defaultPath: current.defaultPath, isDefault: relative(path, current.defaultPath) === '' };
    } finally { changing = false; }
  }
  return { exportDirectory, operate };
}

module.exports = { createSaveDirectories };
