import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { expectPassiveToggleRow } from './settings-toggle';

async function selectPersonalPresence(menu: Locator, label: string) {
  await menu.getByRole('group', { name: '在线状态', exact: true }).getByRole('button', { name: label, exact: true }).click();
}

const groupId = '01b08c29-d1e5-4bca-987f-64946541e93b';
const friendId = 'a1ae7096-049b-46ed-8e62-4f3dd0e7f80d';
const secondId = 'b2ae7096-049b-46ed-8e62-4f3dd0e7f80d';
const user = { id: '2d983469-4442-44f5-b5a8-f3819f16a611', nickname: '维克罗德', avatar: '',
  signature: '一起开黑，慢慢来。', administrator: true, createdAt: '2026-09-01T00:00:00Z' };
const members = [
  { userId: user.id, nickname: user.nickname, avatar: '', role: 'OWNER', joinedAt: user.createdAt },
  { userId: friendId, nickname: '阿岚', avatar: '', signature: '准备打团。', role: 'MEMBER', joinedAt: user.createdAt },
  { userId: secondId, nickname: '小满', avatar: '', role: 'MEMBER', joinedAt: user.createdAt },
];
const group = { id: groupId, name: '周末开黑', description: '资料卡布局检查', avatar: '', role: 'OWNER',
  memberCount: members.length, createdAt: user.createdAt, updatedAt: user.createdAt, members };

test.beforeEach(async ({ page }) => {
  // 所有业务请求都停在本地模拟，不连接真实服务器或设备。
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 503, json: { detail: '未提供的测试接口' } }));
  await page.route('**/api/auth/options', route => route.fulfill({ json: { mode: 'invite', qqAvailable: false } }));
  await page.route('**/api/system/initialization', route => route.fulfill({ json: { initialized: true } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: user }));
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: 204 }));
  await page.route('**/api/rtc/room-occupancies', route => route.fulfill({ json: [] }));
  await page.route('**/api/rtc/voice-time', route => route.fulfill({ json: { seconds: 0 } }));
  await page.route('**/api/rtc/room-summary*', route => route.fulfill({ json: { participantCount: 0, participants: [] } }));
  await page.route('**/api/groups**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/groups') return route.fulfill({ json: [group] });
    if (url.pathname === `/api/groups/${groupId}`) return route.fulfill({ json: group });
    if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { messages: [], hasMore: false } });
    if (url.pathname.endsWith('/presence-changes')) return new Promise<void>(() => {});
    if (url.pathname.endsWith('/presences')) return route.fulfill({ json: members.map(member => ({ userId: member.userId,
      status: 'ONLINE', lastSeenAt: null, activityType: member.userId === friendId ? 'GAME' : null,
      activityName: member.userId === friendId ? '最终幻想14' : null,
      activityStartedAt: member.userId === friendId ? new Date(Date.now() - 600_000).toISOString() : null })) });
    if (url.pathname.endsWith('/profile')) return route.fulfill({ json: {
      userId: url.pathname.split('/').at(-2), signature: '今晚一起玩游戏。', sharedVoiceSeconds: 0,
    } });
    return route.fulfill({ status: 404 });
  });
});

for (const changeDuringLoading of [false, true]) {
  test(`减少动态效果时加载层不等待动画帧：${changeDuringLoading ? '加载中切换' : '启动偏好'}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: changeDuringLoading ? 'no-preference' : 'reduce' });
    await page.addInitScript(() => {
      const original = window.requestAnimationFrame.bind(window);
      const held: FrameRequestCallback[] = [];
      const scope = window as typeof window & { releaseLoadingFrames: () => void };
      scope.releaseLoadingFrames = () => {
        window.requestAnimationFrame = original;
        for (const callback of held.splice(0)) callback(performance.now());
      };
      // 只延迟加载层退场帧，避免其他布局任务掩盖是否仍依赖过渡回调。
      window.requestAnimationFrame = callback => original(time => {
        if (document.querySelector('.app-loading-leave-active')) held.push(callback);
        else callback(time);
      });
    });
    let releaseGroups: (() => Promise<void>) | undefined;
    if (changeDuringLoading) await page.route('**/api/groups', route => new Promise<void>(resolve => {
      releaseGroups = async () => { await route.fulfill({ json: [group] }); resolve(); };
    }));
    try {
      await page.goto('/');
      if (changeDuringLoading) {
        await expect(page.locator('.app-loading')).toBeVisible();
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await expect.poll(() => !!releaseGroups).toBe(true);
        await releaseGroups!(); releaseGroups = undefined;
      }
      await expect(page.locator('.app-content')).not.toHaveAttribute('inert');
      await expect(page.locator('.app-loading')).toHaveCount(0, { timeout: 1000 });
      const input = page.getByRole('textbox', { name: '消息内容', exact: true });
      await input.click();
      await input.pressSequentially('退场验证');
      await expect(input).toHaveValue('退场验证');
    } finally {
      await releaseGroups?.();
      await page.evaluate(() => (window as typeof window & { releaseLoadingFrames?: () => void }).releaseLoadingFrames?.());
    }
  });
}

test('各设置页说明共用同一位置和样式，诊断入口归入客户端', async ({ page }, testInfo) => {
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const intro = page.locator('.settings-page-intro');
  await expect(intro).toHaveCount(0);
  await expect(page.getByRole('button', { name: '关于与诊断', exact: true })).toHaveCount(0);
  let baseline: { x: number; y: number; width: number } | undefined;
  for (const name of ['语音与音频', '音效', '快捷键', '客户端', '服主管理']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(intro).toBeVisible();
    const bounds = await intro.boundingBox();
    const position = { x: bounds!.x, y: bounds!.y, width: bounds!.width };
    if (!baseline) baseline = position;
    expect(position, name).toEqual(baseline);
    await expect(intro).toHaveCSS('font-size', '14px');
    await expect(intro).toHaveCSS('margin-bottom', '24px');
    await page.locator('.settings-view').screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' });
  }
});

test('设置切栏淡入，右栏和个人状态卡常驻对齐', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '客户端', exact: true }).click();
  const settings = page.locator('.settings-view');
  const sidebar = settings.locator('.settings-sidebar');
  const footer = page.locator('.personal-card.settings-footer');
  const sampleFade = (name: string, selector: string) => settings.evaluate(async (view, { name, selector }) => {
    const button = [...view.querySelectorAll<HTMLButtonElement>('.settings-navigation button')]
      .find(item => item.textContent?.trim() === name)!;
    button.click();
    await Promise.resolve();
    const panel = view.querySelector(selector)!;
    return panel.getAnimations().filter(animation => animation instanceof CSSAnimation && animation.animationName === 'settings-section-reveal')
      .map(animation => ({ duration: animation.effect!.getTiming().duration,
        opacity: (animation.effect as KeyframeEffect).getKeyframes().map(frame => frame.opacity) }));
  }, { name, selector });
  for (const [name, selector] of [['语音与音频', '.audio-settings'], ['客户端', '.client-settings'], ['语音与音频', '.audio-settings']]) {
    expect(await sampleFade(name, selector)).toEqual([{ duration: 120, opacity: ['0.82', '1'] }]);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await sampleFade('客户端', '.client-settings')).toEqual([]);
  await expect(settings.getByRole('heading', { name: '客户端', exact: true })).toBeFocused();
  await expect(settings.getByRole('button', { name: /^(收起|展开)设置栏目$/ })).toHaveCount(0);
  for (const width of [1180, 600, 480]) {
    await page.setViewportSize({ width, height: 780 });
    expect((await sidebar.boundingBox())?.x).toBe((await footer.boundingBox())?.x);
    await expect(footer.getByRole('button', { name: '返回应用' })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`settings-${width}.png`), animations: 'disabled' });
  }
});

test('设置各栏目首次从顶部开始，切回恢复位置，关闭后重新开始', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 600 });
  await page.goto('/');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const content = page.locator('.settings-content');
  const top = () => content.evaluate(element => element.scrollTop);
  await click('设置');
  await content.evaluate(element => { element.scrollTop = 150; });
  expect(await top()).toBe(150);
  await click('语音与音频');
  await expect.poll(top).toBe(0);
  await content.evaluate(element => { element.scrollTop = 80; });
  await click('快捷键');
  await expect.poll(top).toBe(0);
  await click('账号设置');
  await expect.poll(top).toBe(150);
  await click('语音与音频');
  await expect.poll(top).toBe(80);
  await click('返回应用');
  await expect(content).toHaveCount(0);
  await click('设置');
  await expect.poll(top).toBe(0);
  await click('语音与音频');
  await expect.poll(top).toBe(0);
});

test('关于阅读页宽窄布局、外链和返回原位', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 720 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    window.open = url => {
      document.documentElement.dataset.openedExternalUrl = String(url);
      return null;
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '客户端', exact: true }).click();
  const settings = page.locator('.settings-view');
  const settingsScroll = settings.locator('.settings-content');
  const about = settings.getByRole('button', { name: '关于', exact: true });
  const footer = page.locator('.personal-card.settings-footer');
  const returnToChat = footer.getByRole('button', { name: '返回应用', exact: true });
  await expect(footer).toBeVisible();
  await about.focus();
  const previousScroll = await settingsScroll.evaluate(element => {
    element.scrollTop = 42;
    return element.scrollTop;
  });
  expect(previousScroll).toBeGreaterThan(0);
  const entryMotion = await about.evaluate((button: HTMLButtonElement) => new Promise(resolve => {
    const view = button.closest<HTMLElement>('.settings-view')!;
    const timeout = window.setTimeout(() => resolve(null), 1000);
    view.addEventListener('transitionrun', function onEntry(event) {
      const reader = event.target as HTMLElement;
      if (!reader.classList.contains('settings-about') || event.propertyName !== 'clip-path') return;
      view.removeEventListener('transitionrun', onEntry);
      window.clearTimeout(timeout);
      const transition = reader.getAnimations().find(animation => animation instanceof CSSTransition
        && animation.transitionProperty === 'clip-path')!;
      transition.pause();
      transition.currentTime = 80;
      resolve({ duration: transition.effect!.getTiming().duration,
        start: (transition.effect as KeyframeEffect).getKeyframes()[0].clipPath });
    });
    button.click();
  }));
  expect(entryMotion).toEqual({ duration: 160, start: 'inset(0px 0px 0px 100%)' });

  const reader = settings.getByRole('region', { name: '文档阅读' });
  const title = reader.getByRole('heading', { name: '关于 LycanSync', exact: true });
  const outline = reader.getByRole('navigation', { name: '本页目录' });
  const repositoryLink = reader.getByRole('article').getByRole('link', { name: '项目仓库', exact: true });
  const profileLink = reader.getByRole('link', { name: '作者 GitHub', exact: true });
  await expect(title).toBeFocused();
  await expect(settings.locator('.settings-main')).toBeVisible();
  await expect(settings.locator('.settings-main')).toHaveAttribute('inert', '');
  await page.screenshot({ path: testInfo.outputPath('about-enter.png') });
  await reader.evaluate(element => element.getAnimations().forEach(animation => animation.play()));
  await expect(outline.getByRole('link', { name: '怎么有了 LycanSync' })).toBeVisible();
  await expect(settings.getByRole('navigation', { name: '设置栏目' })).toBeHidden();
  await expect(returnToChat).toBeEnabled();
  await expect(repositoryLink).toHaveAttribute('href', 'https://github.com/Wreckloud/LycanSync');
  await expect(profileLink).toHaveAttribute('href', 'https://github.com/Wreckloud');
  const githubIcon = await repositoryLink.evaluate(link => getComputedStyle(link, '::before').maskImage);
  expect(githubIcon).toContain('github.svg');
  expect(await profileLink.evaluate(link => getComputedStyle(link, '::before').maskImage)).toBe(githubIcon);
  expect(await reader.getByRole('link', { name: 'OBS Studio' })
    .evaluate(link => getComputedStyle(link, '::before').maskImage)).toBe('none');
  await expect(reader.getByRole('button', { name: /^(收起|展开)目录$/ })).toHaveCount(0);
  await page.mouse.click(24, 100);
  await page.screenshot({ path: testInfo.outputPath('about-wide.png'), animations: 'disabled' });
  const documentScroll = reader.locator('.document-scroll');
  await repositoryLink.click();
  await expect(page.locator('html')).toHaveAttribute('data-opened-external-url', 'https://github.com/Wreckloud/LycanSync');
  const returnMotion = await reader.evaluate((element: HTMLElement) => new Promise(resolve => {
    element.addEventListener('transitionrun', event => {
      if (event.target !== element || event.propertyName !== 'opacity') return;
      const transitions = element.getAnimations().filter(animation => animation instanceof CSSTransition);
      const fade = transitions.find(animation => animation.transitionProperty === 'opacity')!;
      const fadeFrames = (fade.effect as KeyframeEffect).getKeyframes();
      const sidebar = element.closest('.settings-view')!.querySelector('.settings-sidebar')!;
      resolve({ duration: fade.effect!.getTiming().duration, opacity: fadeFrames.map(frame => frame.opacity),
        properties: transitions.map(animation => animation.transitionProperty), inert: element.inert, sidebarVisible: sidebar.getClientRects().length > 0 });
    });
    element.querySelector<HTMLButtonElement>('.document-back')!.click();
  }));
  expect(returnMotion).toEqual({ duration: 120, opacity: ['1', '0'], properties: ['opacity'], inert: true, sidebarVisible: true });
  const departing = settings.locator('.settings-about.settings-page-leave-active');
  await expect(departing).toHaveCount(0);
  await expect(about).toBeFocused();
  await expect(settings.getByRole('navigation', { name: '设置栏目' })).toBeVisible();
  await expect(footer).toBeVisible();
  await expect(returnToChat).toBeEnabled();
  await expect.poll(() => settingsScroll.evaluate(element => element.scrollTop)).toBe(previousScroll);
  await page.screenshot({ path: testInfo.outputPath('about-return.png') });

  await about.click();
  await page.setViewportSize({ width: 600, height: 780 });
  await expect(outline).toBeHidden();
  await expect(title).toBeVisible();
  await expect(returnToChat).toBeEnabled();
  await expect(reader.getByRole('button', { name: /目录/ })).toBeHidden();
  const narrowBody = await documentScroll.boundingBox();
  expect(narrowBody!.width).toBe(600);
  // 窄窗也为常驻身份卡保留底部空间，正文不能延伸到名片下方。
  const narrowFooter = (await footer.boundingBox())!;
  expect(narrowBody!.y + narrowBody!.height).toBe(narrowFooter.y);
  expect(narrowFooter.y + narrowFooter.height).toBe(780);
  await page.screenshot({ path: testInfo.outputPath('about-narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 920, height: 640 });
  await expect(outline).toBeVisible();
  await outline.getByRole('link', { name: '站在巨人的肩膀上' }).click();
  await expect(reader.getByRole('heading', { name: '站在巨人的肩膀上' })).toBeFocused();
  await page.setViewportSize({ width: 600, height: 780 });
  await expect(outline).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(reader).toHaveCSS('transition-property', 'none');
  await page.keyboard.press('Escape');
  await expect(settings.locator('.settings-about')).toHaveCount(0);
  await expect(about).toBeFocused();
  await expect(footer).toBeVisible();
  await expect(settings.getByRole('navigation', { name: '设置栏目' })).toBeVisible();

  await about.click();
  await expect(title).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await returnToChat.click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole('region', { name: '周末开黑群聊' })).toBeVisible();
  await page.getByRole('button', { name: '群成员和设置' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  await expect(reader).toHaveCount(0);
});

test('文档目录跟随长文滚动，章节跳转只移动正文', async ({ page }) => {
  const paragraph = '正文用于检查长文阅读。内容足够长时，目录会标记已经滚动到的章节。';
  const longText = Array.from({ length: 14 }, () => paragraph.repeat(5)).join('\n\n');
  const source = `# 阅读测试\n\n## 第一节\n\n${longText}\n\n## 第二节\n\n### 表格与示例\n\n| 功能 | 状态 |\n| --- | --- |\n| 目录 | 检查中 |\n\n${longText}\n\n## 末节\n\n文末短段落。`;
  await page.route(url => url.pathname.endsWith('/about.md') && url.searchParams.has('raw'),
    route => route.fulfill({ contentType: 'text/javascript', body: `export default ${JSON.stringify(source)}` }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '客户端', exact: true }).click();
  await page.getByRole('button', { name: '关于', exact: true }).click();
  const reader = page.getByRole('region', { name: '文档阅读' });
  const body = reader.locator('.document-scroll');
  const outline = reader.getByRole('navigation', { name: '本页目录' });
  const active = outline.locator('[aria-current="location"]');
  await expect(reader.getByRole('table')).toBeAttached();
  await expect(active).toHaveText('第一节');
  await expect(outline.getByRole('link', { name: '表格与示例' })).toHaveClass('is-subheading');
  await body.evaluate(element => {
    const heading = element.querySelector('[id="第二节"]')!;
    element.scrollTop += heading.getBoundingClientRect().top - element.getBoundingClientRect().top;
  });
  await expect(active).toHaveText('第二节');
  await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(active).toHaveText('末节');
  await outline.getByRole('link', { name: '表格与示例' }).click();
  await expect(active).toHaveText('表格与示例');
  await expect(reader.getByRole('heading', { name: '表格与示例' })).toBeFocused();
  expect(new URL(page.url()).hash).toBe('');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('短按钮紧凑，滑条和快捷键操作区同宽，窄窗不溢出', async ({ page }, testInfo) => {
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const account = page.locator('.account-settings');
  await expect(account.getByRole('button', { name: '退出登录', exact: true })).toHaveCSS('width', '74px');
  await expect(page.locator('.activity-presence .presence-mode-switch')).toHaveCSS('width', '152px');
  const presence = page.locator('.activity-presence .presence-mode-switch');
  const original = (await presence.boundingBox())!;
  await presence.getByRole('button', { name: '隐身', exact: true }).click();
  const switched = (await presence.boundingBox())!;
  expect(switched.x).toBeCloseTo(original.x, 0);
  expect(switched.y).toBeCloseTo(original.y, 0);
  await page.getByRole('button', { name: '快捷键', exact: true }).click();
  const mode = page.locator('.shortcut-settings .voice-mode-switch');
  await expect(mode).toHaveCSS('width', '280px');
  const baseline = (await mode.boundingBox())!;
  for (const controls of await page.locator('.shortcut-controls').all()) {
    const bounds = (await controls.boundingBox())!;
    expect(bounds.width).toBe(280);
    expect(bounds.x).toBeCloseTo(baseline.x, 0);
  }
  await page.getByRole('button', { name: '音效', exact: true }).click();
  const chooser = page.getByRole('button', { name: '选择音效', exact: true });
  const section = page.locator('.sound-settings');
  expect((await chooser.boundingBox())!.width).toBe((await section.boundingBox())!.width);
  await page.setViewportSize({ width: 640, height: 820 });
  for (const name of ['账号设置', '语音与音频', '音效', '快捷键', '客户端', '服主管理']) {
    await page.getByRole('button', { name, exact: true }).click();
    const content = page.locator('.settings-view');
    await expect.poll(() => content.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await content.screenshot({ path: testInfo.outputPath(`${name}-narrow.png`), animations: 'disabled' });
  }
});

test('底部整块资料打开菜单，编辑沿用设置且返回原入口，不改底部布局', async ({ page }) => {
  await page.goto('/');
  const footer = page.locator('.group-conversation > .personal-card');
  const bounds = await footer.boundingBox();
  await expect(footer.locator('.personal-avatar')).toHaveCSS('cursor', 'pointer');
  await expect(footer.locator('[data-identity-name]')).toHaveCSS('cursor', 'pointer');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  await expect(menu).toBeVisible();
  await expect(menu).toContainText(user.signature);
  await expect(menu.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(1);
  await expect(menu.getByRole('group', { name: '在线状态', exact: true })).toHaveCount(1);
  expect(await footer.boundingBox()).toEqual(bounds);
  await page.screenshot({ path: test.info().outputPath('personal-menu.png') });
  await menu.getByRole('button', { name: '编辑个人资料', exact: true }).click();
  await expect(page.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  await expect(menu).toHaveCount(0);
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await expect(page.locator('.group-conversation > .personal-card').getByRole('button', { name: '个人菜单', exact: true })).toBeFocused();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  await expect(menu).toHaveCount(0);
  const settingsIdentity = page.getByLabel('个人状态与返回应用', { exact: true });
  await expect(settingsIdentity.locator('[data-identity-name]')).toHaveCSS('cursor', 'pointer');
  await settingsIdentity.getByRole('button', { name: '个人菜单', exact: true }).click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('button', { name: '语音与音频', exact: true })).toHaveCount(0);
  await menu.getByRole('button', { name: '快捷键', exact: true }).click();
  await expect(page.getByRole('heading', { name: '快捷键', exact: true })).toBeVisible();
  await expect(menu).toHaveCount(0);
  await settingsIdentity.getByRole('button', { name: '个人菜单', exact: true }).click();
  await menu.getByRole('button', { name: '编辑个人资料', exact: true }).click();
  await expect(page.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('settings-identity-menu.png') });
});

test('底部设置图标对齐个人资料，鼠标与键盘反馈区分', async ({ page }, testInfo) => {
  await page.goto('/');
  const footer = page.locator('.group-conversation > .personal-card');
  const gear = footer.getByRole('button', { name: '设置', exact: true });
  await gear.hover();
  await expect(gear).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(gear).toHaveCSS('border-top-width', '0px');
  await expect(gear).toHaveCSS('outline-style', 'none');
  await expect(gear.locator('svg')).toHaveAttribute('height', '16');
  const centerY = async (element: Locator) => {
    const bounds = (await element.boundingBox())!;
    return bounds.y + bounds.height / 2;
  };
  const iconCenter = await centerY(gear.locator('svg'));
  expect(iconCenter).toBeCloseTo(await centerY(footer.locator('.personal-avatar')), 0);
  expect(iconCenter).toBeCloseTo(await centerY(footer.locator('.personal-copy')), 0);
  await footer.screenshot({ path: testInfo.outputPath('personal-settings-hover.png') });

  await footer.getByRole('button', { name: '个人菜单', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(gear).toBeFocused();
  await expect(gear).toHaveCSS('outline-style', 'solid');
  await gear.press('Enter');
  await expect(page.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  const back = page.getByRole('button', { name: '返回应用', exact: true });
  await expect(back.locator('svg')).toHaveAttribute('height', '16');
  await back.click();
  await expect(gear).toBeFocused();
});

test('成员悬浮按需读资料与共同连麦，移入卡片保持，Esc 关闭且缓存避免重复读取', async ({ page }) => {
  let requests = 0;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/groups/${groupId}/members/${friendId}/profile`, async route => {
    requests++;
    await ready;
    return route.fulfill({ json: { userId: friendId, signature: '准备打团。', sharedVoiceSeconds: 151200 } });
  });
  await page.goto('/');
  expect(requests).toBe(0);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const navigation = page.getByRole('navigation', { name: '设置栏目' }).locator('.settings-navigation');
  const hoverTab = navigation.getByRole('button', { name: '音效', exact: true });
  await hoverTab.hover();
  await expect(hoverTab).toHaveCSS('background-color', 'rgb(21, 26, 32)');
  await navigation.screenshot({ path: test.info().outputPath('settings-tab-colors.png') });
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await expect(navigation).toHaveCount(0);

  const friend = page.getByRole('button', { name: '查看 阿岚 的资料', exact: true });
  await expect(friend).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await friend.hover();
  const card = page.getByRole('dialog', { name: '成员资料', exact: true });
  const memberHoverColor = 'color(srgb 0.101961 0.12549 0.152941 / 0.5)';
  await expect(friend).toHaveCSS('background-color', memberHoverColor);
  await expect(card).toHaveCount(0);
  await friend.screenshot({ path: test.info().outputPath('member-row-hover.png') });
  await page.clock.resume();
  await expect(card).toBeVisible();
  await expect(friend).toHaveCSS('background-color', memberHoverColor);
  const body = card.locator('.profile-popover-content');
  const initialHeight = (await body.boundingBox())!.height;
  await expect(card).toContainText('准备打团。');
  release();
  await expect(card).toContainText('准备打团。');
  await expect(card.locator('.profile-voice-time')).toHaveText('一起开黑的时间已经有 42 小时了');
  expect((await body.boundingBox())!.height).toBe(initialHeight);
  await expect(card).toContainText('最终幻想14');
  await expect(card.locator('.profile-popover-status')).toHaveCount(0);
  await expect(friend.locator('.member-activity')).toHaveText(/^正在玩\s*最终幻想14$/);
  const directoryBounds = await page.locator('.members-directory').boundingBox();
  const cardBounds = await card.boundingBox();
  expect(cardBounds!.x + cardBounds!.width).toBeLessThanOrEqual(directoryBounds!.x - 6);
  const elapsed = await card.locator('.profile-popover-activity').innerText();
  await expect.poll(() => card.locator('.profile-popover-activity').innerText(), { timeout: 2500 }).not.toBe(elapsed);
  await card.hover();
  await expect(card).toBeVisible();
  await page.waitForTimeout(300);
  await expect(card).toBeVisible();
  await expect(friend).toHaveAttribute('aria-expanded', 'true');
  await expect(friend).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const x = Math.floor(cardBounds!.x) - 8;
  const y = Math.floor(directoryBounds!.y) - 8;
  await page.screenshot({ path: test.info().outputPath('member-profile.png'), clip: {
    x, y, width: page.viewportSize()!.width - x,
    height: Math.ceil(cardBounds!.y + cardBounds!.height) - y + 16,
  } });
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(friend).toHaveAttribute('aria-expanded', 'false');
  await expect(friend).toBeFocused();
  await page.mouse.move(400, 200);
  await friend.hover();
  await expect(card).toBeVisible();
  expect(requests).toBe(1);
  await page.evaluate(() => {
    const starts: string[] = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const element = record.target as HTMLElement;
        if (element.matches?.('.profile-popover.surface-side-enter-active')) {
          starts.push(element.querySelector('.profile-popover-identity strong')?.textContent ?? '');
        }
      }
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
    (window as unknown as { profileEntrances: string[] }).profileEntrances = starts;
  });
  const second = page.getByRole('button', { name: '查看 小满 的资料', exact: true });
  await second.hover();
  await expect.poll(() => page.evaluate(() => (window as unknown as { profileEntrances: string[] }).profileEntrances)).toContain('小满');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('小满');
  await expect(second).toHaveAttribute('aria-expanded', 'true');
  await expect(friend).toHaveAttribute('aria-expanded', 'false');
  await card.hover();
  await page.screenshot({ path: test.info().outputPath('member-profile-switched.png') });
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  await expect(card).toHaveCount(0);
  await friend.hover();
  await expect(page.getByRole('dialog', { name: '个人菜单', exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});

test('共同连麦读取失败不冒充无记录，重试确认零时长时显示空态，自己无记录也隐藏', async ({ page }) => {
  let failed = true;
  await page.route(`**/api/groups/${groupId}/members/${friendId}/profile`, route => failed
    ? route.fulfill({ status: 503, json: { detail: '成员资料暂时无法读取' } })
    : route.fulfill({ json: { userId: friendId, signature: '准备打团。', sharedVoiceSeconds: 0 } }));
  await page.goto('/');
  await page.getByRole('button', { name: '查看 阿岚 的资料', exact: true }).hover();
  const card = page.getByRole('dialog', { name: '成员资料', exact: true });
  await expect(card.getByRole('alert')).toBeVisible();
  await expect(card).toContainText('准备打团。');
  await expect(card.locator('.profile-voice-time')).toHaveCount(0);
  failed = false;
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await expect(card.locator('.profile-voice-time')).toHaveText('你们还没有一起开过黑');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: `查看 ${user.nickname} 的资料`, exact: true }).click();
  await expect(card).toContainText(user.signature);
  await expect(card.locator('.profile-voice-time')).toHaveCount(0);
});

test('签名读取失败可以在卡片重试，旧请求不能覆盖新成员', async ({ page }) => {
  const withoutSignature = { ...group, members: members.map(member => member.userId === friendId ? { ...member, signature: undefined } : member) };
  await page.route('**/api/groups', route => route.fulfill({ json: [withoutSignature] }));
  await page.route('**/api/groups/' + groupId, route => route.fulfill({ json: withoutSignature }));
  let attempts = 0;
  await page.route(`**/api/groups/${groupId}/members/${friendId}/profile`, async route => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { detail: '签名暂时不可用' } });
    await new Promise(resolve => setTimeout(resolve, 700));
    try { await route.fulfill({ json: { userId: friendId, signature: '旧成员的迟到签名' } }); }
    catch { /* 切换成员已取消请求。 */ }
  });
  await page.goto('/');
  await page.getByRole('button', { name: '查看 阿岚 的资料', exact: true }).hover();
  const card = page.getByRole('dialog', { name: '成员资料', exact: true });
  await expect(card).toContainText('签名暂时不可用');
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('button', { name: '查看 小满 的资料', exact: true }).click();
  await expect(card).toContainText('小满');
  await expect(card).toContainText('今晚一起玩游戏。');
  await page.waitForTimeout(800);
  await expect(card).not.toContainText('旧成员的迟到签名');
});

test('群菜单从上方展开，普通对话框关闭时只淡出并还原焦点', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  const menu = page.getByRole('button', { name: '群组菜单' });
  const opening = await menu.evaluate(async (button: HTMLButtonElement) => {
    button.click();
    await Promise.resolve();
    return document.querySelector('.group-menu-options')?.getAnimations()
      .filter(a => a instanceof CSSAnimation && a.animationName === 'surface-in')
      .map(a => a.effect!.getTiming().duration);
  });
  expect(opening).toEqual([120]);
  await menu.click();
  const trigger = page.getByRole('button', { name: '创建群组', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '加入群组' });
  await expect(dialog.locator('..')).toHaveCSS('opacity', '1');
  const motion = await dialog.getByRole('button', { name: '取消' }).evaluate(async (button: HTMLButtonElement) => {
    const panel = button.closest('[role="dialog"]')!;
    button.click();
    await Promise.resolve();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return [panel, panel.parentElement!].flatMap(node => node.getAnimations())
      .filter(a => a instanceof CSSTransition).map(a => [a.transitionProperty, a.effect!.getTiming().duration]);
  });
  expect(motion).toEqual([['opacity', 120]]);
  await expect(trigger).toBeFocused();
});

test('窄窗口卡片保持在可视区，自己的成员卡不请求补充资料', async ({ page }) => {
  await page.setViewportSize({ width: 440, height: 640 });
  let requests = 0;
  page.on('request', request => { if (request.url().endsWith('/profile')) requests++; });
  await page.goto('/');
  await page.getByRole('button', { name: '群成员和设置' }).click();
  await page.getByRole('button', { name: `查看 ${user.nickname} 的资料`, exact: true }).click();
  const card = page.getByRole('dialog', { name: '成员资料', exact: true });
  await expect(card).toContainText(user.signature);
  expect(requests).toBe(0);
  const bounds = (await card.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(440);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(640);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '个人菜单', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '个人菜单', exact: true })).toHaveCSS('opacity', '1');
  await page.screenshot({ path: test.info().outputPath('personal-menu-narrow.png') });
});

test('个人面板固定在个人栏上方，切换状态不移动，窄窗可滚动并支持键盘', async ({ page }) => {
  await page.goto('/');
  const trigger = page.getByRole('button', { name: '个人菜单', exact: true });
  await trigger.click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  await expect(menu).toHaveCSS('opacity', '1');
  const original = (await menu.boundingBox())!;
  const footer = (await page.locator('.group-conversation > .personal-card').boundingBox())!;
  expect(original.y + original.height).toBeCloseTo(footer.y - 8, 0);
  expect(original.x + original.width).toBeCloseTo(Math.min(footer.x + footer.width, page.viewportSize()!.width - 8), 0);
  const statusTrigger = menu.getByRole('group', { name: '在线状态', exact: true });
  const nameBefore = await trigger.locator('[data-identity-name]').boundingBox();
  await selectPersonalPresence(menu, '隐身');
  await expect(statusTrigger.getByRole('button', { name: '隐身', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await trigger.locator('[data-identity-name]').boundingBox()).toEqual(nameBefore);
  expect(await menu.boundingBox()).toEqual(original);
  await statusTrigger.getByRole('button', { name: '隐身', exact: true }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(statusTrigger.getByRole('button', { name: '在线', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await menu.boundingBox()).toEqual(original);
  await page.setViewportSize({ width: 440, height: 320 });
  // 切入窄布局时成员栏会收起，个人菜单随入口一起关闭。
  await expect(menu).toHaveCount(0);
  await page.getByRole('button', { name: '群成员和设置' }).click();
  await trigger.click();
  await expect(menu).toHaveCSS('opacity', '1');
  await expect.poll(async () => {
    const bounds = await menu.boundingBox();
    return Boolean(bounds && bounds.x >= 7 && bounds.y >= 7
      && bounds.x + bounds.width <= 433 && bounds.y + bounds.height <= 313);
  }).toBe(true);
  expect(await menu.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await menu.getByRole('button', { name: '退出登录', exact: true }).scrollIntoViewIfNeeded();
  await expect(menu.getByRole('button', { name: '退出登录', exact: true })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('personal-menu-resized.png') });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('迟到的语音时长使个人面板平滑向上伸展，右边与底边保持固定', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/rtc/voice-time', async route => {
    await pending;
    await route.fulfill({ json: { seconds: 90000 } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  await expect(menu).toHaveCSS('opacity', '1');
  const before = (await menu.boundingBox())!;
  const samples = menu.evaluate(async element => {
    const frames = [];
    for (let frame = 0; frame < 36; frame++) {
      await new Promise(requestAnimationFrame);
      const rect = element.getBoundingClientRect();
      frames.push({ height: rect.height, bottom: rect.bottom, right: rect.right,
        actionsBottom: element.querySelector('.personal-menu-actions')!.getBoundingClientRect().bottom });
    }
    return frames;
  });
  release();
  await expect(menu).toContainText('累计已与朋友开黑了 25 小时');
  const frames = await samples;
  const after = (await menu.boundingBox())!;
  expect(after.height).toBeGreaterThan(before.height);
  expect(frames.some(frame => frame.height > before.height + 1 && frame.height < after.height - 1)).toBe(true);
  for (const frame of frames) {
    expect(frame.bottom).toBeCloseTo(before.y + before.height, 0);
    expect(frame.right).toBeCloseTo(before.x + before.width, 0);
    expect(frame.actionsBottom).toBeCloseTo(before.y + before.height - 13, 0);
  }
  await page.screenshot({ path: test.info().outputPath('personal-menu-stable.png') });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await menu.evaluate(element => getComputedStyle(element).transitionDuration.split(',').every(value => parseFloat(value) === 0))).toBe(true);
  expect(errors).toEqual([]);
});

test('个人菜单空闲时直接退出，保留登录凭据', async ({ page }) => {
  let logoutRequests = 0;
  await page.route('**/api/auth/logout', route => { logoutRequests++; return route.fulfill({ status: 204 }); });
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  await page.getByRole('dialog', { name: '个人菜单', exact: true }).getByRole('button', { name: '退出登录', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '退出当前账号？', exact: true });
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  expect(logoutRequests).toBe(0);
  await expect(page.getByRole('checkbox', { name: '记住账号', exact: true })).toBeChecked();
  await expect(confirmation).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('account-preview.png') });
  await expect(page.getByRole('button', { name: '个人菜单', exact: true })).toHaveCount(0);
  await page.getByRole('checkbox', { name: '记住账号', exact: true }).uncheck();
  await expect(page.getByRole('button', { name: '个人菜单', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('button', { name: '个人菜单', exact: true })).toBeVisible();
});

test('录制时从账号设置退出需确认，Esc 取消保留当前页面且不注销', async ({ page }) => {
  let logoutRequests = 0;
  await page.route('**/api/auth/logout', route => { logoutRequests++; return route.fulfill({ status: 204 }); });
  await installRecordingDesktop(page, true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const exit = page.locator('.account-settings').getByRole('button', { name: '退出登录', exact: true });
  await exit.click();
  const confirmation = page.getByRole('dialog', { name: '退出当前账号？', exact: true });
  await expect(page.locator('.dialog-backdrop')).toHaveCSS('opacity', '1');
  expect(logoutRequests).toBe(0);
  await expect(confirmation).toContainText('录像会停止并保存');
  await expect(confirmation).not.toContainText('诊断');
  await confirmation.screenshot({ path: test.info().outputPath('logout-confirmation.png') });
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '账号设置', exact: true })).toBeVisible();
  await expect(exit).toBeFocused();
  expect(logoutRequests).toBe(0);
});

test('清除凭据有独立确认，取消保留账号，确认后才撤销', async ({ page }) => {
  await page.route('**/api/auth/account', route => route.fulfill({ json: { administrator: true } }));
  await page.route('**/api/auth/qq/binding', route => route.fulfill({ json: { bound: false } }));
  let logoutRequests = 0;
  await page.route('**/api/auth/logout', route => { logoutRequests++; return route.fulfill({ status: 204 }); });
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  await page.getByRole('dialog', { name: '个人菜单', exact: true }).getByRole('button', { name: '退出登录', exact: true }).click();
  await page.getByText('更多', { exact: true }).click();
  const clear = page.getByRole('button', { name: '清除本机登录凭据', exact: true });
  await clear.click();
  const confirmation = page.getByRole('dialog', { name: '清除本机登录凭据？', exact: true });
  await expect(confirmation).toContainText('清除后需要在服务器终端生成登录链接');
  expect(logoutRequests).toBe(0);
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(clear).toBeFocused();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await clear.click();
  await confirmation.getByRole('button', { name: '我能操作服务器，继续清除' }).click();
  await expect(confirmation).toHaveCount(0);
  expect(logoutRequests).toBe(1);
  await expect(page.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
});

test('个人菜单沿语音菜单方向展开收起，减少动态效果时跳过位移', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: '个人菜单', exact: true })).toBeVisible();
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    await page.emulateMedia({ reducedMotion });
    const enter = await page.evaluate(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="个人菜单"]')!.click();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const menu = document.querySelector<HTMLElement>('.profile-popover.is-personal')!;
      getComputedStyle(menu).transform;
      return menu.getAnimations().flatMap(animation => (animation.effect as KeyframeEffect).getKeyframes())
        .filter(frame => frame.transform).map(frame => new DOMMatrixReadOnly(String(frame.transform)).m42);
    });
    expect(enter.includes(4), JSON.stringify(enter)).toBe(reducedMotion === 'no-preference');
    const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
    await expect(menu).toHaveCSS('opacity', '1');
    await expect(menu).toHaveCSS('transform', 'none');
    const leave = await page.evaluate(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const menu = document.querySelector<HTMLElement>('.profile-popover.is-personal');
      if (menu) getComputedStyle(menu).transform;
      return { inert: menu?.inert ?? true, transforms: menu?.getAnimations()
        .flatMap(animation => (animation.effect as KeyframeEffect).getKeyframes())
        .filter(frame => frame.transform).map(frame => new DOMMatrixReadOnly(String(frame.transform)).m42) ?? [] };
    });
    expect(leave.inert).toBe(true);
    expect(leave.transforms.includes(4), JSON.stringify(leave.transforms)).toBe(reducedMotion === 'no-preference');
    await expect(page.locator('.profile-popover.is-personal')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '个人菜单', exact: true })).toBeFocused();
  }
});

test('头像只给卡片头部提供暗色调，快速开关后菜单仍可操作', async ({ page }) => {
  const avatar = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 24;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'rgb(236, 73, 62)';
    context.fillRect(0, 0, 24, 24);
    return canvas.toDataURL('image/png');
  });
  await page.route('**/api/auth/me', route => route.fulfill({ json: { ...user, avatar } }));
  await page.goto('/');
  const trigger = page.getByRole('button', { name: '个人菜单', exact: true });
  await trigger.click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  await expect(menu.locator('.profile-popover-banner')).toHaveCSS('background-color', 'rgb(73, 38, 41)');
  await page.keyboard.press('Escape');
  await trigger.click();
  await expect(menu.getByRole('button', { name: '语音与音频', exact: true })).toHaveCount(0);
  await menu.getByRole('button', { name: '快捷键', exact: true }).click();
  await expect(page.getByRole('heading', { name: '快捷键', exact: true })).toBeVisible();
});

test('设置身份菜单选择隐身与主界面同步，首个心跳不短暂在线，切回在线可继续使用', async ({ page }) => {
  const heartbeats: Array<{ status: string; activity: unknown }> = [];
  await page.route('**/api/presence/heartbeat', route => {
    heartbeats.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const trigger = page.getByRole('button', { name: '个人菜单', exact: true });
  await trigger.click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  const statusTrigger = menu.getByRole('group', { name: '在线状态', exact: true });
  await selectPersonalPresence(menu, '隐身');
  await expect.poll(() => heartbeats.at(-1)?.status).toBe('OFFLINE');
  await expect(menu.locator('.profile-popover-identity .personal-avatar')).toHaveAttribute('aria-label', '隐身');
  await expect(statusTrigger.getByRole('button', { name: '隐身', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: test.info().outputPath('invisible-menu.png') });
  heartbeats.length = 0;
  await page.reload();
  await expect.poll(() => heartbeats.length).toBeGreaterThan(0);
  expect(heartbeats.every(heartbeat => heartbeat.status === 'OFFLINE' && heartbeat.activity === null)).toBe(true);
  await trigger.click();
  await selectPersonalPresence(menu, '在线');
  await expect.poll(() => heartbeats.at(-1)?.status).toBe('ONLINE');
  await expect(menu.locator('.profile-popover-identity .personal-avatar')).toHaveAttribute('aria-label', '在线');
});

test('状态同步失败在菜单内提示，重试不退出账号或清除选择', async ({ page }) => {
  let fail = false;
  await page.route('**/api/presence/heartbeat', route => route.fulfill({ status: fail ? 503 : 204 }));
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  const statusTrigger = menu.getByRole('group', { name: '在线状态', exact: true });
  fail = true;
  await selectPersonalPresence(menu, '隐身');
  await expect(menu.getByRole('alert')).toContainText('尚未同步');
  await expect(statusTrigger.getByRole('button', { name: '隐身', exact: true })).toHaveAttribute('aria-pressed', 'true');
  fail = false;
  await selectPersonalPresence(menu, '隐身');
  await expect(menu.getByRole('alert')).toHaveCount(0);
  await expect(menu.locator('.profile-popover-identity .personal-avatar')).toHaveAttribute('aria-label', '隐身');
});

test('快捷键录入松开后保存，冲突保持原设置，取消不会丢失绑定', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    window.lycanAudioShortcuts = {
      begin: async () => 'mock-owner',
      readHold: async () => false, onHold: () => () => {},
      configure: async (_owner, bindings, pushToTalk) => {
        if (pushToTalk && sessionStorage.getItem('hold-voice-mode')) {
          await new Promise<void>(resolve => window.addEventListener('finish-voice-mode', () => resolve(), { once: true }));
        }
        if (bindings.microphone === 'Ctrl+K' || (pushToTalk && sessionStorage.getItem('reject-voice-mode'))) throw new Error('occupied');
      },
      activate: async () => {}, capture: async () => {}, end: async () => {}, onAction: () => () => {}, onError: () => () => {},
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  await page.getByRole('dialog', { name: '个人菜单', exact: true }).getByRole('button', { name: '快捷键', exact: true }).click();
  const recorder = page.getByRole('button', { name: '设置麦克风静音／恢复快捷键', exact: true });
  const recording = page.getByRole('button', { name: '设置开始／停止录制快捷键', exact: true });
  await expect(recording).toHaveText('未设置');
  await recording.click();
  await recording.press('Control+Shift+r');
  await expect(recording).toHaveText('Ctrl+Shift+R');
  await page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '录制快捷键' }) })
    .screenshot({ path: testInfo.outputPath('recording-shortcut.png') });
  await expect(recorder).toHaveText('未设置');
  const bindingWidth = (await recorder.boundingBox())!.width;
  await recorder.click();
  await expect(recorder).toHaveAttribute('aria-pressed', 'true');
  expect((await recorder.boundingBox())!.width).toBe(bindingWidth);
  await recorder.press('Control+m');
  await expect(recorder).toHaveText('Ctrl+M');
  expect((await recorder.boundingBox())!.width).toBe(bindingWidth);
  expect((await page.getByRole('button', { name: '设置停止／恢复收听快捷键', exact: true }).boundingBox())!.width).toBe(bindingWidth);
  await recorder.click();
  await recorder.press('Control+k');
  await expect(page.getByRole('alert')).toContainText('占用');
  await expect(recorder).toHaveText('Ctrl+M');
  await recorder.click();
  await recorder.press('Escape');
  await expect(recorder).toHaveText('Ctrl+M');
  await page.screenshot({ path: test.info().outputPath('shortcut-settings.png') });
  await page.getByRole('button', { name: '清除麦克风静音／恢复快捷键', exact: true }).click();
  await expect(recorder).toHaveText('未设置');
  const beforeMode = await recorder.boundingBox();
  await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ }).click();
  await expect(page.locator('.shortcut-settings [role="alert"]')).toHaveText('请先为按键发言设置快捷键');
  await expect(page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: '自由发言', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect((await recorder.boundingBox())!.y).toBe(beforeMode!.y);
  await expect(page.locator('.shortcut-settings')).not.toContainText('等待按住快捷键');
  const talk = page.getByRole('button', { name: '设置按键说话快捷键', exact: true });
  await expect(page.getByText('建议搭配 Ctrl、Alt 或 Shift，减少与打字、游戏按键冲突。')).toBeVisible();
  await talk.click();
  await page.keyboard.down(';');
  await expect(talk).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(id => JSON.parse(localStorage.getItem(`lycansync.audio-shortcuts.v1.${id}`)!).pushToTalk, user.id)).toBe('');
  await page.keyboard.up(';');
  await expect(talk).toHaveText(';');
  await expect(talk).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.shortcut-settings [role="alert"]')).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem('reject-voice-mode', 'yes'));
  await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ }).click();
  await expect(page.locator('.shortcut-settings [role="alert"]')).toContainText('麦克风已暂停发声');
  await expect(page.getByRole('button', { name: '自由发言', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(id => JSON.parse(localStorage.getItem(`lycansync.audio-shortcuts.v1.${id}`)!).voiceMode, user.id)).toBe('voice');
  await page.locator('.shortcut-settings').screenshot({ path: test.info().outputPath('voice-mode-rejected.png') });
  await page.evaluate(() => {
    sessionStorage.removeItem('reject-voice-mode');
    sessionStorage.setItem('hold-voice-mode', 'yes');
  });
  const brightness = () => page.locator('.shortcut-settings button').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity));
  const beforeSave = await brightness();
  await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ }).click();
  await expect(recorder).toBeDisabled();
  await page.locator('.shortcut-settings').screenshot({ path: testInfo.outputPath('shortcuts-saving.png'), animations: 'disabled' });
  expect(await brightness()).toEqual(beforeSave);
  await page.evaluate(() => {
    sessionStorage.removeItem('hold-voice-mode');
    window.dispatchEvent(new Event('finish-voice-mode'));
  });
  await expect(page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '快捷键', exact: true }).click();
  await expect(page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: /^按键说话/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '设置按键说话快捷键', exact: true })).toHaveText(';');
  await page.screenshot({ path: test.info().outputPath('push-to-talk-settings.png') });
  await page.getByRole('group', { name: '发言模式', exact: true }).getByRole('button', { name: '自由发言', exact: true }).click();
});

async function installRecordingDesktop(page: Page, active = false) {
  await page.addInitScript(recording => {
    Object.defineProperty(window, 'lycanDesktop', { value: {
      getAutoLogin: async () => ({ enabled: true, manualEntryRequired: false }),
      getServerSettings: async () => ({ apiUrl: window.location.origin, editable: true }),
      getAccessLink: async () => null, onAccessLink: () => () => {},
      getUpdateState: async () => ({ phase: 'ready', supported: false, version: 'test', message: '' }),
      runStartupUpdate: async () => ({ phase: 'ready', supported: false, version: 'test', message: '' }),
      onUpdateState: () => () => {}, getWindowVisibility: async () => true, onWindowVisibility: () => () => {},
      isMaximized: async () => false, onMaximizedChange: () => () => {}, onViewerClosed: () => () => {}, onClose: () => () => {},
      showChatNotice: () => {}, dismissChatNotice: () => {}, onOpenChatNotice: () => () => {},
      getSystemIdleState: async () => ({ state: 'active', idleSeconds: 0 }),
      prepareCapture: async () => {}, getProcessMetrics: async () => ({ cpuPercent: 0, memoryMb: 0 }),
      getCaptureAccess: async () => ({ enabled: false, available: true }),
      getCurrentActivity: async () => null, onActivityChange: () => () => {},
      getNativeMediaCapabilities: async () => ({ screenShareAudioCapture: { available: true, reason: 'windowsApplicationLoopbackProcessTree' } }),
      setMicrophoneEchoOutput: async () => ({ changed: false }),
      saveDirectory: async () => ({ path: 'D:/LycanSync/data/recordings'.replaceAll('/', String.fromCharCode(92)),
        defaultPath: 'D:/LycanSync/data/recordings'.replaceAll('/', String.fromCharCode(92)), isDefault: true }),
      getRecordingSettings: async () => ({ directory: 'test-recordings', autoRecord: false, applicationAudio: true, microphone: false, friends: false,
        videoHeight: 1080, videoFps: 60 }),
      configureRecording: async (settings: Omit<RecordingSettings, 'directory'>) => ({ directory: 'test-recordings', ...settings }),
      getRecordingStatus: async () => ({ holdingResources: recording, phase: recording ? 'recording' : 'idle', recordingId: null, startedAt: null,
        bytes: 0, error: null, saved: false, continuing: false, applicationAudio: true }),
      getRecordingLibrary: async () => {
        const reads = Number(localStorage.getItem('test.libraryReads') ?? 0) + 1;
        localStorage.setItem('test.libraryReads', String(reads));
        if (reads === 1) throw new Error('recordingLibraryUnavailable');
        return { items: [], hasMore: false };
      },
      onRecordingClipProgress: (listener: (event: { requestId: string; percent: number }) => void) => {
        const forward = (event: Event) => listener((event as CustomEvent).detail);
        window.addEventListener('test-clip-progress', forward);
        return () => window.removeEventListener('test-clip-progress', forward);
      },
      onRecordingState: () => () => {},
    } });
  }, active);
}

test('桌面设置的各栏目显示图标，窄栏保持图文对齐', async ({ page }, testInfo) => {
  await installRecordingDesktop(page);
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const sidebar = page.getByRole('navigation', { name: '设置栏目' });
  const sections = ['账号设置', '语音与音频', '音效', '快捷键', '共享与录制', '屏幕覆盖', '客户端', '服主管理'];
  await expect(sidebar.getByRole('button')).toHaveText(sections);
  await expect(sidebar.locator('button > svg[aria-hidden="true"][width="16"][height="16"]')).toHaveCount(sections.length);
  await expect(sidebar.getByRole('button', { name: '服主管理', exact: true }).locator('svg.lucide-server')).toHaveCount(1);
  await sidebar.screenshot({ path: testInfo.outputPath('settings-icons.png'), animations: 'disabled' });

  await page.setViewportSize({ width: 520, height: 820 });
  await sidebar.getByRole('button', { name: '屏幕覆盖', exact: true }).press('Enter');
  await expect(sidebar.getByRole('button', { name: '屏幕覆盖', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(sidebar.locator('.settings-navigation')).toHaveCSS('flex-direction', 'row');
  await expect(sidebar.getByRole('button', { name: '屏幕覆盖', exact: true })).toBeInViewport();
  expect(await sidebar.getByRole('button').evaluateAll(buttons => buttons.every(button => button.scrollWidth <= button.clientWidth))).toBe(true);
  await sidebar.screenshot({ path: testInfo.outputPath('settings-icons-narrow.png'), animations: 'disabled' });
});

test('从原录像封面跟踪、取消和完成剪辑，关闭列表或浏览其他录像时导出继续', async ({ page }) => {
  await installRecordingDesktop(page);
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '共享与录制', exact: true }).click();
  await page.evaluate(() => {
    const desktop = window.lycanDesktop!;
    const entries: RecordingLibraryEntry[] = Array.from({ length: 57 }, (_, i) => ({
      id: String(i), sessionId: 'test', kind: 'recording', applicationName: '录像 ' + i, createdAt: Date.now() - i,
      durationMs: 1666, width: 320, height: 180, bytes: 9000, state: 'saved', availability: 'available',
    }));
    desktop.getRecordingLibrary = async (offset = 0, kind = 'all') => {
      const matches = entries.filter(entry => kind === 'all' || entry.kind === kind);
      return { items: matches.slice(offset, offset + 50), hasMore: matches.length > offset + 50 };
    };
    desktop.getRecordingFrameRate = async () => 12;
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { ...src, set(value: string) {
      src.set!.call(this, value.startsWith('lycan://app/recordings/') ? '/tests/fixtures/chat-clip.webm' : value);
    } });
    desktop.exportRecordingClip = (requestId, sourceId, startMs, endMs) => new Promise((resolve, reject) => {
      sessionStorage.setItem('exports', String(1 + Number(sessionStorage.getItem('exports'))));
      sessionStorage.setItem('requestId', requestId);
      window.addEventListener('test-clip-result', event => {
        const error = (event as CustomEvent<string>).detail;
        if (error) { reject(new Error(error)); return; }
        const clip = { ...entries.find(entry => entry.id === sourceId)!, id: 'saved-clip', kind: 'clip' as const, durationMs: endMs - startMs };
        entries.unshift(clip);
        resolve(clip);
      }, { once: true });
    });
    desktop.cancelRecordingClip = async () => { window.dispatchEvent(new CustomEvent('test-clip-result', { detail: '已取消保存片段。' })); };
  });
  const open = page.getByRole('button', { name: '打开本地录像管理器' });
  await open.click();
  const manager = page.getByRole('dialog', { name: '本地录像管理器' });
  const filter = manager.getByRole('button', { name: '录制', exact: true });
  await filter.click();
  await expect(manager.locator('[data-recording-id]')).toHaveCount(50);
  await manager.locator('.recording-library-content').evaluate(el => el.scrollTop = el.scrollHeight);
  await expect(manager.locator('[data-recording-id]')).toHaveCount(57);
  const row = manager.locator('[data-recording-id="53"]');
  const preview = page.getByRole('dialog', { name: '录像预览' });
  const confirm = page.getByRole('dialog', { name: '放弃未保存的选区？' });
  async function edit() {
    await row.getByRole('button', { name: /^播放/ }).click();
    await preview.getByRole('button', { name: '剪辑', exact: true }).click();
  }
  const save = preview.getByRole('button', { name: '导出片段' });
  const progress = (percent: number) => page.evaluate(percent => {
    window.dispatchEvent(new CustomEvent('test-clip-progress', { detail: { requestId: sessionStorage.getItem('requestId'), percent } }));
  }, percent);
  const finish = (error: string) => page.evaluate(detail => { window.dispatchEvent(new CustomEvent('test-clip-result', { detail })); }, error);
  await row.scrollIntoViewIfNeeded();
  const scrollTop = () => manager.locator('.recording-library-content').evaluate(element => element.scrollTop);
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);
  await edit();
  await preview.locator('[data-marker="end"]').press('ArrowLeft');
  const selection = await preview.locator('.selection').innerText();
  await preview.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '放弃并退出剪辑' })).toBeVisible();
  await expect(confirm.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await confirm.screenshot({ path: test.info().outputPath('discard-selection.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await preview.getByRole('button', { name: '返回录像列表' }).click();
  await expect(confirm.getByRole('button', { name: '放弃并返回' })).toBeVisible();
  await confirm.getByRole('button', { name: '继续编辑' }).click();
  expect(await preview.locator('.selection').innerText()).toBe(selection);
  await expect(preview).toContainText('另存为新文件，原片不变');
  await save.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(preview).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('exports'))).toBe('1');
  expect(await scrollTop()).toBe(before);
  await progress(42);
  await expect(row.getByText('导出中 42%')).toBeInViewport();
  await expect(row.locator('.recording-thumbnail > svg')).toHaveCount(0);
  await expect(row.getByRole('button', { name: '删除录像' })).toBeDisabled();
  await manager.getByRole('button', { name: '关闭', exact: true }).click();
  await progress(75);
  await open.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByText('导出中 75%')).toBeInViewport();
  await row.getByRole('button', { name: '取消导出' }).click();
  await expect(row.getByRole('button', { name: '删除录像' })).toBeEnabled();
  await expect(page.locator('.app-notice')).toHaveCount(0);

  await edit(); await save.click();
  await progress(100);
  await expect(row.getByText('导出中 100%')).toBeVisible();
  await expect(page.getByText('剪辑片段已保存')).toHaveCount(0);
  await finish('录像列表未能保存，请检查录像目录后重试。');
  await expect(page.getByRole('alert')).toHaveText('录像列表未能保存，请检查录像目录后重试。');
  await page.getByRole('button', { name: '关闭提示' }).click();
  await expect(manager.locator('[data-recording-id="saved-clip"]')).toHaveCount(0);
  await edit(); await save.click();
  await manager.locator('[data-recording-id="54"] .library-preview').click();
  await preview.getByRole('button', { name: '剪辑', exact: true }).click();
  await expect(save).toBeDisabled();
  await finish('');
  await expect(page.getByRole('status').filter({ hasText: '剪辑片段已保存' })).toHaveCount(1);
  await expect(preview.locator('.info strong')).toHaveText('录像 54 · 录制');
  await expect(save).toBeEnabled();
  await expect(page.getByText('剪辑片段已保存')).toHaveCount(0, { timeout: 6000 });
  await preview.getByRole('button', { name: '取消', exact: true }).click();
  await preview.getByRole('button', { name: '返回录像列表' }).click();
  await manager.getByRole('button', { name: '剪辑', exact: true }).click();
  await manager.locator('[data-recording-id="saved-clip"] .library-preview').click();
  await expect.poll(() => preview.locator('video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
});

test('共享与录制入口合并设置，默认画质与共享偏好重开后保持', async ({ page }, testInfo) => {
  const cacheErrors: string[] = [];
  page.on('console', message => {
    if (['local content cache unavailable', 'previous account content cache cleanup failed'].includes(message.text())) cacheErrors.push(message.text());
  });
  await installRecordingDesktop(page);
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '共享与录制', exact: true }).click();
  await expect(page.getByRole('heading', { name: '共享与录制', exact: true })).toBeVisible();
  const presets = page.getByRole('group', { name: '共享画质' });
  await expect(presets.getByRole('button', { name: '标准', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await presets.getByRole('button', { name: '省流', exact: true }).click();
  await expect(page.locator('.share-quality-description')).toContainText('720p · 30 FPS · 上限 2.5 Mbps');
  await presets.getByRole('button', { name: '高码率', exact: true }).click();
  await expect(page.locator('.share-quality-description')).toContainText('1080p · 60 FPS · 上限 12 Mbps');
  await expect(page.getByRole('checkbox', { name: '共享声音', exact: true })).toHaveCount(0);
  await page.getByRole('checkbox', { name: /隐藏共享画面中的光标/ }).check();
  await page.getByRole('button', { name: '返回应用', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '共享与录制', exact: true }).click();
  await expect(presets.getByRole('button', { name: '高码率', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('checkbox', { name: '共享声音', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /隐藏共享画面中的光标/ })).toBeChecked();
  await expect(page.getByRole('heading', { name: '录制内容', exact: true })).toBeVisible();
  await expect(page.locator('.settings-recording-page h2')).toHaveText(['共享画面', '文件与画质', '录像管理', '共享录制']);
  await expect(page.getByRole('heading', { name: '当前录像', exact: true })).toHaveCount(0);
  await expect(page.locator('.settings-recording-page').getByRole('button', { name: '开始录制', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lycansync.screen-share-quality')!).quality)).toBe('highFrameRate');
  await page.setViewportSize({ width: 1280, height: 820 });
  const shareToggles = page.locator('.settings-recording-page .settings-toggle input[type="checkbox"]:visible');
  await expect(shareToggles).toHaveCount(8);
  const shareTogglePositions = await shareToggles.evaluateAll(inputs => inputs.map(input => input.getBoundingClientRect().right));
  expect(Math.max(...shareTogglePositions) - Math.min(...shareTogglePositions)).toBeLessThan(1);
  await page.screenshot({ path: testInfo.outputPath('sharing-and-recording.png') });
  const autoRecord = page.getByRole('checkbox', { name: '自动录制', exact: true });
  await expect(autoRecord).not.toBeChecked();
  await expectPassiveToggleRow(page.getByRole('checkbox', { name: '允许观看者绘制', exact: true }));
  await expectPassiveToggleRow(page.getByRole('checkbox', { name: '在本机桌面显示笔迹', exact: true }));
  await expectPassiveToggleRow(autoRecord);
  await page.locator('.settings-block').filter({ has: page.getByRole('heading', { name: '共享录制', exact: true }) })
    .screenshot({ path: testInfo.outputPath('automatic-recording.png') });
  await autoRecord.check();
  await expect(autoRecord).toBeChecked();
  await autoRecord.press('Space');
  await expect(autoRecord).not.toBeChecked();
  await page.locator('.recording-file-settings').screenshot({ path: testInfo.outputPath('recording-file-settings.png') });
  expect(await page.evaluate(() => localStorage.getItem('test.libraryReads'))).toBeNull();
  const managerButton = page.getByRole('button', { name: '打开本地录像管理器', exact: true });
  await managerButton.click();
  const manager = page.getByRole('dialog', { name: '本地录像管理器', exact: true });
  await expect(manager).toBeVisible();
  await expect(manager.getByRole('button', { name: '重新读取' })).toHaveCount(0);
  await expect(manager.getByText('暂无录像', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('recording-library.png') });
  await page.keyboard.press('Escape');
  await expect(manager).toHaveCount(0);
  await expect(managerButton).toBeFocused();
  await managerButton.click();
  await expect(manager.getByText('暂无录像', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('test.libraryReads'))).toBe('3');
  await manager.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(manager).toHaveCount(0);
  await expect(managerButton).toBeFocused();
  await page.evaluate(() => {
    window.lycanDesktop!.hasAvailableRecording = async () => true;
    window.lycanDesktop!.getRecordingLibrary = async () => ({ items: [{ id: 'settings-clip', sessionId: 'session',
      createdAt: 1, durationMs: 1000, width: 640, height: 360, bytes: 100, state: 'saved', availability: 'available' },
      { id: 'offline', sessionId: 'session', createdAt: 2, durationMs: 1000, width: 640, height: 360,
        bytes: null, state: 'saved', availability: 'missing' }], hasMore: false });
    // 浏览器没有桌面录像协议，用同一段合成媒体验证实际播放。
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { ...src, set(value: string) {
      src.set!.call(this, value === 'lycan://app/recordings/settings-clip' ? '/tests/fixtures/chat-clip.webm' : value);
    } });
  });
  await page.getByLabel('个人状态与返回应用', { exact: true }).getByRole('button', { name: '个人菜单' }).click();
  await page.getByRole('dialog', { name: '个人菜单' }).getByRole('button', { name: '录像管理' }).click();
  const recording = manager.getByRole('button', { name: '播放 未命名 · 录制' });
  await expect(recording).toBeVisible();
  await expect(manager.getByRole('button', { name: /无法读取的记录/ })).toHaveCount(0);
  await recording.click();
  const preview = page.getByRole('dialog', { name: '录像预览' });
  await expect.poll(() => preview.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  await preview.getByRole('button', { name: '返回录像列表' }).click();
  await expect(recording).toBeFocused();
  await manager.getByRole('button', { name: '分享', exact: true }).click();
  const destinations = page.getByRole('dialog', { name: '分享到群聊' });
  await expect(destinations.getByRole('button', { name: group.name })).toBeVisible();
  await destinations.getByRole('button', { name: '取消' }).click();
  await expect(manager).toBeVisible();
  await expect(page.locator('.composer-attachment')).toHaveCount(0);
  await page.evaluate(() => {
    const desktop = window.lycanDesktop!;
    desktop.recordingFile = async (_id, action) => {
      if (action !== 'delete') throw new Error('unexpected action');
      localStorage.setItem('test.deletes', String(Number(localStorage.getItem('test.deletes')) + 1));
      desktop.getRecordingLibrary = async () => ({ items: [], hasMore: false });
      throw new Error('recordingDeletedIndexUnavailable');
    };
  });
  await manager.getByRole('button', { name: '删除录像' }).click();
  await page.getByRole('dialog', { name: '删除这段录像？' }).getByRole('button', { name: '删除录像' }).click();
  await expect(manager.getByText('原片已删除，但录像列表未能保存。请检查安装目录的写入权限。')).toBeVisible();
  await expect(recording).toHaveCount(0);
  await expect(manager.getByRole('button', { name: '删除录像' })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('test.deletes'))).toBe('1');
  await manager.screenshot({ path: testInfo.outputPath('recording-deleted.png'), animations: 'disabled' });
  expect(cacheErrors).toEqual([]);
});

test('本机提示音保留统一音量、逐项开关和入场音效操作，重开后恢复', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '音效', exact: true }).click();
  await expect(page.getByRole('heading', { name: '本机提示音', exact: true })).toBeVisible();
  const muted = page.getByRole('checkbox', { name: '麦克风静音', exact: true });
  const messageSound = page.getByRole('checkbox', { name: '收到新消息', exact: true });
  await expect(messageSound).toBeChecked();
  await messageSound.uncheck();
  await muted.uncheck();
  await page.getByRole('slider', { name: '提示音音量', exact: true }).fill('40');
  await expect(page.getByRole('button', { name: '重置提示音音量', exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: '成员加入语音', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '选择音效', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '自定义音效', exact: true })).toBeVisible();
  const moreSounds = page.getByRole('button', { name: '展开其他 4 项提示音', exact: true });
  await expect(page.getByRole('checkbox', { name: '开始共享', exact: true })).toBeHidden();
  await moreSounds.click();
  const sharingSound = page.getByRole('checkbox', { name: '开始共享', exact: true });
  await expect(sharingSound).toBeVisible();
  await expect(page.getByRole('checkbox', { name: '开始录制', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: '结束录制', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: '恢复收听', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '停止收听', exact: true })).toBeChecked();
  await expect(page.getByRole('link', { name: 'Google Material Design', exact: true })).toBeVisible();
  await expect(page.locator('.sound-settings').getByRole('link', { name: 'CC BY 4.0', exact: true })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
  await sharingSound.uncheck();
  await expect.poll(() => page.locator('.sound-settings').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  const soundTogglePositions = await page.locator('.sound-settings input[type="checkbox"]').evaluateAll(inputs => inputs.map(input => input.getBoundingClientRect().right));
  expect(soundTogglePositions).toHaveLength(12);
  expect(Math.max(...soundTogglePositions) - Math.min(...soundTogglePositions)).toBeLessThan(1);
  await page.screenshot({ path: test.info().outputPath('call-sound-settings.png') });
  await page.getByRole('button', { name: '收起其他提示音', exact: true }).click();
  await expect(sharingSound).toBeHidden();
  await expect.poll(() => page.locator('.sound-settings').evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  await page.screenshot({ path: test.info().outputPath('call-sound-settings-collapsed.png') });
  await moreSounds.click();
  await expect(sharingSound).not.toBeChecked();
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '音效', exact: true }).click();
  await expect(muted).not.toBeChecked();
  await expect(messageSound).not.toBeChecked();
  await expect(page.getByRole('slider', { name: '提示音音量', exact: true })).toHaveValue('40');
  await expect(page.getByRole('button', { name: '重置提示音音量', exact: true })).toHaveCount(0);
  await page.getByRole('slider', { name: '提示音音量', exact: true }).fill('60');
  await page.getByRole('button', { name: '重置提示音音量', exact: true }).click();
  await expect(page.getByRole('slider', { name: '提示音音量', exact: true })).toHaveValue('40');
  await expect(sharingSound).toBeHidden();
  await moreSounds.click();
  await expect(sharingSound).not.toBeChecked();
});

test('Material 提示音从本地资源解码，设置试听采用对应事件的素材', async ({ page }) => {
  // 真正解码资源和运行播放节点，但将输出定向到无声设备，不采集任何声音。
  await page.addInitScript(() => {
    const prototype = AudioContext.prototype as AudioContext & { setSinkId: (id: { type: string }) => Promise<void> };
    const setSinkId = prototype.setSinkId;
    prototype.setSinkId = function () { return setSinkId.call(this, { type: 'none' }); };
    const probe = window as unknown as { materialSoundStarts: number };
    probe.materialSoundStarts = 0;
    const createBufferSource = prototype.createBufferSource;
    prototype.createBufferSource = function () {
      const source = createBufferSource.call(this);
      const start = source.start.bind(source);
      source.start = (...args) => { start(...args); probe.materialSoundStarts++; };
      return source;
    };
  });
  const resources: string[] = [];
  page.on('response', response => {
    if (response.url().includes('/sounds/material/') && response.status() === 200) resources.push(response.url().split('/').pop()!);
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '音效', exact: true }).click();
  await page.getByRole('button', { name: '展开其他 4 项提示音', exact: true }).click();
  const events = [
    ['成员加入语音', 'navigation_forward-selection.ogg'], ['成员离开语音', 'navigation_backward-selection.ogg'],
    ['麦克风恢复', 'navigation_forward-selection-minimal.ogg'], ['麦克风静音', 'navigation_backward-selection-minimal.ogg'],
    ['开始共享', 'navigation_selection-complete-celebration.ogg'], ['停止共享', 'navigation-cancel.ogg'],
    ['恢复收听', 'navigation_forward-selection-minimal-short.wav'], ['停止收听', 'navigation_hover-tap.ogg'],
    ['收到新消息', 'notification_simple-01.ogg'],
  ];
  for (const [label, file] of events) {
    const before = await page.evaluate(() => (window as unknown as { materialSoundStarts: number }).materialSoundStarts);
    await page.getByRole('button', { name: `试听${label}`, exact: true }).click();
    await expect.poll(() => resources.includes(file)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as unknown as { materialSoundStarts: number }).materialSoundStarts)).toBe(before + 1);
    await expect(page.locator('.call-sound-settings [role="alert"]')).toHaveCount(0);
  }
  await page.getByRole('button', { name: '返回应用' }).click();
});

test('设备选择保存在本机，设备丢失明确提示且不换默认，不触发采集', async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as unknown as { testAudioDevices: { deviceId: string; kind: string; label: string }[] };
    state.testAudioDevices = [{ deviceId: 'mic-test', kind: 'audioinput', label: '模拟麦克风' },
      { deviceId: 'speaker-test', kind: 'audiooutput', label: '模拟扬声器' }];
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', { value: async () => state.testAudioDevices });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: () => { throw new Error('本场景不应采集设备'); } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '语音与音频', exact: true }).click();
  const microphone = page.getByRole('combobox', { name: '麦克风设备', exact: true });
  const speaker = page.getByRole('combobox', { name: '声音输出设备', exact: true });
  await microphone.selectOption('mic-test');
  await speaker.selectOption('speaker-test');
  await expect(microphone).toHaveValue('mic-test');
  await expect(speaker).toHaveValue('speaker-test');
  await page.evaluate(() => {
    (window as unknown as { testAudioDevices: unknown[] }).testAudioDevices = [];
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  await expect(page.locator('.audio-settings')).toContainText('所选麦克风不可用');
  await expect(page.locator('.audio-settings')).toContainText('所选扬声器不可用');
  await expect(microphone).toHaveValue('mic-test');
  await expect(speaker).toHaveValue('speaker-test');
  await speaker.selectOption('default');
  await microphone.selectOption('default');
  await expect(speaker).toHaveValue('default');
  await expect(microphone).toHaveValue('default');
  await page.screenshot({ path: test.info().outputPath('audio-device-settings.png') });
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(microphone).toBeVisible();
  const bounds = await microphone.boundingBox();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1000);
  await page.screenshot({ path: test.info().outputPath('audio-device-settings-narrow.png') });
});

test('上传入场音效保存规范 WAV，服务端失败保留旧音效，切栏取消未完成上传', async ({ page }) => {
  const wave = Buffer.alloc(46);
  wave.write('RIFF', 0); wave.write('WAVEfmt ', 8); wave.write('data', 36);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(48000, 24); wave.writeUInt16LE(16, 34); wave.writeUInt32LE(2, 40);
  let mode: 'success' | 'fail' | 'slow' = 'success';
  let complete: (() => void) | undefined;
  await page.route('**/api/audio/entrance-sound/normalize', async route => {
    expect(route.request().headers()['content-type']).toBe('application/octet-stream');
    if (mode === 'slow') await new Promise<void>(resolve => { complete = resolve; });
    if (mode === 'fail') return route.fulfill({ status: 503, json: { detail: '服务器音效处理暂不可用' } });
    await route.fulfill({ contentType: 'audio/wav', body: wave }).catch(() => {});
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '音效', exact: true }).click();
  const input = page.getByLabel('选择入场音效', { exact: true });
  await input.setInputFiles({ name: '打招呼.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('source') });
  await expect(page.locator('.sound-settings')).toContainText('打招呼.wav');
  const saved = await page.evaluate(() => localStorage.getItem('lycansync.entrance-sound.v1.2d983469-4442-44f5-b5a8-f3819f16a611'));
  expect(JSON.parse(saved!).normalization).toBe('rms-v1');
  mode = 'fail';
  await input.setInputFiles({ name: '失败.wav', mimeType: 'audio/wav', buffer: Buffer.from('source') });
  await expect(page.getByRole('alert')).toContainText('暂不可用');
  await expect(page.locator('.sound-settings')).toContainText('打招呼.wav');
  mode = 'slow';
  await input.setInputFiles({ name: '迟到.wav', mimeType: 'audio/wav', buffer: Buffer.from('source') });
  await expect.poll(() => Boolean(complete)).toBe(true);
  await page.getByRole('button', { name: '账号设置', exact: true }).click();
  complete!();
  await page.getByRole('button', { name: '音效', exact: true }).click();
  await expect(page.locator('.sound-settings')).toContainText('打招呼.wav');
  expect(await page.evaluate(() => localStorage.getItem('lycansync.entrance-sound.v1.2d983469-4442-44f5-b5a8-f3819f16a611'))).toBe(saved);
});


test('最近游戏在离线或没有玩游戏时展示，正在玩游戏时隐藏', async ({ page }) => {
  let status: 'ONLINE' | 'OFFLINE' = 'OFFLINE';
  let activity: 'GAME' | 'MUSIC' | null = null;
  let known = true;
  let version = 0;
  let pending: Route | undefined;
  await page.route(`**/api/groups/${groupId}/presence-changes?**`, route => { pending = route; });
  async function notifyChange() {
    await expect.poll(() => Boolean(pending)).toBe(true);
    const request = pending!;
    pending = undefined;
    await request.fulfill({ json: { serverInstanceId: 'test', version: ++version, detailVersion: 1, changed: true } });
  }
  await page.route(`**/api/groups/${groupId}/presences`, route => route.fulfill({ json: members.map(member => ({
    userId: member.userId, status: member.userId === friendId ? status : 'ONLINE',
    lastSeenAt: null, activityType: activity, activityName: activity ? '星露谷' : null,
    activityStartedAt: activity ? new Date(Date.now() - 60_000).toISOString() : null,
    lastOnlineAt: known ? new Date(Date.now() - 1800_000).toISOString() : null,
    recentGame: known ? { name: '最终幻想14', endedAt: new Date(Date.now() - 1200_000).toISOString(), playedSeconds: 3600 } : null,
  })) }));
  await page.goto('/');
  const friend = page.getByRole('button', { name: '查看 阿岚 的资料', exact: true });
  const card = page.getByRole('dialog', { name: '成员资料', exact: true });
  await friend.hover();
  await expect(card).toContainText('上次在线：半小时前');
  await expect(card).toContainText('不久前玩了一个多小时的 最终幻想14');
  await expect(card).toHaveCSS('opacity', '1');
  await page.screenshot({ path: test.info().outputPath('offline-history.png') });
  status = 'ONLINE';
  await notifyChange();
  await expect(card).toContainText('不久前玩了一个多小时的 最终幻想14');
  await expect(card).not.toContainText('上次在线');
  activity = 'GAME';
  await notifyChange();
  await expect(card).toContainText('正在玩 星露谷');
  await expect(card.locator('.profile-popover-history')).toHaveCount(0);
  activity = 'MUSIC';
  await notifyChange();
  await expect(card).toContainText('正在听 星露谷');
  await expect(card).toContainText('不久前玩了一个多小时的 最终幻想14');
  known = false;
  status = 'OFFLINE';
  await notifyChange();
  await expect(card).toBeVisible();
  await expect(card.locator('.profile-popover-history')).toHaveCount(0);
});

test('动态和上次在线两个开关独立上报，重新打开恢复选择', async ({ page }) => {
  const heartbeats: Array<{ showActivity: boolean; showLastOnline: boolean }> = [];
  await page.route('**/api/presence/heartbeat', route => {
    heartbeats.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const game = page.getByRole('checkbox', { name: '显示动态', exact: true });
  const lastOnline = page.getByRole('checkbox', { name: '显示上次在线时间', exact: true });
  await game.uncheck();
  await expect(lastOnline).toBeChecked();
  await expect.poll(() => heartbeats.at(-1)).toMatchObject({ showActivity: false, showLastOnline: true });
  await lastOnline.uncheck();
  await game.check();
  await expect.poll(() => heartbeats.at(-1)).toMatchObject({ showActivity: true, showLastOnline: false });
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(game).toBeChecked();
  await expect(lastOnline).not.toBeChecked();
  await expect(page.locator('.settings-view')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: test.info().outputPath('presence-visibility-settings.png') });
});

test('关闭动态的心跳尚未返回就退出时，离线请求仍带上最新隐私选择', async ({ page }) => {
  let release: (() => void) | undefined;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const heartbeats: Array<{ status: string; showActivity: boolean; showLastOnline: boolean }> = [];
  await page.route('**/api/presence/heartbeat', async route => {
    const heartbeat = route.request().postDataJSON();
    heartbeats.push(heartbeat);
    if (heartbeat.status !== 'OFFLINE' && heartbeat.showActivity === false) await pending;
    await route.fulfill({ status: 204 }).catch(() => {});
  });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('checkbox', { name: '显示动态', exact: true }).uncheck();
    await expect.poll(() => heartbeats.at(-1)).toMatchObject({ status: 'ONLINE', showActivity: false });
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect.poll(() => heartbeats.at(-1)).toMatchObject({ status: 'OFFLINE', showActivity: false, showLastOnline: true });
  } finally { release!(); }
});

test('自己语音记录在卡片底部，资料预览仅在保存成功后更新，清空成功才显示默认签名', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let voiceRequests = 0;
  await page.route('**/api/rtc/voice-time', route => {
    voiceRequests++;
    return route.fulfill({ json: { seconds: 460800 } });
  });
  let savedSignature = '';
  let failSave = false;
  let releaseSave: (() => void) | undefined;
  await page.route('**/api/auth/me', async route => {
    if (route.request().method() === 'PUT') {
      await new Promise<void>(resolve => { releaseSave = resolve; });
      if (failSave) return route.fulfill({ status: 503, json: { detail: '签名保存失败' } });
      savedSignature = route.request().postDataJSON().signature;
    }
    await route.fulfill({ json: { ...user, signature: savedSignature } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '个人菜单', exact: true }).click();
  const menu = page.getByRole('dialog', { name: '个人菜单', exact: true });
  await expect(menu.locator('.profile-voice-time')).toHaveText('累计已与朋友开黑了 128 小时');
  await expect(menu).toContainText('这只狼暂时没留下什么话。');
  await menu.getByRole('button', { name: '编辑个人资料', exact: true }).click();
  const preview = page.getByRole('region', { name: '资料卡预览', exact: true });
  await expect(preview).toBeVisible();
  await expect(preview.locator('.profile-voice-time')).toHaveText('累计已与朋友开黑了 128 小时');
  expect(voiceRequests).toBe(1);
  const statusSelect = page.getByRole('group', { name: '在线状态', exact: true });
  await expect(statusSelect.getByRole('button', { name: '在线', exact: true })).toHaveAttribute('aria-pressed', 'true');
  for (const mode of ['invisible', 'online']) {
    const heartbeat = page.waitForRequest(request => request.url().endsWith('/api/presence/heartbeat')
      && request.postDataJSON().status === (mode === 'invisible' ? 'OFFLINE' : 'ONLINE'));
    await statusSelect.getByRole('button', { name: mode === 'invisible' ? '隐身' : '在线', exact: true }).click();
    await heartbeat;
    await expect(statusSelect.getByRole('button', { name: mode === 'invisible' ? '隐身' : '在线', exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  const card = await preview.boundingBox();
  const controls = await page.locator('.activity-settings-controls').boundingBox();
  expect(card!.x + card!.width).toBeLessThan(controls!.x);
  const signature = page.getByRole('textbox', { name: '个性签名', exact: true });
  await signature.fill('新的签名预览');
  await expect(preview).toContainText('这只狼暂时没留下什么话。');
  await signature.blur();
  await expect.poll(() => !!releaseSave).toBe(true);
  await expect(preview).not.toContainText('新的签名预览');
  releaseSave!(); releaseSave = undefined;
  await expect(preview).toContainText('新的签名预览');
  for (const failed of [true, false]) {
    failSave = failed;
    await signature.fill('');
    await expect(preview).toContainText('新的签名预览');
    await signature.blur();
    await expect.poll(() => !!releaseSave).toBe(true);
    await expect(preview).toContainText('新的签名预览');
    releaseSave!(); releaseSave = undefined;
    if (failed) {
      await expect(signature).toHaveValue('新的签名预览');
      await expect(preview).toContainText('新的签名预览');
      await expect(page.locator('#profile-signature-feedback')).toContainText('签名保存失败');
    } else {
      await expect(preview).toContainText('这只狼暂时没留下什么话。');
      expect(savedSignature).toBe('');
      await expect(signature).toHaveValue('');
    }
  }
  await page.screenshot({ path: test.info().outputPath('activity-profile-preview.png') });
  await page.setViewportSize({ width: 800, height: 760 });
  const narrowCard = await preview.boundingBox();
  const narrowControls = await page.locator('.activity-settings-controls').boundingBox();
  expect(narrowCard!.y + narrowCard!.height).toBeLessThan(narrowControls!.y);
});
