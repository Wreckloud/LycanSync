import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import UpdateRestartDialog from './UpdateRestartDialog.vue';

async function renderDialog(busy = false, error = '') {
  vi.stubGlobal('document', { activeElement: null });
  vi.stubGlobal('HTMLElement', class {});
  return renderToString(createSSRApp(UpdateRestartDialog, { version: '0.0.10', busy, error }));
}
afterEach(() => vi.unstubAllGlobals());

describe('更新确认卡片', () => {
  it('展示版本和中断影响，取消在左、立即更新在右，无反馈时不占空白', async () => {
    const html = await renderDialog();
    expect(html).toContain('更新 LycanSync 到 0.0.10？');
    expect(html).toContain('LycanSync 将保存录制，结束通话、共享和远控，安装完成后自动重新打开。');
    expect(html).toContain('下载失败仍可继续使用当前版本。');
    expect(html).not.toContain('重启');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('class="card-actions"');
    expect(html).toContain('confirm-button card-actions-end');
    expect(html.indexOf('>取消</button>')).toBeLessThan(html.indexOf('>立即更新</button>'));
    expect(html).not.toContain('inline-feedback');
  });

  it('准备更新期间禁用两个操作，失败只在卡片内显示', async () => {
    const busy = await renderDialog(true);
    expect(busy.match(/<button[^>]*disabled/g)).toHaveLength(2);
    expect(busy).not.toContain('正在重启…');
    const failed = await renderDialog(false, '无法完成更新，请稍后重试。');
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('无法完成更新，请稍后重试。');
  });
});
