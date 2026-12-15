const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp } = require('node:fs/promises');
const { once } = require('node:events');
const { resolve, join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { ObsCaptureHostManager } = require('./obs-capture-host.cjs');
const deviceTestSkip = process.env.LYCANSYNC_RUN_OBS_CAPTURE_TEST === '1' ? false
  : '真实显示器及插件系统副作用测试需获得授权后设置 LYCANSYNC_RUN_OBS_CAPTURE_TEST=1';
const windowOnly = ['LYCANSYNC_CAPTURE_WINDOW_CHECK', 'LYCANSYNC_CAPTURE_GAME_CHECK', 'LYCANSYNC_CAPTURE_APPLICATION_CHECK']
  .some(name => process.env[name] === '1');

function primaryMonitorName() {
  return execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::PrimaryScreen.DeviceName'],
  { encoding: 'utf8', windowsHide: true }).trim();
}

test('OBS 真实宿主固定三槽背压、恢复和正常停止，不含 Electron 导入验收',
  { skip: windowOnly || process.env.LYCANSYNC_CAPTURE_ANNOTATION_CHECK === '1' ? '本次只验证指定场景' : deviceTestSkip, timeout: 35_000 }, async (context) => {
  assert.equal(process.platform, 'win32');
  const prepared = resolve(__dirname, '../../../release/build-cache/obs-32.2.2/prepared');
  const failures = [], diagnostics = [];
  const heldSlots = new Set();
  let lastFrame;
  let holding = false;
  const manager = new ObsCaptureHostManager({
    executablePath: resolve(prepared, 'bin/64bit/lycansync-obs-capture-host.exe'),
    modulePath: resolve(prepared, 'obs-plugins/64bit/win-capture.dll'),
    dataPath: resolve(prepared, 'data/obs-plugins/win-capture'),
    configPath: resolve(prepared, '../test-config'),
    onFrame: (state, frame) => {
      lastFrame = frame;
      if (holding) heldSlots.add(frame.slotIndex);
      else void state.releaseSharedTextureSlot(state.videoSessionId, frame.slotIndex).catch((error) => failures.push(error.message));
    },
    onFailure: (_state, error) => failures.push(error.message),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const monitor = primaryMonitorName();
  try {
    for (let run = 0; run < 3; run++) {
      const sessionId = randomUUID();
      await manager.start('monitor:1:0', 60, sessionId, { kind: 'monitor', monitorName: monitor }, { hideCursor: true, hideBorder: false });
      const state = manager.state;
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
      const before = await manager.getDiagnostics(sessionId);
      holding = true;
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
      const blocked = await manager.getDiagnostics(sessionId);
      assert.ok(Number.isFinite(blocked.obsRender.activeFps) && blocked.obsRender.activeFps > 0);
      assert.ok(Number.isFinite(blocked.obsRender.averageRenderMs) && blocked.obsRender.averageRenderMs >= 0);
      assert.ok(blocked.obsRender.totalFrames >= blocked.obsRender.laggedFrames);
      assert.equal(heldSlots.size, 3);
      assert.ok(blocked.bridgeFrames - before.bridgeFrames <= 3);
      assert.ok(blocked.bridgeDroppedFrames > before.bridgeDroppedFrames);
      // 满槽时发起尺寸切换，确认命令线程仍能接收归还，而不是等待自己才能处理的 release。
      let configured = false;
      const changing = manager.configureVideo(sessionId, 120, { width: 2560, height: 1440 }).then(() => { configured = true; });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      assert.equal(configured, false);
      holding = false;
      for (const slot of heldSlots) await state.releaseSharedTextureSlot(sessionId, slot);
      heldSlots.clear();
      await changing;
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      const resumed = await manager.getDiagnostics(sessionId);
      assert.ok(resumed.bridgeFrames > blocked.bridgeFrames + 3);
      assert.deepEqual(lastFrame.codedSize, { width: 2560, height: 1440 });
      assert.equal(state.maxFps, 120);
      assert.equal(resumed.obsRender.configuration, blocked.obsRender.configuration + 1);
      if (resumed.obsRender.elapsedMs < 2000) {
        assert.equal(resumed.obsRender.activeFps, null);
        assert.equal(resumed.obsRender.averageRenderMs, null);
      }
      const stopStart = performance.now();
      await manager.stop(sessionId);
      assert.equal(manager.state, state);
      assert.equal(state.videoSessionId, undefined);
      assert.equal(state.child.exitCode, null);
      context.diagnostic(JSON.stringify({ run, actualVersion: state.helperVersion, emittedFrames: resumed.bridgeFrames,
        blockedSlotDrops: blocked.bridgeDroppedFrames - before.bridgeDroppedFrames,
        obsRender: blocked.obsRender,
        stopMs: Math.round(performance.now() - stopStart) }));
    }
    assert.deepEqual(failures, []);
    assert.ok(!diagnostics.some((line) => /Double destroy|without specifying a canvas|GpuWaitFailed|acquireTexture/.test(line)), diagnostics.join('\n'));
    context.diagnostic(JSON.stringify({ nativeWarnings: [...new Set(diagnostics)] }));
  } finally {
    await manager.dispose();
  }
});

test('OBS 真实来源纹理经生产入口到页面轨道，重复停止及故障后可重开', { skip: deviceTestSkip, timeout: 140_000 }, async (context) => {
  assert.equal(process.platform, 'win32');
  const projectRoot = resolve(__dirname, '../../..');
  const isolatedBuild = process.env.LYCANSYNC_CAPTURE_TEST_NATIVE_BUILD;
  const runtime = isolatedBuild ? resolve(isolatedBuild, 'runtime') : resolve(projectRoot, 'release/build-cache/obs-32.2.2/prepared');
  const host = resolve(runtime, 'bin/64bit/lycansync-obs-capture-host.exe');
  assert.ok(existsSync(host), '先执行 native/obs-capture-host/build.ps1');
  const monitor = primaryMonitorName();
  const { build } = await import('vite');
  await build({ configFile: false, root: resolve(__dirname, 'obs-capture-smoke'), base: './',
    build: { outDir: resolve(projectRoot, 'release/build-cache/obs-32.2.2/smoke-page'), emptyOutDir: false,
      rollupOptions: { input: resolve(__dirname, 'obs-capture-smoke/renderer.html') } } });
  const testCache = resolve(projectRoot, 'release/test-cache');
  await mkdir(testCache, { recursive: true });
  const profile = await mkdtemp(join(testCache, 'lycan-obs-capture-test-'));
  const child = spawn(require('electron'), [`--user-data-dir=${profile}`, resolve(__dirname, 'obs-capture-smoke/main.cjs'), monitor],
    { cwd: resolve(__dirname, '..'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = [], errors = [];
  child.stdout.on('data', (chunk) => { output.push(chunk); for (const line of String(chunk).trim().split('\n')) {
    if (line.includes('"phase"')) context.diagnostic(line);
  } });
  child.stderr.on('data', (chunk) => errors.push(chunk));
  let timer, forceTimer;
  try {
    timer = setTimeout(() => child.stdin.write('abort\n'), 115_000);
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 130_000);
    const [code] = await once(child, 'close');
    const text = Buffer.concat(output).toString('utf8');
    const resultLine = text.split(/\r?\n/).find((line) => line.includes('"type":"obsCaptureSmokeResult"'));
    const details = `${text}\n${Buffer.concat(errors).toString('utf8')}`;
    assert.ok(resultLine, details);
    const result = JSON.parse(resultLine);
    assert.equal(code, 0, details);
    assert.equal(result.ok, true, details);
    assert.equal(result.helperClosed, true, details);
    const repeatModes = [process.env.LYCANSYNC_CAPTURE_REPEAT_PREWARM === '1' ? 'prewarmed' : 'cold',
      ...Array(Number(process.env.LYCANSYNC_CAPTURE_REPEAT_COUNT ?? 3) - 1).fill('restart')];
    const expectedCases = process.env.LYCANSYNC_CAPTURE_REPEAT_CHECK === '1' ? repeatModes.length : process.env.LYCANSYNC_CAPTURE_APPLICATION_CHECK === '1'
      ? (process.env.LYCANSYNC_CAPTURE_APPLICATION_WINDOW_ID ? Number(process.env.LYCANSYNC_CAPTURE_APPLICATION_REPEATS ?? 1) : 2)
      : process.env.LYCANSYNC_CAPTURE_RESOURCE_CHECK === '1' || process.env.LYCANSYNC_CAPTURE_QUALITY_CHECK === '1'
        || process.env.LYCANSYNC_CAPTURE_ANNOTATION_CHECK === '1'
        || process.env.LYCANSYNC_CAPTURE_WINDOW_CHECK === '1' || process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1' ? 1 : 6;
    assert.equal(result.cases.length, expectedCases, details);
    if (process.env.LYCANSYNC_CAPTURE_ANNOTATION_CHECK === '1') {
      assert.deepEqual(result.cases, [{ mode: 'annotation-recordable', pixelsChecked: true }], details);
    }
    if (process.env.LYCANSYNC_CAPTURE_STARTUP_CHECK === '1') {
      assert.deepEqual(result.cases.map(entry => [entry.mode, entry.requestedHeight, entry.requestedFps]), [
        ['cold', 1080, 60], ['prewarmed', 1080, 60], ['restart', 1080, 60],
        ['cold', 1440, 120], ['prewarmed', 1440, 120], ['restart', 1440, 120],
      ], details);
      assert.ok(result.cases.every(entry => entry.freshPixelsChecked), details);
    }
    if (process.env.LYCANSYNC_CAPTURE_APPLICATION_CHECK === '1' && !process.env.LYCANSYNC_CAPTURE_APPLICATION_WINDOW_ID) {
      assert.deepEqual(result.cases.map((entry) => entry.mode).sort(), ['browser-main', 'browser-popup'], details);
      assert.ok(result.cases.every((entry) => entry.freshPixelsChecked && entry.hostRetained), details);
      if (process.env.LYCANSYNC_CAPTURE_WINDOW_ANNOTATION_CHECK === '1') {
        assert.ok(result.cases.every(entry => entry.actualMethod === 'print-window'
          && entry.exactCaptureSize && entry.hiddenInBackground), details);
      }
    }
    if (process.env.LYCANSYNC_CAPTURE_KRITA_ANNOTATION_CHECK === '1') {
      assert.equal(result.cases[0]?.mode, 'krita-annotation', details);
      assert.equal(result.cases[0]?.actualMethod, 'print-window', details);
      assert.ok(result.cases[0]?.exactCaptureSize && result.cases[0]?.referenceMarkers === 5 && result.cases[0]?.hostRetained, details);
    } else if (process.env.LYCANSYNC_CAPTURE_APPLICATION_CHECK === '1' && process.env.LYCANSYNC_CAPTURE_APPLICATION_WINDOW_ID) {
      assert.ok(result.cases.every(entry => entry.occlusionChecked === (Number(process.env.LYCANSYNC_CAPTURE_APPLICATION_REPEATS ?? 1) === 1)
        && entry.hostRetained), details);
    }
    if (process.env.LYCANSYNC_CAPTURE_REPEAT_CHECK === '1') {
      assert.deepEqual(result.cases.map(entry => entry.mode), repeatModes, details);
      assert.ok(result.cases.every(entry => entry.freshPixelsChecked && entry.hostRetained), details);
      assert.ok(result.cases.every(entry => Number.isFinite(entry.firstPresentedMs)
        && entry.firstPresentedMs >= entry.firstFrameMs && entry.resources.intervalMs >= 4000), details);
    } else if (process.env.LYCANSYNC_CAPTURE_WINDOW_ANNOTATION_CHECK === '1' && process.env.LYCANSYNC_CAPTURE_WINDOW_CHECK === '1') {
      assert.deepEqual(result.cases, [{ mode: 'window-annotation', exactCaptureSize: true, moved: true, covered: true,
        resized: true, minimized: true }], details);
    } else if (process.env.LYCANSYNC_CAPTURE_WINDOW_CHECK === '1' || process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1') {
      assert.equal(result.cases[0].mode, process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1' ? 'controlled-d3d-game' : 'window', details);
      assert.equal(result.cases[0].actualMethod, process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1' ? 'game'
        : 'wgc-window', details);
      assert.deepEqual(result.cases[0].windowActions,
        ['same-title', 'rename-and-refresh', 'minimize', 'restore', 'stop-and-reopen', 'close-without-takeover'], details);
      assert.equal(result.cases[0].pixelsChecked, true, details);
      assert.equal(result.cases[0].diagnosticsChecked, true, details);
      assert.deepEqual(result.cases[0].frameRateChanges.map((entry) => entry.targetFps), [60, 30, 60, 30, 60], details);
      assert.ok(result.cases[0].frameRateChanges.every((entry) => entry.freshPixelsChecked), details);
      const stages = result.captureEvidence.map((entry) => entry.stage);
      const preparations = result.captureEvidence.filter((entry) => entry.stage === 'obsGameHookPreparation');
      assert.deepEqual(preparations.map((entry) => entry.bits), process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1' ? [64] : [], details);
      if (preparations.length) {
        const preparation = stages.indexOf('obsGameHookPreparation');
        assert.ok(stages.indexOf('obsSourceStarting') < preparation && preparation < stages.indexOf('obsGameHookAttempt'), details);
      }
      context.diagnostic(`首帧 ${Math.round(result.cases[0].firstFrameMs)} ms，游戏钩子准备 ${preparations.length} 次`);
      if (process.env.LYCANSYNC_CAPTURE_WINDOW_CHECK === '1') {
        assert.deepEqual(result.cases[0].windowCoverage.map(entry => entry.phase), ['before-minimize', 'after-restore'], details);
        assert.ok(result.cases[0].windowCoverage.every(entry => entry.receiverCoversTarget), details);
      }
    }
    if (process.env.LYCANSYNC_CAPTURE_QUALITY_CHECK === '1') {
      assert.deepEqual(result.cases[0].qualityChanges.map((entry) => entry.targetFps), [60, 60, 120, 30, 60], details);
      assert.deepEqual(result.cases[0].qualityChanges.map((entry) => entry.cap.height), [1080, 1440, 1440, 1440, 720, 1080], details);
    }
    for (const entry of result.cases.filter((entry) => entry.mode === 'success')) {
      assert.equal(entry.pixelsChecked, true, details);
      assert.equal(entry.hostRetained, true, details);
    }
    context.diagnostic(JSON.stringify(result));
  } finally {
    clearTimeout(timer);
    clearTimeout(forceTimer);
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.write('abort\n');
      const closed = once(child, 'close');
      let forceTimer;
      try {
        // 只结束本测试创建且仍持有的进程对象，不按进程名清理其他客户端。
        forceTimer = setTimeout(() => child.kill(), 8000);
        await closed;
      } finally { clearTimeout(forceTimer); }
    }
    // 测试 profile 仅保留本机临时缓存，不保存画面；不复用真实账号目录。
    context.diagnostic(`临时测试目录：${profile}`);
  }
});
