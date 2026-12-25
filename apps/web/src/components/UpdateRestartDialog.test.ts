import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { describe, expect, it } from 'vitest';
import UpdateRestartDialog from './UpdateRestartDialog.vue';
import notes from '../../release-notes.json';

function renderDialog(props: { checking?: boolean; error?: string; nextVersion?: string; releaseNotes?: string } = {}) {
  return renderToString(createSSRApp(UpdateRestartDialog, { version: notes.version, checking: false, error: '', ...props }));
}

describe('检查更新窗口', () => {
  it('检查期间只显示当前版本和关闭入口，不提前显示已有结果', async () => {
    const html = await renderDialog({ checking: true, nextVersion: '9.9.9', releaseNotes: '旧结果' });
    expect(html).toContain('正在检查更新…');
    expect(html).toContain('关闭');
    expect(html).not.toMatch(/立即更新|更新内容|旧结果|9\.9\.9/);
  });

  it('已是最新时展示本机版本的日志', async () => {
    const html = await renderDialog();
    expect(html).toContain('当前已是最新版本');
    expect(html).toContain(notes.changes[0]);
    expect(html).not.toContain('立即更新');
  });

  it('新版只展示目标版本的纯文本日志，保留中断提示和取消入口', async () => {
    const html = await renderDialog({ nextVersion: '9.9.9', releaseNotes: '更新一\n\n<img src=x>' });
    expect(html).toContain('发现新版本 9.9.9');
    expect(html).toContain('9.9.9 更新内容');
    expect(html).toContain('更新一');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain(notes.changes[0]);
    expect(html).toContain('更新将结束当前通话和屏幕共享。更新完成后，LycanSync 会自动重新打开。');
    expect(html).toContain('role="dialog"');
    expect(html.indexOf('>取消</button>')).toBeLessThan(html.indexOf('>立即更新</button>'));
    expect(await renderDialog({ nextVersion: '9.9.9' })).not.toContain('更新内容');
  });

  it('离线可以阅读当前版本说明并重试，不能安装旧结果', async () => {
    const html = await renderDialog({ error: '检查失败', nextVersion: '9.9.9' });
    expect(html).toContain('role="alert"');
    expect(html).toContain(notes.changes[0]);
    expect(html).toContain('重新检查');
    expect(html).not.toMatch(/立即更新|9\.9\.9|已是最新/);
  });
});
