const { createHash, randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } = require('node:fs/promises');
const { dirname, join, relative, sep } = require('node:path');
const { receivedReportPath, reportIdPattern } = require('./diagnostic-reports.cjs');
const { saveChatDownload } = require('./chat-download.cjs');

const retentionMs = 3 * 24 * 60 * 60 * 1000;
const capacity = 128 * 1024 * 1024;
const inboxPattern = /^inbox-[a-f0-9]{32}$/;
const reportNamePattern = /^LycanSync-diagnostics-(?:(?<stamp>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)-.{0,24}-)?(?<id>[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/i;

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// 只进入应用约定的真实目录。旧版的用户导出目录可能也含手工保存的 JSON。
function createDiagnosticCopies(base) {
  const received = join(base, 'exports', 'received');
  const submitted = join(base, 'diagnostics', 'submitted');
  const receipts = join(base, 'diagnostics', 'receipts');
  let pending = Promise.resolve();
  let receiving = Promise.resolve();
  let archiveRevision = 0;
  function run(operation) {
    const task = pending.then(operation);
    pending = task.catch(() => {});
    return task;
  }
  async function directory(path, create = false) {
    let parent = base;
    for (const segment of relative(base, path).split(sep)) {
      parent = join(parent, segment);
      if (create) {
        try { await mkdir(parent); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const entry = await info(parent);
      if (!entry) return false;
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('日志目录已更换，请检查保存位置。');
    }
    return true;
  }
  function candidates(entry) {
    return new Set([receivedReportPath(received, entry.id, entry.userId, entry.uploadedAt), receivedReportPath(received, entry.id)]);
  }
  async function locate(entry) {
    for (const candidate of candidates(entry)) {
      if (!await directory(dirname(candidate))) continue;
      const file = await info(candidate);
      if (!file) continue;
      if (file.isFile() && file.size === entry.byteSize) return candidate;
    }
    return null;
  }
  async function discard(path, expected) {
    if (!await directory(dirname(path))) return;
    const current = await info(path);
    if (!current) return;
    if (!current.isFile() || current.ino !== expected.ino || current.dev !== expected.dev
        || current.size !== expected.size || current.ctimeMs !== expected.ctimeMs) throw new Error('日志副本已变化，请重新打开管理器。');
    try { await unlink(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function prune(protect) {
    const files = [], folders = [];
    const cutoff = Date.now() - retentionMs;
    async function scan(path, depth) {
      if (!await directory(path)) return;
      const entries = await readdir(path, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name, child = join(path, name);
        if (entry.isDirectory() && (depth === 0 && (reportIdPattern.test(name) || inboxPattern.test(name))
            || depth === 1 && /^\d{4}-\d{2}-\d{2}$/.test(name))) {
          const inbox = inboxPattern.test(name);
          await scan(child, inbox ? 3 : depth + 1);
          if (!inbox) folders.push(child);
        } else if (entry.isFile() && depth !== 1) {
          const report = reportNamePattern.exec(name)?.groups;
          const part = /^\.lycansync-([0-9a-f-]+)\.part$/i.exec(name)?.[1];
          if (!reportIdPattern.test(report?.id ?? part ?? '')) continue;
          const file = await info(child);
          if (!file?.isFile()) continue;
          if (part) {
            if (file.mtimeMs < cutoff) await discard(child, file);
          } else {
            const uploaded = Date.parse(report?.stamp?.replace(/T(\d{2})-(\d{2})-(\d{2})Z$/, 'T$1:$2:$3Z'));
            files.push({ path: child, stat: file, time: Number.isFinite(uploaded) ? uploaded : file.mtimeMs });
          }
        }
      }
    }
    await scan(received, 0);
    await scan(submitted, 3);
    if (await directory(receipts)) {
      for (const name of await readdir(receipts)) {
        if (!/^\.lycansync-[a-f0-9-]+\.part$/i.test(name)) continue;
        const path = join(receipts, name);
        const file = await info(path);
        if (file?.isFile() && file.mtimeMs < cutoff) await discard(path, file);
      }
    }
    let total = 0;
    const unexpired = [];
    for (const file of files) {
      if (file.path !== protect && file.stat.mtimeMs < cutoff) {
        await discard(file.path, file.stat);
      } else {
        unexpired.push(file);
        total += file.stat.size;
      }
    }
    // 先按本机保留期释放空间，再用上传时间决定超额时留下哪些副本。
    unexpired.sort((a, b) => a.time - b.time);
    const retained = [];
    for (const file of unexpired) {
      if (file.path !== protect && total > capacity) {
        await discard(file.path, file.stat);
        total -= file.stat.size;
      } else retained.push(file);
    }
    for (const folder of folders) {
      if (!await directory(folder)) continue;
      try { await rmdir(folder); } catch (error) { if (!['ENOTEMPTY','ENOENT','EEXIST'].includes(error.code)) throw error; }
    }
    return { total, retained };
  }
  async function receive({ server, userId, entries, openFolder, download, signal, ensureCurrent }) {
    if (!reportIdPattern.test(userId)) throw new Error('日志收件账号无效。');
    const scope = createHash('sha256').update(JSON.stringify([server, userId])).digest('hex').slice(0, 32);
    const folder = join(received, 'inbox-' + scope);
    const receiptFile = join(receipts, scope + '.json');
    await run(() => directory(folder, true));
    ensureCurrent();
    await openFolder(folder);
    const seen = new Set();
    let total, retained, files, scannedRevision;
    async function remember() {
      await directory(receipts, true);
      const part = join(receipts, '.lycansync-' + randomUUID() + '.part');
      try {
        await writeFile(part, JSON.stringify([...seen]), { flag: 'wx' });
        ensureCurrent();
        await rename(part, receiptFile);
      } finally {
        try { await unlink(part); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    async function refreshArchive() {
      // 准备补收时才读取归档，随后仅在本地提交或清理改变容量后重读。
      if (scannedRevision === archiveRevision) return;
      ({ total, retained } = await prune());
      files = await readdir(folder);
      scannedRevision = archiveRevision;
    }
    await run(async () => {
      ensureCurrent();
      if (!await directory(receipts)) return;
      const stat = await info(receiptFile);
      if (!stat) return;
      if (!stat.isFile() || stat.size > 16 * 1024) throw new Error('日志收件记录无效。');
      const previous = JSON.parse(await readFile(receiptFile, 'utf8'));
      if (!Array.isArray(previous) || previous.some(id => !reportIdPattern.test(id))) throw new Error('日志收件记录无效。');
      const available = new Set(entries.map(entry => entry.id));
      for (const id of previous) if (available.has(id)) seen.add(id);
      // 远端列表已无对应报告，回执不再承担防止重复补收的作用。
      ensureCurrent();
      if (!seen.size) await discard(receiptFile, stat);
      else if (previous.length !== seen.size) await remember();
    });
    function planEviction(size, time) {
      const eviction = [];
      let remaining = total;
      // 服务端从新到旧返回。旧报告不能挤掉已收的新报告或同一秒的其他报告。
      const stampTime = Math.floor(time / 1000) * 1000;
      for (const file of retained) {
        if (remaining + size <= capacity || file.time >= stampTime) break;
        remaining -= file.stat.size;
        eviction.push(file);
      }
      return { eviction, remaining, capacityReached: remaining + size > capacity };
    }
    let receivedCount = 0;
    for (const entry of entries) {
      ensureCurrent();
      if (entry.userId === userId || seen.has(entry.id)) continue;
      const time = Date.parse(entry.uploadedAt);
      if (!reportIdPattern.test(entry.id) || !reportIdPattern.test(entry.userId) || !Number.isFinite(time)
          || !Number.isSafeInteger(entry.byteSize) || entry.byteSize <= 0 || entry.byteSize > 40 * 1024 * 1024) throw new Error('日志归档信息无效。');
      const stamp = new Date(time).toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
      const nickname = String(entry.nickname || '成员').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 24);
      const path = join(folder, `LycanSync-diagnostics-${stamp}-${nickname}-${entry.id}.json`);
      const preparation = await run(async () => {
        ensureCurrent();
        await refreshArchive();
        const existing = files.find(name => name.endsWith('-' + entry.id + '.json'));
        const existingFile = existing && await info(join(folder, existing));
        const legacy = existingFile ? null : await locate(entry);
        if (legacy || existingFile?.isFile() && existingFile.size === entry.byteSize) {
          ensureCurrent();
          if (legacy) {
            await rename(legacy, path);
            const copy = retained.find(file => file.path === legacy);
            if (copy) {
              const moved = await info(path);
              if (!moved?.isFile() || moved.size !== copy.stat.size) throw new Error('日志副本已变化，请重新打开管理器。');
              copy.path = path;
              copy.stat = moved;
              copy.time = time;
              retained.sort((a, b) => a.time - b.time);
            }
          }
          seen.add(entry.id);
          await remember();
          return 'existing';
        }
        if (planEviction(entry.byteSize, time).capacityReached) return 'full';
        if (await info(path)) throw new Error('收件目录存在同名文件，请检查后重试。');
        return 'download';
      });
      if (preparation === 'existing') continue;
      if (preparation === 'full') return { receivedCount, capacityReached: true };
      ensureCurrent();
      const response = await download(entry.id);
      ensureCurrent();
      if (response.status === 404) continue;
      if (!response.ok) throw new Error('日志补收已停止，请确认登录状态、服主权限和网络。');
      const staging = join(folder, '.lycansync-' + randomUUID() + '.part');
      if (!await directory(folder)) throw new Error('日志目录已更换，请检查保存位置。');
      await saveChatDownload(staging, response, entry.byteSize, signal, ensureCurrent);
      try {
        const published = await run(async () => {
          ensureCurrent();
          if (!await directory(folder)) throw new Error('日志目录已更换，请检查保存位置。');
          await refreshArchive();
          const { eviction, remaining, capacityReached } = planEviction(entry.byteSize, time);
          if (capacityReached) return false;
          if (await info(path)) throw new Error('收件目录存在同名文件，请检查后重试。');
          ensureCurrent();
          await rename(staging, path);
          // 新文件已完整发布，才清理旧副本。
          for (const file of eviction) await discard(file.path, file.stat);
          retained = retained.slice(eviction.length);
          seen.add(entry.id);
          await remember();
          total = remaining + entry.byteSize;
          return true;
        });
        if (!published) return { receivedCount, capacityReached: true };
      } finally {
        if (await directory(folder)) {
          try { await unlink(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      receivedCount++;
    }
    return { receivedCount, capacityReached: false };
  }
  return {
    receive: options => {
      const task = receiving.then(() => receive(options));
      receiving = task.catch(() => {});
      return task;
    },
    clean: () => run(() => { archiveRevision++; return prune(); }),
    submit: (json, ensureCurrent) => run(async () => {
      ensureCurrent();
      archiveRevision++;
      await directory(submitted, true);
      const id = randomUUID();
      const temp = join(submitted, '.lycansync-' + id + '.part');
      const path = receivedReportPath(submitted, id);
      try {
        await writeFile(temp, json, { flag: 'wx' });
        ensureCurrent();
        await rename(temp, path);
      } finally {
        try { await unlink(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await prune(path);
      return path;
    }),
  };
}

module.exports = { createDiagnosticCopies };

