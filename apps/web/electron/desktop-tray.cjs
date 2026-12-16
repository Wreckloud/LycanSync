const { readFileSync } = require('node:fs');
const { writeSettings } = require('./write-settings.cjs');

// 托盘提供后台入口；退出与远控停止由各自的资源持有者收尾。
function createDesktopTray({ Tray, Menu, Notification, iconPath, settingsPath, getWindow, onQuit, onStopRemoteControl,
  isSharingMonitor, platform = process.platform }) {
  let tray;
  let closeToTray = true;
  let quitting = false;
  let saving;
  let notified = false;
  let error = '';
  let remoteRequestId = null;
  let remoteRequestNotified = false;
  let remoteRequestNotice;
  let remoteControlActive = false;
  const chatNotices = new Map();
  // Windows 在后台创建横幅。即使同群已有更新的通知，旧正文也可能还没显示。
  const pendingChatNotices = new Map();

  function settings() {
    const supported = Boolean(tray && !tray.isDestroyed());
    return { supported, enabled: supported && closeToTray, error };
  }

  async function saveSettings(enabled) {
    await writeSettings(settingsPath, `${JSON.stringify({ closeToTray: enabled }, null, 2)}\n`);
    closeToTray = enabled;
    error = '';
  }

  function show() {
    const window = getWindow();
    if (quitting || !window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    if (!window.isFocused()) window.focus();
  }

  function dismissRemoteRequestNotice() {
    const notice = remoteRequestNotice;
    remoteRequestNotice = undefined;
    notice?.close();
  }

  function notificationWindow() {
    const window = getWindow();
    if (quitting || platform !== 'win32' || !window || window.isDestroyed() || !Notification?.isSupported()
        || (window.isVisible() && !window.isMinimized() && window.isFocused())) return;
    return window;
  }

  function setRemoteRequest(requestId) {
    if (remoteRequestId === requestId || quitting || platform !== 'win32') return;
    remoteRequestId = requestId;
    remoteRequestNotified = false;
    dismissRemoteRequestNotice();
    notifyPendingRemoteRequest();
  }

  function notifyPendingRemoteRequest() {
    const requestId = remoteRequestId;
    if (!requestId || remoteRequestNotified || !notificationWindow()) return;
    // 恢复焦点会关闭横幅，同一申请再次转入后台时不重复提醒。
    remoteRequestNotified = true;
    try {
      const notice = new Notification({ title: 'LycanSync · 远程控制申请', body: '打开 LycanSync 查看申请。' });
      remoteRequestNotice = notice;
      notice.once('failed', () => {
        if (remoteRequestNotice === notice) remoteRequestNotice = undefined;
        console.warn('无法显示远程控制申请通知');
      });
      notice.once('click', () => {
        if (remoteRequestNotice !== notice || remoteRequestId !== requestId) return;
        remoteRequestNotice = undefined;
        show();
      });
      notice.show();
    } catch {
      remoteRequestNotice = undefined;
      console.warn('无法显示远程控制申请通知');
    }
  }

  function dismissChatNotice(groupId) {
    if (groupId === null) {
      for (const id of chatNotices.keys()) dismissChatNotice(id);
      return;
    }
    const notice = chatNotices.get(groupId);
    chatNotices.delete(groupId);
    if (notice && !pendingChatNotices.has(notice)) notice.close();
  }

  async function prepareMonitorShare() {
    dismissChatNotice(null);
    const previews = [...pendingChatNotices.values()].filter(Boolean);
    if (!previews.length) return;
    // 未收到 show 时提前 close 会丢失回调，无法撤下随后出现的正文。
    let timer;
    try {
      await Promise.race([
        Promise.all(previews),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('chatPreviewPending')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function showChatNotice(groupId, groupName, count, openChat, preview) {
    dismissChatNotice(groupId);
    const window = notificationWindow();
    if (!window) return;
    let notice;
    try {
      // 展示时以实际采集会话为准，覆盖切换来源和启动、停止中的消息。
      const body = preview && !isSharingMonitor() ? preview : undefined;
      const title = `LycanSync · ${groupName || '群聊'}`;
      notice = new Notification({ title: body ? `${title}（${count} 条未读）` : title,
        body: body || `${count} 条新消息未读`, silent: true });
      chatNotices.set(groupId, notice);
      const pending = body ? Promise.withResolvers() : null;
      pendingChatNotices.set(notice, pending?.promise);
      notice.once('show', () => {
        if (chatNotices.get(groupId) !== notice) notice.close();
        pendingChatNotices.delete(notice);
        pending?.resolve();
      });
      const forget = () => {
        if (chatNotices.get(groupId) === notice) chatNotices.delete(groupId);
      };
      // 横幅超时后仍可从 Windows 通知中心打开群聊。
      notice.once('close', (details) => { if (details?.reason === 'userCanceled') forget(); });
      notice.once('failed', () => {
        forget();
        pendingChatNotices.delete(notice);
        pending?.resolve();
        console.warn('无法显示群聊消息通知');
      });
      notice.once('click', () => {
        if (chatNotices.get(groupId) !== notice || quitting || getWindow() !== window || window.isDestroyed()) return;
        forget();
        show();
        openChat(window, groupId);
      });
      notice.show();
    } catch {
      pendingChatNotices.delete(notice);
      chatNotices.delete(groupId);
      console.warn('无法显示群聊消息通知');
    }
  }

  function prepareToQuit() {
    quitting = true;
    dismissRemoteRequestNotice();
    dismissChatNotice(null);
  }

  function quit() {
    if (quitting) return;
    prepareToQuit();
    onQuit();
  }

  function updateMenu() {
    if (!tray || tray.isDestroyed()) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: show },
      ...(remoteControlActive ? [{ label: '停止远程控制', click: onStopRemoteControl }] : []),
      { label: '退出', click: quit },
    ]));
  }

  return {
    // 保存中重开设置页要等写入结束，失败时仍读取原值。关窗直接使用当前生效值。
    settings: () => saving ? saving.then(settings, settings) : settings(),
    show, quit, prepareToQuit, setRemoteRequest, notifyPendingRemoteRequest, dismissRemoteRequestNotice,
    showChatNotice, dismissChatNotice, prepareMonitorShare,
    setRemoteControlActive(active) {
      if (remoteControlActive === active) return;
      remoteControlActive = active;
      updateMenu();
    },
    initialize() {
      if (platform !== 'win32' || tray || quitting) return;
      try {
        const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
        if (!saved || typeof saved.closeToTray !== 'boolean') throw new Error('invalidTraySettings');
        closeToTray = saved.closeToTray;
      } catch (failure) {
        if (failure.code !== 'ENOENT') {
          closeToTray = false;
          error = '无法读取托盘设置，请重新保存。';
          console.error('无法读取托盘设置');
        }
      }
      try {
        tray = new Tray(iconPath);
        tray.setToolTip('LycanSync');
        updateMenu();
        tray.on('click', show);
        tray.on('balloon-click', show);
      } catch {
        tray?.destroy();
        tray = undefined;
        error = '托盘启动失败，本次关闭窗口将退出应用。';
        console.error('无法创建托盘，关闭窗口将退出应用');
      }
    },
    async setEnabled(enabled) {
      if (typeof enabled !== 'boolean') throw new Error('托盘设置无效');
      if (!settings().supported || quitting) throw new Error('当前无法使用托盘');
      if (saving) throw new Error('正在保存托盘设置');
      saving = saveSettings(enabled);
      try {
        await saving;
        return settings();
      } catch {
        throw new Error('无法保存托盘设置，请重试。');
      } finally { saving = undefined; }
    },
    handleClose(event) {
      const window = getWindow();
      if (quitting || !settings().enabled || !window || window.isDestroyed()) return false;
      event.preventDefault();
      window.hide();
      if (!notified) {
        notified = true;
        try {
          tray.displayBalloon({ title: 'LycanSync 仍在后台运行',
            content: '通话、共享和录制会继续。点击托盘图标显示主界面，右键选择“退出”结束应用。',
            iconType: 'info', noSound: true, respectQuietTime: true });
        } catch { console.error('无法显示托盘提示'); }
      }
      return true;
    },
    dispose() {
      prepareToQuit();
      tray?.destroy();
      tray = undefined;
    },
  };
}

module.exports = { createDesktopTray };
