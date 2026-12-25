import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { expect, it } from 'vitest';
import StartupUpdate from './StartupUpdate.vue';

function renderDownload(releaseNotes?: string, modal = false, phase: StartupUpdateState['phase'] = 'downloading') {
  const state: StartupUpdateState = { phase, version: '0.0.1', nextVersion: '0.0.2', supported: true,
    autoUpdate: true, percent: 36, message: '正在更新', releaseNotes };
  return renderToString(createSSRApp(StartupUpdate, { state, modal }));
}

it('启动下载在进度条下显示清单中的纯文本，空行不占位', async () => {
  const html = await renderDownload('第一条\r\n  \n<img src=x>');
  expect(html).toContain('本次更新');
  expect(html.indexOf('更新下载进度')).toBeLessThan(html.indexOf('本次更新'));
  expect(html.match(/<li\b/g)).toHaveLength(2);
  expect(html).toContain('&lt;img src=x&gt;');
  expect(html).toContain('暂不更新');
});

it('没有新版日志时保持原有布局，手动安装和其他阶段不重复展示', async () => {
  for (const html of [await renderDownload(), await renderDownload('  \n'), await renderDownload('已有说明', true),
    await renderDownload('已有说明', false, 'checking'), await renderDownload('已有说明', false, 'installing')]) {
    expect(html).not.toMatch(/release-notes|本次更新|已有说明/);
  }
});
