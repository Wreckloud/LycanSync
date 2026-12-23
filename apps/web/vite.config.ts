import vue from '@vitejs/plugin-vue';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';

const webPort = Number(process.env.WEB_PORT ?? 4173);

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

// 历史消息只保存图片，按原文件生成指纹，避免把同尺寸的普通图片当作贴纸。
const stickerDir = new URL('./public/stickers/', import.meta.url);
// 旧版文字贴纸已从菜单替换，保留原图指纹，让历史消息仍按贴纸显示。
const stickerDigests: Record<string, string[]> = {
  '96x96:2515': ['UCOY75G8tcOEK88Lh0QdcA8NghkGHd4f1w5FFqMFL2M='], // 震惊
  '96x96:3233': ['pXjgb1k17xy32yENiaIiqJoDqkHjnENzQ8h2p3JMA1I='], // 疑惑
  '96x96:2574': ['qtthFBeAyOdB5wVrrGqYgcONSRRyBydTJgipZcqH7S8='], // 大笑
  '96x96:2201': ['3JqKSMFhBRGFutrRBwEEREV22mJzBy5j0V8KoBP99iQ='], // 躺平
  '96x96:2164': ['DH9aBeOJdvR4ZHuNoifzELGFve7bPuuTKn7G8wWw2VU='], // 无语
};
for (const file of readdirSync(stickerDir).filter(name => name.endsWith('.png'))) {
  const png = readFileSync(new URL(file, stickerDir));
  // PNG 的 IHDR 保存素材像素尺寸，与聊天中展示的尺寸无关。
  const key = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}:${png.length}`;
  (stickerDigests[key] ??= []).push(createHash('sha256').update(png).digest('base64'));
}

export default defineConfig(({ mode }) => ({
  envDir: projectRoot,
  plugins: [vue()],
  define: { __CHAT_STICKER_DIGESTS__: JSON.stringify(stickerDigests) },
  build: mode === 'android-chat'
    ? { outDir: '../../output/android/web', emptyOutDir: true, target: 'chrome110', cssTarget: 'chrome110' }
    : { rollupOptions: { input: { app: 'index.html', overlay: 'overlay.html', annotations: 'annotation-overlay.html', viewer: 'viewer.html' } } },
  preview: mode === 'android-chat' ? { proxy: {} } : undefined,
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: {
      // 私有开发地址可写在仓库根目录 .env，证书仍须受系统信任。
      // 只代理业务 HTTP；音视频和信令由浏览器直接连接 LiveKit。
      // Caddy 按 Host 选择站点。不改写时仍带本机地址，虚拟机会返回空内容。
      '/api': { target: process.env.LYCANSYNC_API_URL
        ?? loadEnv(mode, projectRoot, 'LYCANSYNC_').LYCANSYNC_API_URL ?? 'http://127.0.0.1:18080', changeOrigin: true },
    },
  },
}));
