import { openDB, type DBSchema } from 'idb';
import type { InjectionKey } from 'vue';

type CacheKind = 'messages' | 'members' | 'video' | 'image' | 'groupActivity';
interface CacheEntry {
  key: string;
  account: string;
  groupId: string;
  kind: CacheKind;
  bytes: number;
  touchedAt: number;
}
interface CacheDatabase extends DBSchema {
  entries: { key: string; value: CacheEntry; indexes: { touchedAt: number; account: string } };
  contents: { key: string; value: unknown };
}

export interface AccountCache {
  readonly revision: number;
  peekMessages?<T>(groupId: string): T | null;
  dispose(): void;
  allowGroups(groupIds: string[]): void;
  revokeGroup(groupId: string): Promise<void>;
  discard(kind: CacheKind, groupId: string, id?: string): Promise<void>;
  read<T>(kind: CacheKind, groupId: string, id?: string): Promise<T | null>;
  write(kind: CacheKind, groupId: string, value: unknown, id?: string): Promise<void>;
}

export const ACCOUNT_CACHE: InjectionKey<AccountCache> = Symbol('account-cache');
const CACHE_BUDGET_BYTES = 100 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 2_000;
const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const WARM_MESSAGE_GROUPS = 2;
let database: ReturnType<typeof openDatabase> | undefined;
let generation = 0;
let clearing = 0;
let warned = false;

function openDatabase() {
  return openDB<CacheDatabase>('lycan-content-cache', 1, {
    upgrade(db) {
      const entries = db.createObjectStore('entries', { keyPath: 'key' });
      entries.createIndex('touchedAt', 'touchedAt');
      entries.createIndex('account', 'account');
      db.createObjectStore('contents');
    },
    blocking() { void database?.then(db => db.close()); database = undefined; },
    terminated() { database = undefined; },
  });
}

async function getDatabase() {
  database ??= openDatabase();
  try { return await database; }
  catch (error) { database = undefined; throw error; }
}

function reportCacheFailure() {
  if (warned) return;
  warned = true;
  // 缓存失败只影响复用，不输出账号、群组、消息或异常正文。
  console.warn('local content cache unavailable');
}

async function serverOrigin() {
  const server = window.lycanDesktop ? (await window.lycanDesktop.getServerSettings()).apiUrl : window.location.origin;
  return new URL(server).origin;
}

async function accountKey(userId: string) {
  return JSON.stringify([await serverOrigin(), userId]);
}

export function createAccountCache(userId: string): AccountCache {
  const account = accountKey(userId).catch(() => { reportCacheFailure(); return null; });
  let disposed = false;
  let permissionsRevision = 0;
  let allowed = new Set<string>();
  const warmMessages = new Map<string, { revision: number; value: unknown; touchedAt: number }>();
  const usable = (groupId: string) => !disposed && !clearing && allowed.has(groupId);
  const operation = (groupId: string) => {
    const started = generation;
    const permissions = permissionsRevision;
    const available = usable(groupId);
    return () => available && started === generation && permissions === permissionsRevision && usable(groupId);
  };
  const key = (owner: string, kind: CacheKind, groupId: string, id = '') => JSON.stringify([owner, groupId, kind, id]);
  function rememberMessages(groupId: string, value: unknown) {
    warmMessages.delete(groupId);
    warmMessages.set(groupId, { revision: generation, value, touchedAt: Date.now() });
    if (warmMessages.size > WARM_MESSAGE_GROUPS) warmMessages.delete(warmMessages.keys().next().value!);
  }
  return {
    get revision() { return generation; },
    peekMessages<T>(groupId: string): T | null {
      const entry = warmMessages.get(groupId);
      if (!usable(groupId) || !entry) return null;
      if (entry.revision !== generation || Date.now() - entry.touchedAt >= CACHE_MAX_AGE_MS) {
        warmMessages.delete(groupId);
        return null;
      }
      rememberMessages(groupId, entry.value);
      return entry.value as T;
    },
    dispose() { disposed = true; allowed.clear(); warmMessages.clear(); },
    allowGroups(groupIds) {
      if (disposed) return;
      const next = new Set(groupIds);
      if ([...allowed].some(groupId => !next.has(groupId))) permissionsRevision++;
      for (const groupId of warmMessages.keys()) if (!next.has(groupId)) warmMessages.delete(groupId);
      allowed = next;
    },
    async revokeGroup(groupId) {
      permissionsRevision++;
      allowed.delete(groupId);
      warmMessages.delete(groupId);
      try {
        const owner = await account;
        if (!owner) return;
        const db = await getDatabase();
        const tx = db.transaction(['entries', 'contents'], 'readwrite');
        const entries = tx.objectStore('entries');
        for (const entry of await entries.index('account').getAll(owner)) {
          if (entry.groupId !== groupId) continue;
          await entries.delete(entry.key);
          await tx.objectStore('contents').delete(entry.key);
        }
        await tx.done;
      } catch { reportCacheFailure(); }
    },
    async discard(kind, groupId, id = '') {
      if (kind === 'messages' && !id) warmMessages.delete(groupId);
      try {
        const owner = await account;
        if (!owner) return;
        const db = await getDatabase();
        const tx = db.transaction(['entries', 'contents'], 'readwrite');
        const entryKey = key(owner, kind, groupId, id);
        await tx.objectStore('entries').delete(entryKey);
        await tx.objectStore('contents').delete(entryKey);
        await tx.done;
      } catch { reportCacheFailure(); }
    },
    async read<T>(kind: CacheKind, groupId: string, id = ''): Promise<T | null> {
      const current = operation(groupId);
      if (!current()) return null;
      const existing = warmMessages.get(groupId);
      try {
        const owner = await account;
        if (!owner || !current()) return null;
        const db = await getDatabase();
        if (!current()) return null;
        const tx = db.transaction(['entries', 'contents'], 'readwrite');
        const entryKey = key(owner, kind, groupId, id);
        const entry = await tx.objectStore('entries').get(entryKey);
        let value: unknown = null;
        if (entry && entry.touchedAt > Date.now() - CACHE_MAX_AGE_MS) {
          value = await tx.objectStore('contents').get(entryKey);
          await tx.objectStore('entries').put({ ...entry, touchedAt: Date.now() });
        } else if (entry) {
          await tx.objectStore('entries').delete(entryKey);
          await tx.objectStore('contents').delete(entryKey);
        }
        await tx.done;
        if (!current()) return null;
        // 磁盘读开始后，切群落盘可能已提供更新的内存快照。
        const latest = warmMessages.get(groupId);
        if (kind === 'messages' && !id && value != null && latest === existing && existing?.revision !== generation) {
          rememberMessages(groupId, value);
        }
        return (value as T | undefined) ?? null;
      } catch { reportCacheFailure(); return null; }
    },
    async write(kind, groupId, value, id = '') {
      const current = operation(groupId);
      if (!current()) return;
      try {
        const serialized = value instanceof Blob ? null : JSON.stringify(value);
        const stored = serialized === null ? value : JSON.parse(serialized);
        const bytes = value instanceof Blob ? value.size : new TextEncoder().encode(serialized!).byteLength;
        if (bytes > CACHE_BUDGET_BYTES) return;
        if (kind === 'messages' && !id) rememberMessages(groupId, stored);
        const owner = await account;
        if (!owner || !current()) return;
        const db = await getDatabase();
        if (!current()) return;
        const tx = db.transaction(['entries', 'contents'], 'readwrite');
        const entries = tx.objectStore('entries');
        const contents = tx.objectStore('contents');
        const entryKey = key(owner, kind, groupId, id);
        // 附件通常在未命中后才写，不再查一次。快照同键覆盖且不增大时只需回收过期项。
        const previous = kind === 'image' || kind === 'video' ? undefined : await entries.get(entryKey);
        const cutoff = Date.now() - CACHE_MAX_AGE_MS;
        const range = previous && bytes <= previous.bytes ? IDBKeyRange.upperBound(cutoff) : undefined;
        const metadata = await entries.index('touchedAt').getAll(range);
        let used = metadata.reduce((sum, entry) => sum + (entry.key === entryKey ? 0 : entry.bytes), 0);
        let count = metadata.filter(entry => entry.key !== entryKey).length;
        for (const entry of metadata) {
          if (entry.key === entryKey) continue;
          if (entry.touchedAt > cutoff && used + bytes <= CACHE_BUDGET_BYTES && count < CACHE_MAX_ENTRIES) continue;
          await entries.delete(entry.key);
          await contents.delete(entry.key);
          used -= entry.bytes;
          count--;
        }
        if (current()) {
          await entries.put({ key: entryKey, account: owner, groupId, kind, bytes, touchedAt: Date.now() });
          await contents.put(stored, entryKey);
        }
        await tx.done;
      } catch { reportCacheFailure(); }
    },
  };
}

export async function getLocalContentCacheUsage(userId?: string) {
  const owner = userId ? await accountKey(userId) : undefined;
  const db = await getDatabase();
  const entries = owner ? await db.getAllFromIndex('entries', 'account', owner) : await db.getAll('entries');
  return { bytes: entries.reduce((total, entry) => total + entry.bytes, 0), entries: entries.length };
}

export async function pruneContentCacheOnLogin(userId: string, signal: AbortSignal) {
  const owner = await accountKey(userId);
  if (signal.aborted) return;
  const db = await getDatabase();
  if (signal.aborted) return;
  // 复用登录时的元数据扫描。即使不再打开旧群，也能回收过期图片和视频。
  const cutoff = Date.now() - CACHE_MAX_AGE_MS;
  const tx = db.transaction(['entries', 'contents'], 'readwrite');
  for (const entry of await tx.objectStore('entries').getAll()) {
    if (signal.aborted) { tx.abort(); break; }
    if (entry.account === owner && entry.touchedAt > cutoff) continue;
    await tx.objectStore('entries').delete(entry.key);
    await tx.objectStore('contents').delete(entry.key);
  }
  await tx.done;
}

export function clearLocalContentCache(userId?: string) {
  return clearContent(userId ? 'account' : 'all', userId);
}

// 冷启动时凭据可能已撤销，无法再用 /me 取回账号。本机每服只保存一个登录。
export function clearRemovedAccountCache(userId?: string) {
  return clearContent(userId ? 'account' : 'server', userId);
}

async function clearContent(scope: 'account' | 'server' | 'all', userId?: string) {
  // 撤销清理前的异步读写；清理完成后仍允许当前账号发起新的缓存请求。
  generation++;
  clearing++;
  try {
    const owner = userId ? await accountKey(userId) : undefined;
    const prefix = scope === 'server' ? '[' + JSON.stringify(await serverOrigin()) + ',' : undefined;
    const db = await getDatabase();
    const tx = db.transaction(['entries', 'contents'], 'readwrite');
    if (scope !== 'all') {
      const entries = await tx.objectStore('entries').index('account').getAll(owner);
      for (const entry of entries) {
        if (prefix && !entry.account.startsWith(prefix)) continue;
        await tx.objectStore('entries').delete(entry.key);
        await tx.objectStore('contents').delete(entry.key);
      }
    } else {
      await tx.objectStore('entries').clear();
      await tx.objectStore('contents').clear();
    }
    await tx.done;
  } finally { clearing--; }
}
