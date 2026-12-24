import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const site = '../../services/api/src/main/resources/qq-site/';
const home = readFileSync(site + 'index.html', 'utf8').replace(/\{\{SITE_\w+\}\}/g, '');
const origin = 'https://lycansync.wreckloud.com';

async function openSite(page: Page, url: string, multiDevice = true, missingApk = false) {
  const requests: string[] = [];
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/' || path === '/account') return route.fulfill({ contentType: 'text/html', body: home });
    if (path === '/site.js' || path === '/site.css') return route.fulfill({ path: site + path.slice(1) });
    if (path === '/api/auth/options') return route.fulfill({ json: { multiDevice, qqAvailable: true } });
    if (path.startsWith('/downloads/')) {
      requests.push(route.request().method() + ' ' + path);
      if (missingApk && path.endsWith('.apk')) return route.fulfill({ status: 404 });
      return route.fulfill({ headers: { 'Content-Length': '100', 'Content-Type': 'application/octet-stream' } });
    }
    return route.abort();
  });
  await page.goto(url);
  await expect(page.getByRole('button', { name: 'QQ 登录' })).toBeEnabled();
  return requests;
}

for (const [userAgent, primary] of [['Android 12', 'Android'], ['Windows NT 10.0', 'Windows'], ['iPhone', '']]) {
  test.describe(userAgent, () => {
    test.use({ userAgent, viewport: { width: 360, height: 780 } });
    test('首页推荐对应系统并保留手选，不自动下载安装包', async ({ page }) => {
      const calls = await openSite(page, origin);
      await expect(page.locator('a[download]')).toHaveCount(2);
      expect(calls).toHaveLength(2);
      expect(calls.every(call => call.startsWith('HEAD '))).toBe(true);
      const android = page.getByRole('link', { name: '下载 Android 原生内测版' });
      await expect(android).toHaveAttribute('href', '/downloads/LycanSync-0.5.1-android-native-trial.apk');
      await expect(page.getByText(/加入语音后观看朋友的共享画面/)).toBeVisible();
      const recommended = page.locator('a.primary[download]');
      if (primary) {
        await expect(recommended).toHaveText(new RegExp(primary));
        await expect(page.locator('a[download]').first()).toHaveText(new RegExp(primary));
      } else {
        await expect(recommended).toHaveCount(0);
        await expect(page.getByText(/没有匹配的安装包/)).toBeVisible();
      }
      await expect(page.getByRole('link', { name: '查看加入步骤' })).toHaveAttribute('href', '#details');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

test('自建服不提供指向正式服的试用包', async ({ page }) => {
  const calls = await openSite(page, 'https://other.invalid');
  await expect(page.locator('a[download]')).toHaveCount(1);
  expect(calls).toEqual(['HEAD /downloads/LycanSync-setup.exe']);
});

test('未开启多设备时不探测安卓包，未上传时不展示', async ({ page }) => {
  const calls = await openSite(page, origin, false);
  await expect(page.locator('a[download]')).toHaveCount(1);
  expect(calls).toEqual(['HEAD /downloads/LycanSync-setup.exe']);
  await page.unrouteAll();
  await openSite(page, origin, true, true);
  await expect(page.locator('a[download]')).toHaveAttribute('href', '/downloads/LycanSync-setup.exe');
});

test('账号页不请求下载入口', async ({ page }) => {
  expect(await openSite(page, origin + '/account')).toEqual([]);
});
