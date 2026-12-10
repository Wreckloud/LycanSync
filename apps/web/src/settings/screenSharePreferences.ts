export type WindowCaptureMethod = 'auto' | 'game' | 'window';

export interface ScreenSharePreferences {
  hideCursor: boolean;
  hideBorder: boolean;
  windowMethod?: WindowCaptureMethod;
  followGame?: 'league';
}

const STORAGE_KEY = 'lycansync.screen-share';

export function readScreenAnnotationPreference(userId: string) {
  const saved = localStorage.getItem(`${STORAGE_KEY}.draw:${userId}`);
  return saved === null || saved === 'true';
}

export function saveScreenAnnotationPreference(userId: string, enabled: boolean) {
  localStorage.setItem(`${STORAGE_KEY}.draw:${userId}`, String(enabled));
}

export function readDesktopAnnotationPreference(userId: string) {
  const saved = localStorage.getItem(`${STORAGE_KEY}.desktop-annotations:${userId}`);
  return saved === null || saved === 'true';
}

export function saveDesktopAnnotationPreference(userId: string, visible: boolean) {
  localStorage.setItem(`${STORAGE_KEY}.desktop-annotations:${userId}`, String(visible));
}

/** 当前设备的采集偏好只在新建共享会话时读取。 */
export function readScreenSharePreferences(storage?: Pick<Storage, 'getItem'>): ScreenSharePreferences {
  const saved = (storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY);
  if (!saved) return { hideCursor: false, hideBorder: false };
  const value = JSON.parse(saved) as { hideCursor?: unknown } | null;
  if (!value || typeof value.hideCursor !== 'boolean') {
    throw new Error('无法使用已保存的共享设置，请重新保存设置。');
  }
  // 只恢复光标偏好；边框规则由每次来源选择说明并确认，不读取旧的强制无框设置。
  return { hideCursor: value.hideCursor, hideBorder: false };
}

export function saveScreenSharePreferences(settings: ScreenSharePreferences, storage: Pick<Storage, 'setItem'> = localStorage) {
  storage.setItem(STORAGE_KEY, JSON.stringify({ hideCursor: settings.hideCursor }));
}
