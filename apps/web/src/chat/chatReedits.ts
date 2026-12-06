import { shallowReactive, type InjectionKey } from 'vue';
import type { ChatReply } from './chatApi';

export interface ReeditEntry {
  key: string;
  content: string;
  replyTo?: ChatReply | null;
  expiresAt: number;
}

export const CHAT_REEDITS: InjectionKey<ReturnType<typeof createChatReedits>> = Symbol('chat reedits');

export function createChatReedits() {
  const entries = shallowReactive(new Map<string, ReeditEntry>());
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function sweep() {
    clearTimeout(expiryTimer);
    const now = Date.now();
    let nextExpiry = Infinity;
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
      else nextExpiry = Math.min(nextExpiry, entry.expiresAt);
    }
    if (Number.isFinite(nextExpiry)) expiryTimer = setTimeout(sweep, nextExpiry - now);
  }

  return {
    entries,
    add(id: string, entry: ReeditEntry) { entries.set(id, entry); sweep(); },
    remove(id: string) { entries.delete(id); sweep(); },
    dispose() { clearTimeout(expiryTimer); entries.clear(); },
  };
}
