const { join, resolve } = require('node:path');
const { updateFeedUrl } = require('./electron/startup-update.cjs');
const { prepareInstallerFiles } = require('./electron/build-nsis.cjs');
const notes = require('./release-notes.json');

if (notes.version !== require('./package.json').version || !Array.isArray(notes.changes)
    || !notes.changes.length || !notes.changes.every(line => typeof line === 'string' && line.trim() && !/[\r\n]/.test(line))) {
  throw new Error('请在 release-notes.json 中填写本次发布的版本号和逐条更新说明。');
}

const updateUrl = updateFeedUrl(process.env.LYCANSYNC_PACKAGED_UPDATE_URL
  || (process.env.LYCANSYNC_PACKAGED_API_URL ? new URL('/downloads/', process.env.LYCANSYNC_PACKAGED_API_URL).href : ''));
const outputDirectory = process.env.LYCANSYNC_DESKTOP_OUTPUT_DIR
  ? resolve(process.env.LYCANSYNC_DESKTOP_OUTPUT_DIR) : '../../release/desktop';
const buildResources = process.env.LYCANSYNC_DESKTOP_OUTPUT_DIR
  ? join(outputDirectory, '.build-resources') : '../../release/build-resources';

module.exports = {
  appId: 'com.lycansync.desktop',
  productName: 'LycanSync',
  protocols: [{ name: 'LycanSync 邀请', schemes: ['lycansync'] }],
  electronDist: 'node_modules/electron/dist',
  electronLanguages: ['zh-CN', 'zh-TW', 'en-US'],
  directories: { output: outputDirectory, buildResources },
  extraMetadata: { main: 'electron/main.cjs' },
  afterPack: context => prepareInstallerFiles(context.appOutDir, context.packager.info.buildResourcesDir),
  publish: { provider: 'generic', url: updateUrl },
  releaseInfo: { releaseNotes: notes.changes.join('\n') },
  asarUnpack: ['electron/diagnostic-checkpoint.cjs', 'electron/diagnostic-reports.cjs', 'electron/media-diagnostics.cjs'],
  files: [
    'dist/**/*',
    'electron/main.cjs',
    'electron/chat-download.cjs',
    'electron/chat-upload.cjs',
    'electron/chat-pacing.mjs',
    'electron/chat-stream.mjs',
    'electron/chat-clipboard.cjs',
    'electron/audio-shortcuts.cjs',
    'electron/media-background.cjs',
    'electron/desktop-tray.cjs',
    'electron/login-preferences.cjs',
    'electron/app-windows.ico',
    'electron/tray.ico',
    'electron/window-layout.cjs',
    'electron/screen-share-windows.cjs',
    'electron/viewer-preload.cjs',
    'electron/activity-helper.cjs',
    'electron/league-capture.cjs',
    'electron/startup-update.cjs',
    'electron/server-settings.cjs',
    'electron/write-settings.cjs',
    'electron/runtime-paths.cjs',
    'electron/access-links.cjs',
    'electron/qq-login.cjs',
    'electron/preload.cjs',
    'electron/voice-overlay.cjs',
    'electron/voice-overlay-preload.cjs',
    'electron/annotation-overlay.cjs',
    'electron/annotation-overlay-preload.cjs',
    'electron/media-helper.cjs',
    'electron/obs-capture-host.cjs',
      'electron/capture-access.cjs',
    'electron/obs-audio-host.cjs',
    'electron/native-microphone.cjs',
    'electron/microphone-delivery.cjs',
    'electron/native-screen-audio.cjs',
    'electron/application-audio-sources.cjs',
    'electron/native-video-textures.cjs',
    'electron/native-video-session.cjs',
    'electron/native-audio-session.cjs',
    'electron/recording.cjs',
    'electron/recording-library.cjs',
    'electron/recording-media.cjs',
    'electron/recording-editor.cjs',
    'electron/recording-voice.cjs',
    'electron/media-diagnostics.cjs',
    'electron/diagnostic-reports.cjs',
    'electron/diagnostic-checkpoint.cjs',
    'electron/diagnostic-copies.cjs',
    'electron/save-directories.cjs',
    'electron/native-window-thumbnails.cjs',
    'node_modules/**/*',
  ],
  extraResources: [
    { from: '../../release/build-cache/obs-32.2.2/prepared', to: 'obs-capture',
      filter: ['bin/64bit/**/*', 'obs-plugins/64bit/**/*', 'data/**/*', 'licenses/**/*', 'build-manifest.json'] },
    { from: join(outputDirectory, 'THIRD-PARTY-NOTICES.txt'), to: 'THIRD-PARTY-NOTICES.txt' },
    { from: join(buildResources, 'server-config.json'), to: 'server-config.json' },
    { from: '../../native/media-helper/target/release/lycansync-media.exe', to: 'media-helper/lycansync-media.exe' },
    { from: '../../native/media-bridge/target/x86_64-pc-windows-msvc/release/lycansync_shared_texture_bridge.dll', to: 'media-bridge/lycansync_shared_texture_bridge.dll' },
    { from: '../../native/activity-helper/target/release/lycansync-activity.exe', to: 'activity-helper/lycansync-activity.exe' },
  ],
  // 未签名测试包仍保留产品名称、图标和版本资源，避免 Windows 将其识别为 Electron。
  win: { target: [{ target: 'nsis', arch: ['x64'] }], signExecutable: false, icon: 'electron/app-windows.ico' },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    packElevateHelper: false,
    allowToChangeInstallationDirectory: true,
    runAfterFinish: true,
    installerLanguages: ['zh_CN'],
    installerSidebar: 'electron/installer-sidebar.bmp',
    include: 'electron/installer.nsh',
    createDesktopShortcut: true,
    artifactName: 'LycanSync-${version}-windows-x64-setup.${ext}',
  },
};
