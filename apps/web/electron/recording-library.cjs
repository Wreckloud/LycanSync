const fs = require('node:fs/promises');
const { basename, dirname, isAbsolute, join } = require('node:path');

const ID = /^[a-f0-9-]{36}$/i;
const EXACT_FILE_ID_PREFIX = 'v2:';

function fileIdentity(file) {
  return `${EXACT_FILE_ID_PREFIX}${file.dev}:${file.ino}`;
}

// 只管理宿主创建并登记的原片；页面不能指定路径，也不扫描用户目录。
function createRecordingLibrary({ dataDirectory, isActive, io = fs }) {
  const indexPath = join(dataDirectory, 'recording-library.json');
  let entries;
  let loaded;
  let saving = Promise.resolve();
  let durationBatch;

  async function load() {
    loaded ??= (async () => {
      try {
        const stored = JSON.parse(await io.readFile(indexPath, 'utf8'));
        if (stored?.schemaVersion !== 1 || !Array.isArray(stored.entries)
            || !stored.entries.every(entry => entry && ID.test(entry.id) && ID.test(entry.sessionId)
              && typeof entry.path === 'string' && isAbsolute(entry.path) && !entry.path.includes('\0')
              && (basename(entry.path).endsWith(`-${entry.id}.mkv`) || basename(entry.path).endsWith(`-${entry.id}.mp4`))
              && Number.isSafeInteger(entry.createdAt) && entry.createdAt > 0
              && ['pending', 'saved', 'interrupted'].includes(entry.state)
              && (entry.durationMs === null || Number.isSafeInteger(entry.durationMs) && entry.durationMs >= 0)
              && ['width', 'height'].every(key => entry[key] === null || Number.isSafeInteger(entry[key]) && entry[key] > 0)
              && typeof entry.fileIdentity === 'string')
            || new Set(stored.entries.map(entry => entry.id)).size !== stored.entries.length) throw new Error('invalidIndex');
        entries = stored.entries;
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('recordingLibraryUnavailable');
        entries = [];
      }
    })();
    try { await loaded; }
    catch (error) { loaded = undefined; throw error; }
  }
  function enqueue(update) {
    // 删除、重新关联等操作是批次边界，之后收到的时长必须排在它们后面。
    durationBatch = undefined;
    const result = saving.then(async () => {
      await load();
      return update(entries);
    }).catch(error => {
      if (['recordingFileUnavailable', 'recordingBusy', 'recordingEntryMissing', 'recordingDeletedIndexUnavailable'].includes(error.message)) throw error;
      throw new Error('recordingLibraryUnavailable');
    });
    saving = result.catch(() => {});
    return result;
  }
  async function save(next) {
    await io.mkdir(dataDirectory, { recursive: true });
    await io.writeFile(indexPath + '.pending', JSON.stringify({ schemaVersion: 1, entries: next }));
    await io.rename(indexPath + '.pending', indexPath);
    entries = next;
  }
  function change(update) {
    return enqueue(async items => {
      const next = await update(items);
      if (next !== items) await save(next);
    });
  }
  async function find(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('recordingEntryMissing');
    await load();
    const entry = entries.find(item => item.id === id);
    if (!entry) throw new Error('recordingEntryMissing');
    return entry;
  }
  async function inspect(entry) {
    try {
      const file = await io.lstat(entry.path, { bigint: true });
      // 旧索引的编号经 Number 写入；超出安全整数范围时无法证明文件身份，须重新关联。
      const exact = fileIdentity(file);
      const legacyMatches = entry.fileIdentity === exact.slice(EXACT_FILE_ID_PREFIX.length)
        && Number.isSafeInteger(Number(file.dev)) && Number.isSafeInteger(Number(file.ino));
      const unchanged = file.isFile() && (entry.fileIdentity === exact || legacyMatches);
      return { availability: unchanged ? 'available' : 'changed', bytes: unchanged ? Number(file.size) : null };
    } catch (error) {
      return { availability: error.code === 'ENOENT' ? 'missing' : 'unavailable', bytes: null };
    }
  }
  async function directoryReadable(path) {
    try {
      const directory = await io.opendir(path);
      await directory.close();
      return true;
    } catch {
      // 移动盘断开或目录权限不足，都不能据此认定原片已删除。
      return false;
    }
  }
  async function pruneMissing(candidates) {
    const directories = new Map();
    const removed = new Set();
    await change(async items => {
      for (const entry of items) {
        if (!candidates.has(entry) || isActive(entry.id)) continue;
        const path = dirname(entry.path);
        if (!directories.has(path)) directories.set(path, await directoryReadable(path));
        if (directories.get(path) && (await inspect(entry)).availability === 'missing') removed.add(entry.id);
      }
      return removed.size ? items.filter(entry => !removed.has(entry.id)) : items;
    });
    return removed;
  }
  function queueDuration(id, durationMs) {
    if (!durationBatch) {
      const updates = new Map();
      const saved = change(async items => {
        const byId = new Map(items.map(item => [item.id, item]));
        let changed = false;
        for (const [key, update] of updates) {
          const entry = byId.get(key);
          if (!entry) update.error = 'recordingEntryMissing';
          else if (isActive(key)) update.error = 'recordingBusy';
          else if (entry.durationMs === null) {
            const file = await inspect(entry);
            if (file.availability !== 'available' || !file.bytes) update.error = 'recordingFileUnavailable';
            else {
              byId.set(key, { ...entry, durationMs: update.durationMs });
              changed = true;
            }
          }
        }
        if (durationBatch?.updates === updates) durationBatch = undefined;
        return changed ? [...byId.values()] : items;
      }).finally(() => {
        if (durationBatch?.updates === updates) durationBatch = undefined;
      });
      durationBatch = { updates, saved };
    }
    const { updates, saved } = durationBatch;
    // 同一条只接收第一次补录，失败只通知对应的调用方。
    if (!updates.has(id)) updates.set(id, { durationMs });
    return saved.then(() => {
      const error = updates.get(id).error;
      if (error) throw new Error(error);
    });
  }
  async function fileSource(id) {
    await saving;
    const entry = await find(id);
    if (isActive(id)) throw new Error('recordingBusy');
    const file = await inspect(entry);
    if (file.availability !== 'available' || file.bytes === 0) throw new Error('recordingFileUnavailable');
    return { path: entry.path, fileIdentity: entry.fileIdentity };
  }
  return {
    ready: load,
    async register(current) {
      const file = await io.lstat(current.path, { bigint: true });
      // 剪辑在成品落盘后才登记；录制和回放仍先预留记录，结束时再确认。
      const completed = current.kind === 'clip';
      if (completed && (!file.isFile() || !file.size)) throw new Error('剪辑工具未生成有效的片段文件。');
      const createdAt = Date.now();
      await change(items => [...items, { id: current.id, sessionId: current.librarySessionId,
        path: current.path, kind: current.kind || 'recording', applicationName: current.applicationName || '', fileIdentity: fileIdentity(file), createdAt,
        durationMs: completed ? current.durationMs : null, width: completed ? current.width : null,
        height: completed ? current.height : null, state: completed ? 'saved' : 'pending' }]);
      return { createdAt, bytes: Number(file.size) };
    },
    finish(current) {
      return change(async items => {
        const existing = await find(current.id);
        // OBS 会重建预留文件，保存完成后才记录最终输出的文件身份。
        const file = current.saved ? await io.lstat(existing.path, { bigint: true }) : null;
        if (file && !file.isFile()) throw new Error('recordingFileUnavailable');
        return items.map(entry => entry.id === current.id ? { ...entry,
          fileIdentity: file ? fileIdentity(file) : entry.fileIdentity,
          state: current.saved ? 'saved' : 'interrupted', durationMs: current.durationMs ?? null,
          width: current.width ?? null, height: current.height ?? null } : entry);
      });
    },
    async hasAvailable() {
      await saving; await load();
      const snapshot = entries;
      // 新登记的原片在末尾。先查最近一条，未命中再分批核对，避免为菜单组装整页资料。
      const available = async entry => {
        if (isActive(entry.id)) return false;
        const file = await inspect(entry);
        return file.availability === 'available' && file.bytes > 0;
      };
      if (!snapshot.length) return false;
      if (await available(snapshot.at(-1))) return true;
      for (let end = snapshot.length - 1; end > 0; end -= 50) {
        const batch = snapshot.slice(Math.max(0, end - 50), end);
        if ((await Promise.all(batch.map(available))).some(Boolean)) return true;
      }
      return false;
    },
    async list(offset = 0, kind = 'all') {
      if (!['all', 'recording', 'replay', 'clip'].includes(kind)) throw new Error('recordingEntryMissing');
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('recordingEntryMissing');
      await saving; await load();
      const sorted = entries.filter(entry => kind === 'all' || entryKind(entry) === kind).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      let cursor = offset;
      const items = [];
      const missing = new Set();
      // 整批都已丢失时继续找下一批，不让空批挡住后面的录像。
      do {
        const page = sorted.slice(cursor, cursor + 50);
        cursor += page.length;
        const rows = await Promise.all(page.map(async entry => {
          const file = await inspect(entry);
          const active = isActive(entry.id);
          if (!active && file.availability === 'missing') missing.add(entry);
          return {
            id: entry.id, sessionId: entry.sessionId, kind: entryKind(entry), applicationName: entry.applicationName || '',
            fileName: basename(entry.path), createdAt: entry.createdAt, durationMs: entry.durationMs, width: entry.width, height: entry.height,
            state: active ? 'recording' : entry.state === 'pending' ? 'interrupted' : entry.state, ...file,
          };
        }));
        items.push(...rows);
      } while (cursor < sorted.length && items.length === missing.size);
      const hasMore = cursor < sorted.length;
      if (!missing.size) return { items, hasMore };
      try {
        const removed = await pruneMissing(missing);
        return { items: items.filter(item => !removed.has(item.id)), hasMore };
      } catch {
        // 保存失败时按旧索引计算下一批位置，仍然允许浏览可用录像。
        return { items, hasMore, cleanupFailed: true };
      }
    },
    updateDuration(id, durationMs) {
      if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error('recordingMetadataInvalid');
      return queueDuration(id, durationMs);
    },
    fileSource,
    async filePath(id) { return (await fileSource(id)).path; },
    async entry(id) { await saving; return { ...await find(id) }; },
    relink(id) {
      return change(async items => {
        const entry = await find(id);
        if (isActive(id)) throw new Error('recordingBusy');
        const file = await io.lstat(entry.path, { bigint: true });
        if (!file.isFile() || file.size === 0n) throw new Error('recordingFileUnavailable');
        return items.map(item => item.id === id ? { ...item, fileIdentity: fileIdentity(file) } : item);
      });
    },
    clearUnavailable() {
      return change(async items => {
        const keep = await Promise.all(items.map(async item => isActive(item.id) || (await inspect(item)).availability !== 'changed'));
        return keep.every(Boolean) ? items : items.filter((_item, index) => keep[index]);
      });
    },
    remove(id, { deleteFile = true } = {}) {
      return enqueue(async items => {
        const entry = await find(id);
        if (isActive(id)) throw new Error('recordingBusy');
        const next = items.filter(item => item.id !== id);
        if (!deleteFile) return save(next);
        const file = await inspect(entry);
        if (file.availability === 'changed') return save(next);
        if (file.availability === 'missing' && await directoryReadable(dirname(entry.path))
            && (await inspect(entry)).availability === 'missing') return save(next);
        if (file.availability !== 'available') throw new Error('recordingFileUnavailable');
        await io.unlink(entry.path);
        // 原片已删除，不能回滚列表或重放删除。补存仍失败时保留真实的内存状态。
        entries = next;
        try { await save(next); }
        catch {
          try { await save(next); }
          catch { throw new Error('recordingDeletedIndexUnavailable'); }
        }
      });
    },
  };
}

function entryKind(entry) {
  return entry.kind || (basename(entry.path).startsWith('LycanSync-Replay-') ? 'replay' : 'recording');
}
function recordingFileName(applicationName, kind, id, createdAt = Date.now()) {
  const application = String(applicationName || '窗口').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 60) || '窗口';
  const date = new Date(createdAt);
  const pad = value => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return `${application} · ${{ recording: '录制', replay: '回放', clip: '剪辑' }[kind]} · ${stamp}-${id}.${kind === 'clip' ? 'mp4' : 'mkv'}`;
}
module.exports = { createRecordingLibrary, recordingFileName };
