const { createHash } = require('node:crypto');
const { createReadStream, readFileSync } = require('node:fs');
const { lstat, readFile, realpath, unlink } = require('node:fs/promises');
const { basename, join, relative } = require('node:path');
const { writeSettings } = require('./write-settings.cjs');

async function installerSha512(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('base64');
}

async function stillSameInstaller(file, checked) {
  const latest = await lstat(file, { bigint: true });
  return latest.ino === checked.ino && latest.dev === checked.dev
    && latest.ctimeNs === checked.ctimeNs && latest.size === checked.size;
}

async function removeInstalledUpdateDownload(cacheRoot, cacheDir, version) {
  const fileName = `LycanSync-${version}-windows-x64-setup.exe`;
  if (basename(fileName) !== fileName || relative(cacheRoot, cacheDir) !== basename(cacheDir)) return;
  const pendingDir = join(cacheDir, 'pending');
  const downloaded = join(pendingDir, fileName);
  const baseline = join(cacheDir, 'installer.exe');
  const receipt = join(pendingDir, 'update-info.json');
  try {
    if (relative(pendingDir, await realpath(pendingDir))) return;
    const candidate = await lstat(downloaded, { bigint: true });
    if (!candidate.isFile() || !candidate.size) return;
    const metadata = await lstat(receipt);
    if (!metadata.isFile() || metadata.size > 4096) return;
    const info = JSON.parse(await readFile(receipt, 'utf8'));
    if (info?.fileName !== fileName || !/^[A-Za-z0-9+/]{86}==$/.test(info.sha512)) return;
    const installed = await lstat(baseline, { bigint: true });
    if (!installed.isFile() || installed.size !== candidate.size) return;
    if (await installerSha512(baseline) !== info.sha512 || await installerSha512(downloaded) !== info.sha512) return;
    // SDK 可能已开始下载另一个版本；只回收本次核对的文件，块表与下载记录由 SDK 管理。
    if (relative(pendingDir, await realpath(pendingDir))) return;
    if (await stillSameInstaller(baseline, installed) && await stillSameInstaller(downloaded, candidate)) {
      await unlink(downloaded);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function updateFeedUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('打包时必须指定有效的 HTTPS 更新目录。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('更新目录必须使用 HTTPS，不能包含凭据、查询参数或片段。');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

// 启动和手动确认共用下载、校验与安装，只允许一个在途更新任务。
function createStartupUpdate({ enabled, version, createUpdater, onChange, beforeInstall, onInstallFailure,
  updaterCachePath, settingsPath, checkTimeoutMs = 10_000, onTiming = () => {} }) {
  let autoUpdate = enabled;
  if (enabled && settingsPath) {
    try {
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (typeof saved?.autoUpdate !== 'boolean') throw new Error('自动更新设置无效');
      autoUpdate = saved.autoUpdate;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        autoUpdate = false;
        console.warn('无法读取自动更新设置', error.code ?? error.name);
      }
    }
  }
  let state = { phase: 'idle', version, supported: enabled, autoUpdate,
    message: !enabled ? '开发模式不检查更新' : autoUpdate ? '等待检查更新' : '查看并安装新版本。' };
  let preferenceWrite;
  let startupPromise;
  let resolveStartup;
  let updater;
  let cancellationToken;
  let checkTimer;
  let finished = false;
  let manualCheckPromise;
  let installPromise;
  let generation = 0;

  function publish(changes) {
    state = { ...state, ...changes };
    onChange({ ...state });
  }

  function complete(message, error = false) {
    if (finished) return;
    finished = true;
    clearTimeout(checkTimer);
    cancellationToken?.cancel();
    updater?.removeListener('download-progress', progress);
    publish({ phase: 'ready', message, error, percent: undefined });
    resolveStartup?.({ ...state });
  }

  function fail(error) {
    if (finished) return;
    const installing = ['preparing', 'installing'].includes(state.phase);
    if (installing) onInstallFailure();
    // 不向页面透传安装路径、远端响应正文或 SDK 堆栈。
    console.error('客户端启动更新失败', state.phase, error?.code ?? error?.name ?? 'Error');
    const message = installing ? '无法启动更新安装，请稍后手动安装新版。'
      : state.phase === 'downloading' ? '新版下载或校验失败，仍可使用当前版本。'
      : '无法检查更新，仍可使用当前版本。请检查网络后重试。';
    complete(message, true);
  }

  function progress(download) {
    if (finished || state.phase !== 'downloading') return;
    const percent = Math.max(0, Math.min(100, Math.floor(download.percent)));
    if (Number.isFinite(percent) && percent !== state.percent) publish({ percent });
  }

  function getUpdater() {
    if (updater) return updater;
    updater = createUpdater();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    updater.logger = null;
    // electron-updater 默认把安装包放在 %LOCALAPPDATA%，这里改到调用方给出的运行目录。
    if (updaterCachePath && updater.app) {
      const cachePath = updaterCachePath;
      Object.defineProperty(updater.app, 'baseCachePath', { configurable: true, enumerable: true, get: () => cachePath });
    }
    // 启动结束后仍接住 SDK 的 error 事件；手动检查通过自身 Promise 报错。
    updater.on('error', error => { if (state.phase === 'installing') fail(error); });
    return updater;
  }

  function recordTiming(stage, startedAt, details) {
    const durationMs = Math.round(performance.now() - startedAt);
    // 更新状态只等待 SDK 和安装收尾，日志队列独立完成写入。
    void Promise.resolve().then(() => onTiming(stage, durationMs, details))
      .catch(() => console.warn('无法记录更新阶段耗时', stage));
  }

  async function checkAndInstall(current) {
    const active = () => !finished && current === generation;
    const checkingAt = performance.now();
    try {
      publish({ phase: 'checking', error: false, percent: undefined, message: '正在检查更新…' });
      getUpdater().on('download-progress', progress);
      checkTimer = setTimeout(() => {
        recordTiming('updateCheck', checkingAt, { outcome: 'timeout' });
        complete('更新检查超时，仍可使用当前版本。下次打开时重试。', true);
      }, checkTimeoutMs);
      const result = await updater.checkForUpdates();
      if (!active()) return;
      clearTimeout(checkTimer);
      if (!result) throw new Error('更新检查没有返回结果');
      recordTiming('updateCheck', checkingAt, { outcome: 'success' });
      if (!result.isUpdateAvailable) {
        complete('当前已是最新版本');
        return;
      }
      cancellationToken = result.cancellationToken;
      const { version: nextVersion, releaseNotes } = result.updateInfo;
      const message = state.intent === 'manual' && state.nextVersion !== nextVersion
        ? `已发现更新版本，正在下载 ${nextVersion}…` : '正在下载新版…';
      publish({ phase: 'downloading', nextVersion, percent: 0, message,
        releaseNotes: typeof releaseNotes === 'string' ? releaseNotes : undefined });
      const downloadingAt = performance.now();
      // SDK 负责缓存复用、SHA-512 与可用的签名校验；校验成功才会结束 downloadUpdate。
      const files = await updater.downloadUpdate(cancellationToken);
      if (!active()) return;
      recordTiming('updateDownloadAndVerify', downloadingAt);
      if (!files?.length) throw new Error('更新安装包不可用');
      publish({ phase: 'preparing', percent: undefined, message: '正在保存录制并准备安装…' });
      const preparingAt = performance.now();
      await beforeInstall(state.intent);
      if (!active()) { onInstallFailure(); return; }
      recordTiming('updatePrepare', preparingAt);
      publish({ phase: 'installing', message: '正在安装更新，完成后将自动打开 LycanSync…' });
      updater.autoRunAppAfterInstall = true;
      // 应用内升级沿用安装位置与设置，静默替换后重开；首次手动安装仍显示向导。
      updater.quitAndInstall(true, true);
    } catch (error) {
      if (!active()) return;
      if (state.phase === 'checking') {
        // SDK 异常可能包含更新地址或响应正文，只保留可识别的传输结果。
        const networkError = error?.message?.match?.(/\bnet::ERR_[A-Z0-9_]{1,64}\b/)?.[0];
        const httpStatus = error?.statusCode;
        recordTiming('updateCheck', checkingAt, networkError ? { outcome: 'networkError', networkError }
          : Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
            ? { outcome: 'httpError', httpStatus } : { outcome: 'failed' });
      }
      fail(error);
    }
  }

  async function checkVersion() {
    let timeout;
    // 上次手动安装可能已取消，单纯查版本不能再次打开安装进度窗口。
    publish({ phase: 'checking', intent: undefined, message: '正在检查更新…', error: false,
      nextVersion: undefined, releaseNotes: undefined, percent: undefined });
    try {
      const result = await Promise.race([
        getUpdater().checkForUpdates(),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('更新检查超时')), checkTimeoutMs); }),
      ]);
      if (!result) throw new Error('更新检查没有返回结果');
      const nextVersion = result.isUpdateAvailable ? result.updateInfo.version : undefined;
      const releaseNotes = nextVersion && typeof result.updateInfo.releaseNotes === 'string'
        ? result.updateInfo.releaseNotes : undefined;
      publish({ phase: 'ready', nextVersion, releaseNotes, message: nextVersion
        ? `发现新版本 ${nextVersion}，可立即更新。` : '当前已是最新版本' });
    } catch (error) {
      console.error('客户端手动检查更新失败', error?.code ?? error?.name ?? 'Error');
      publish({ phase: 'ready', error: true, message: '无法检查更新，请检查网络后重试。' });
    } finally { clearTimeout(timeout); }
    return { ...state };
  }

  return {
    getState: () => ({ ...state }),
    async setAutoUpdate(value) {
      if (!enabled || !settingsPath || typeof value !== 'boolean') throw new Error('自动更新设置无效');
      if (preferenceWrite) throw new Error('正在保存自动更新设置');
      preferenceWrite = (async () => {
        await writeSettings(settingsPath, `${JSON.stringify({ autoUpdate: value })}\n`);
        publish({ autoUpdate: value });
        return { ...state };
      })();
      try { return await preferenceWrite; }
      finally { preferenceWrite = undefined; }
    },
    start: () => {
      if (!startupPromise) {
        startupPromise = new Promise((resolve) => { resolveStartup = resolve; });
        if (finished) resolveStartup({ ...state });
        else if (!state.autoUpdate) complete(state.message);
        else {
          publish({ intent: 'startup' });
          void checkAndInstall(++generation);
        }
        // 登录入口先放行；初始化本地下载缓存不等于联网检查。
        void startupPromise.then(async () => {
          if (!enabled || !updaterCachePath) return;
          const { cacheDir } = await getUpdater().getOrCreateDownloadHelper();
          await removeInstalledUpdateDownload(updaterCachePath, cacheDir, version);
        }).catch(error => console.warn('本次未能回收已安装的更新下载包', error.code ?? error.name));
      }
      return startupPromise;
    },
    cancel: () => complete(state.autoUpdate ? '本次更新已跳过，下次打开时检查。' : '本次更新已跳过。'),
    install: () => {
      if (installPromise) return installPromise;
      if (!enabled || !finished || manualCheckPromise || state.error || !state.nextVersion) {
        return Promise.reject(new Error('请先检查并确认有可用的新版本'));
      }
      finished = false;
      cancellationToken = undefined;
      installPromise = new Promise(resolve => { resolveStartup = resolve; }).finally(() => { installPromise = undefined; });
      publish({ intent: 'manual' });
      void checkAndInstall(++generation);
      return installPromise;
    },
    checkOnly: () => {
      if (!enabled) return Promise.resolve({ ...state });
      if (!finished || installPromise) return Promise.reject(new Error('更新尚未结束，请稍后检查。'));
      // 同一次点击任务共用结果；超时后的 SDK 迟到结果不会进入安装链路。
      if (!manualCheckPromise) manualCheckPromise = checkVersion().finally(() => { manualCheckPromise = undefined; });
      return manualCheckPromise;
    },
  };
}

function parseInstallTiming(text, version) {
  if (typeof text !== 'string' || text.length > 1024) return null;
  const installedVersion = text.match(/^version=([^\r\n]+)\r?$/m)?.[1];
  const duration = text.match(/^durationMs=(\d{1,9})\r?$/m)?.[1];
  if (installedVersion !== version || !duration || Number(duration) > 30 * 60_000) return null;
  return { stage: 'updateInstall', durationMs: Number(duration) };
}

module.exports = { updateFeedUrl, createStartupUpdate, parseInstallTiming, removeInstalledUpdateDownload };
