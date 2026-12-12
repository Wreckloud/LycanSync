import { _electron as electron, expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import type { VoiceOverlaySettings, VoiceOverlaySnapshot } from '../../src/overlay/types';
import type { AnnotationOverlayPath } from '../../src/rtc/screenAnnotations';
import { annotationPath } from '../../src/rtc/annotationGeometry';
import { desktopTestEnvironment } from './fixtures/desktopTestEnvironment';

declare global {
  var voiceOverlayTest: {
    owner: string;
    mainId: number;
    failures: string[];
    capture: { sessionId: string; stopping?: boolean };
    annotation: { update(sessionId: string, paths: AnnotationOverlayPath[]): void; stop(sessionId: string): void };
    manager: {
      configure(owner: string, settings: VoiceOverlaySettings): void;
      update(owner: string, snapshot: VoiceOverlaySnapshot): void;
      edit(owner: string, enabled: boolean): void;
      clear(): void;
    };
  };
}

const settings: VoiceOverlaySettings = { enabled: true, captureExcluded: false, mode: 'all', scale: 100,
  displayId: null, x: 1, y: 0.5 };
const snapshot: VoiceOverlaySnapshot = { sequence: 1, roomId: 'synthetic-room', status: 'connected',
  members: [{ identity: 'one', name: '测试成员', microphone: true, listening: true, speaking: true }],
  portraits: [{ identity: 'one', avatar: '' }] };

test('整屏画笔独立于主窗口、按显示器坐标绘制，撤权和停止后立即隐藏', async () => {
  const env = desktopTestEnvironment(test.info().outputDir, 'http://127.0.0.1:1');
  if (process.env.LYCANSYNC_OVERLAY_TEST_DEV_URL) env.LYCANSYNC_DEV_RENDERER_URL = process.env.LYCANSYNC_OVERLAY_TEST_DEV_URL;
  const app = await electron.launch({ args: [resolve('tests/desktop/fixtures/voiceOverlayApp.cjs'),
    '--user-data-dir=' + test.info().outputPath('profile')], env });
  try {
    await expect.poll(() => app.evaluate(() => Boolean(global.voiceOverlayTest))).toBe(true);
    const portrait = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUlQAAAAASUVORK5CYII=';
    const retained: AnnotationOverlayPath = { id: 'blue', color: '#77bcff', width: 8,
      points: [[470, 500], [460, 427], [432, 366], [391, 324], [340, 310], [289, 324], [248, 366], [220, 427],
        [210, 500], [220, 573], [248, 634], [289, 676], [340, 690], [391, 676], [432, 634], [460, 573], [470, 500]] };
    const live: AnnotationOverlayPath = { id: 'red', points: [[520, 500], [700, 500], [665, 459], [700, 500], [665, 541]], color: '#ff737e', width: 5,
      active: true, author: 'viewer', name: '测试队友', avatar: portrait };
    const pushPaths = (paths: AnnotationOverlayPath[]) => app.evaluate((_electron, paths) => {
      global.voiceOverlayTest.annotation.update(global.voiceOverlayTest.capture.sessionId, paths);
    }, paths);
    await app.evaluate(({ BrowserWindow }, paths) => {
      const { annotation, capture, mainId } = global.voiceOverlayTest;
      const main = BrowserWindow.fromId(mainId)!;
      main.show();
      main.minimize();
      annotation.update(capture.sessionId, paths);
    }, [retained, live]);
    const overlayPage = () => app.windows().find(window => window.url().endsWith('/annotation-overlay.html'));
    await expect.poll(() => Boolean(overlayPage())).toBe(true);
    const page = overlayPage()!;
    const keptPath = page.locator('[data-stroke-id="blue"]');
    const livePath = page.locator('[data-stroke-id="red"]');
    await expect(keptPath).toHaveAttribute('d', annotationPath(retained.points));
    await expect(keptPath).toHaveAttribute('d', /Q460,427/);
    await expect(keptPath).toHaveCSS('filter', 'none');
    expect(await keptPath.evaluate(el => Number(el.getAttribute('stroke-width')) * 1920 / Math.max(innerWidth, innerHeight))).toBeCloseTo(8);
    await expect(livePath).toHaveAttribute('stroke', '#ff737e');
    await expect(page.locator('.annotation-name')).toHaveText('测试队友');
    await expect(page.locator('.annotation-avatar img')).toHaveAttribute('src', portrait);
    const displayBounds = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().bounds);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.fromId(global.voiceOverlayTest.mainId)!;
      const overlay = BrowserWindow.getAllWindows().find(window => window !== main)!;
      return { minimized: main.isMinimized(), visible: overlay.isVisible(), topmost: overlay.isAlwaysOnTop(),
        display: overlay.getContentBounds(),
        inactive: !overlay.isFocusable(), isolated: overlay.webContents.session !== main.webContents.session };
    })).toEqual({ minimized: true, visible: true, topmost: true, display: displayBounds, inactive: true, isolated: true });
    expect(await page.evaluate(() => typeof window.lycanDesktop)).toBe('undefined');
    const firstTag = page.locator('.annotation-caption').filter({ hasText: '测试队友' });
    const second: AnnotationOverlayPath = { ...retained, active: true, author: 'second', name: '第二位队友' };
    const secondTag = page.locator('.annotation-caption').filter({ hasText: '第二位队友' });
    await pushPaths([second, { ...live, points: [[975, 10]] }]);
    await expect(firstTag).toHaveClass(/is-left/);
    await expect(firstTag).toHaveClass(/is-below/);
    await expect(secondTag).not.toHaveClass(/is-left|is-below/);
    await pushPaths([second, live]);
    await expect(firstTag).toHaveClass(/is-left/);
    await expect(firstTag).toHaveClass(/is-below/);
    await expect(page.locator('.annotation-tip:visible')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('desktop-annotations.png'), omitBackground: true });
    await pushPaths([second, { ...live, active: false }]);
    await expect(firstTag).toBeVisible();
    await expect(secondTag).toBeVisible();
    await pushPaths([second, { ...live, active: false, name: undefined, avatar: undefined, fadeAt: Date.now() + 300 }]);
    await expect(firstTag).toHaveCount(0);
    await expect(secondTag).toBeVisible();
    await expect.poll(() => livePath.evaluate(path => Number(getComputedStyle(path).opacity))).toBeLessThan(0.95);
    await expect(livePath).toHaveCount(0);
    await expect(keptPath).toHaveCount(1);
    await app.evaluate(({ BrowserWindow }) => {
      const { annotation, capture, mainId } = global.voiceOverlayTest;
      annotation.update(capture.sessionId, []);
      const overlay = BrowserWindow.getAllWindows().find(window => window.id !== mainId)!;
      if (overlay.isVisible()) throw new Error('撤权后浮层仍在显示');
      capture.stopping = true;
      annotation.stop(capture.sessionId);
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  } finally { await app.close(); }
});

test('隔离覆盖页：真实协议与preload、说话展示、权限隔离、最小化、模式切换及清理', async () => {
  const env = desktopTestEnvironment(test.info().outputDir, 'http://127.0.0.1:1');
  if (process.env.LYCANSYNC_OVERLAY_TEST_DEV_URL) env.LYCANSYNC_DEV_RENDERER_URL = process.env.LYCANSYNC_OVERLAY_TEST_DEV_URL;
  const application = await electron.launch({ args: [resolve('tests/desktop/fixtures/voiceOverlayApp.cjs'),
    '--user-data-dir=' + test.info().outputPath('profile')], env });
  const messages: string[] = [];
  try {
    await expect.poll(() => application.evaluate(() => Boolean(global.voiceOverlayTest))).toBe(true);
    await application.evaluate((_electron, payload) => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.configure(owner, payload.settings);
      manager.update(owner, payload.snapshot);
    }, { settings, snapshot });
    await expect.poll(() => application.windows().some(window => window.url().startsWith('lycan://overlay/'))).toBe(true);
    const overlay = application.windows().find(window => window.url().startsWith('lycan://overlay/'))!;
    overlay.on('console', (message) => { if (message.type() === 'error') messages.push(message.text().slice(0, 500)); });
    overlay.on('pageerror', (error) => messages.push(error.message.slice(0, 500)));
    overlay.on('requestfailed', (request) => messages.push(`${request.url()} ${request.failure()?.errorText}`));
    await expect(overlay.getByText('测试成员', { exact: true })).toBeVisible();
    await expect(overlay.locator('.member')).toHaveClass(/speaking/);
    const rightAligned = await overlay.locator('.member').evaluate((element) => {
      const avatar = element.querySelector('.avatar')!.getBoundingClientRect();
      const name = element.querySelector('.name')!.getBoundingClientRect();
      return { background: getComputedStyle(element).backgroundColor, avatarAfterName: avatar.left >= name.right };
    });
    expect(rightAligned).toEqual({ background: 'rgba(0, 0, 0, 0)', avatarAfterName: true });
    await overlay.screenshot({ path: test.info().outputPath('overlay-right.png'), omitBackground: true });
    await application.evaluate((_electron, next) => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.configure(owner, next);
    }, { ...settings, x: 0 });
    await expect(overlay.locator('.voice-overlay')).not.toHaveClass(/align-right/);
    expect(await overlay.locator('.member').evaluate((element) => element.querySelector('.avatar')!.getBoundingClientRect().right
      <= element.querySelector('.name')!.getBoundingClientRect().left)).toBe(true);
    await overlay.screenshot({ path: test.info().outputPath('overlay-left.png'), omitBackground: true });
    const state = await application.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.fromId(global.voiceOverlayTest.mainId)!;
      const overlay = BrowserWindow.getAllWindows().find((window) => window !== main)!;
      main.minimize();
      return { parent: overlay.getParentWindow()?.id ?? null, topmost: overlay.isAlwaysOnTop(),
        visible: overlay.isVisible(), focusable: overlay.isFocusable(),
        distinctSession: overlay.webContents.session !== main.webContents.session };
    });
    expect(state).toEqual({ parent: null, topmost: true, visible: true, focusable: false, distinctSession: true });
    expect(await overlay.evaluate(() => ({ desktop: typeof window.lycanDesktop,
      bridge: Object.keys(window.lycanOverlayView ?? {}).sort() }))).toEqual({ desktop: 'undefined', bridge: ['onView', 'ready'] });
    expect(await overlay.evaluate(async () => {
      try { await fetch('lycan://app/api/auth/me'); return false; } catch { return true; }
    })).toBe(true);
    expect(await overlay.evaluate(async () => {
      try { await fetch('https://example.com/'); return false; } catch { return true; }
    })).toBe(true);
    await application.evaluate((_electron, next) => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.configure(owner, next);
      manager.edit(owner, true);
    }, { ...settings, scale: 125 });
    await expect(overlay.locator('.voice-overlay')).toHaveClass(/editing/);
    await expect(overlay.locator('.voice-overlay')).toHaveCSS('app-region', 'drag');
    await expect(overlay.locator('.voice-overlay')).toHaveCSS('background-color', 'rgba(16, 20, 25, 0.87)');
    expect(await overlay.locator('.avatar').evaluate((element) => getComputedStyle(element).width)).toBe('35px');
    await overlay.screenshot({ path: test.info().outputPath('overlay-preview.png'), omitBackground: true });
    const previous = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(window => window.id !== global.voiceOverlayTest.mainId)!.getBounds());
    await application.evaluate(() => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.update(owner, { sequence: 2, roomId: null, status: 'hidden', members: [] });
    });
    await expect(overlay.locator('.member')).toHaveCount(3);
    for (const name of ['狼', 'wolf', '非常个性的昵称用户']) await expect(overlay.getByText(name, { exact: true })).toBeVisible();
    await expect(overlay.locator('.audio-badge')).toHaveCount(2);
    await expect(overlay.getByLabel('wolf，麦克风已关闭').locator('.avatar .lucide-mic-off')).toBeVisible();
    await expect(overlay.getByLabel('非常个性的昵称用户，已停止收听').locator('.avatar .lucide-headphone-off')).toBeVisible();
    const geometry = await overlay.locator('.member').first().evaluate(element => {
      const avatar = element.querySelector('.avatar')!;
      const name = element.querySelector('.name')!;
      return { avatarHeight: avatar.getBoundingClientRect().height, nameHeight: name.getBoundingClientRect().height,
        border: getComputedStyle(avatar).borderWidth, font: getComputedStyle(name).fontSize,
        rowHeight: element.getBoundingClientRect().height, defaultAvatar: !!element.querySelector('.avatar svg'),
        frame: getComputedStyle(element.closest('.voice-overlay')!).borderWidth };
    });
    expect(geometry).toEqual({ avatarHeight: 35, nameHeight: 35, border: '0px', font: '18.75px', rowHeight: 43, defaultAvatar: true, frame: '0px' });
    await overlay.screenshot({ path: test.info().outputPath('overlay-test-members.png'), omitBackground: true });
    await application.evaluate((_electron, next) => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.update(owner, { ...next, sequence: 3 });
      manager.edit(owner, false);
    }, snapshot);
    await expect(overlay.locator('.member')).toHaveCount(1);
    await expect(overlay.locator('.voice-overlay')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find(window => window.id !== global.voiceOverlayTest.mainId)!.getBounds())).toEqual(previous);

    await application.evaluate((_electron, next) => {
      const { manager, owner } = global.voiceOverlayTest;
      manager.edit(owner, false);
      manager.configure(owner, next);
      manager.update(owner, { sequence: 4, roomId: 'synthetic-room', status: 'connected', members: [
        { identity: 'one', name: '测试成员', microphone: false, listening: true, speaking: false },
      ] });
    }, { ...settings, mode: 'speaking' as const });
    await expect(overlay.locator('.member')).toHaveCount(0);
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .find((window) => window.id !== global.voiceOverlayTest.mainId)!.isVisible())).toBe(false);
    await application.evaluate(() => global.voiceOverlayTest.manager.clear());
    await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    expect(await application.evaluate(() => global.voiceOverlayTest.failures)).toEqual([]);
  } catch (error) {
    await test.info().attach('overlay-errors', { body: messages.slice(-30).join('\n'), contentType: 'text/plain' });
    console.error(messages.slice(-30).join('\n'));
    console.error(await application.evaluate(({ BrowserWindow }) => ({ failures: global.voiceOverlayTest.failures,
      windows: BrowserWindow.getAllWindows().map((window) => ({ id: window.id, url: window.webContents.getURL() })) })));
    throw error;
  } finally { await application.close(); }
});
