import vue from '@vitejs/plugin-vue';
import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';

const webPort = Number(process.env.WEB_PORT ?? 4173);

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  const target = process.env.LYCANSYNC_API_URL ?? loadEnv(mode, projectRoot, 'LYCANSYNC_').LYCANSYNC_API_URL ?? 'http://127.0.0.1:18080';
  return {
    envDir: projectRoot,
    plugins: [vue()],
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
        // 仅聊天消息流升级为 WebSocket；音视频和信令仍由浏览器直接连接 LiveKit。
        // Caddy 按 Host 选择站点。不改写时仍带本机地址，虚拟机会返回空内容。
        '/api/chat/stream': { target, changeOrigin: true, ws: true },
        '/api': { target, changeOrigin: true },
      },
    },
  };
});
