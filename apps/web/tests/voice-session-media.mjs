/**
 * 仅本机隔离验收，需要 Docker 固定镜像、Chrome、Node 和 apps/web 依赖。
 * 在仓库根目录执行
 * mvn -o -f services/api/pom.xml "-Dlycansync.test.voice-browser=true" "-Dlycansync.test.livekit-image=lycansync-livekit:1.13.11-0d762b4-share-recovery-r4" "-Dtest=LocalRtcRoomSummaryServiceTests" "-Dit.test=VoiceSessionBrowserIT" verify
 * 仅使用回环 TCP 49271、UDP 49272 和随机 Web 端口。禁止用真实会话运行。
 */
import { chromium, expect } from '@playwright/test';
import vue from '@vitejs/plugin-vue';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const { LYCANSYNC_API_URL: api, RTC_GATEWAY: gateway, RTC_FIRST, RTC_SECOND, RTC_OBSERVER } = process.env;
assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(gateway, /^(?:localhost|127\.0\.0\.1):\d+$/);
const devices = new Map([['first', RTC_FIRST], ['second', RTC_SECOND], ['observer', RTC_OBSERVER]]);
const output = '../../output/voice-05';
await mkdir(output, { recursive: true });

// 只在本次内存模块暴露 Room，记录 SDK 完整重连时实际准备重发的轨道数。
const probe = {
  name: 'voice-session-test',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/rtc/useRtcRoom.ts')) return;
    const marker = 'activeRoom.value = currentRoom;';
    assert.ok(code.includes(marker));
    return code.replace(marker, `${marker}
      window.testRoom = currentRoom;
      const local = currentRoom.localParticipant;
      const republish = local.republishAllTracks.bind(local);
      window.republished = [];
      local.republishAllTracks = (...args) => {
        window.republished.push(local.trackPublications.size);
        return republish(...args);
      };
    `);
  },
};
const server = await createServer({
  configFile: false, envFile: false, cacheDir: '../../services/api/target/voice-vite',
  plugins: [vue(), probe], logLevel: 'silent',
  server: {
    host: '127.0.0.1', port: 0, strictPort: true,
    proxy: { '/api': { target: api, configure(proxy) {
      proxy.on('proxyReq', (request, incoming) => {
        const token = devices.get(incoming.headers['x-test-device']);
        if (token) request.setHeader('Authorization', 'Bearer ' + token);
      });
    } } },
  },
});

let browser;
try {
  await server.listen();
  const address = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const pages = [];
  for (const [device, token] of devices) {
    assert.ok(token);
    const page = await browser.newPage({ permissions: ['microphone'], extraHTTPHeaders: { 'x-test-device': device },
      viewport: { width: 1220, height: 840 } });
    page.setDefaultTimeout(20000);
    // Spring 对容器内部签发的地址改走临时 Caddy。入房令牌、准入与授权响应保持原样。
    await page.route(address + '/api/rtc/token', async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      if (!response.ok()) return route.fulfill({ response });
      const credential = await response.json();
      await route.fulfill({ json: { ...credential, serverUrl: 'ws://' + gateway } });
    });
    await page.goto(address);
    await page.getByRole('button', { name: /^同行，/ }).click();
    await page.getByRole('heading', { name: '同行', exact: true }).waitFor();
    pages.push(page);
  }

  const [first, second, observer] = pages;
  const join = async page => {
    await page.getByRole('button', { name: '加入当前群组语音' }).click();
    await page.getByText('语音已连接', { exact: true }).waitFor();
    await page.waitForFunction(() => window.testRoom.localParticipant.isMicrophoneEnabled);
  };
  const waitForAudio = async (page, identity, direction) => {
    // 重连前的累计收包数不能证明恢复。每轮重新取同一条音频流的两次统计。
    let previous;
    await expect.poll(async () => {
      const current = await page.evaluate(async target => {
        const member = window.testRoom.remoteParticipants.get(target);
        const receiver = member?.getTrackPublication('microphone')?.track?.receiver;
        if (!receiver) return null;
        const stats = await receiver.getStats();
        const audio = [...stats.values()].find(row => row.type === 'inbound-rtp' && row.kind === 'audio');
        return audio && { id: audio.id, packets: audio.packetsReceived };
      }, identity);
      const received = current && previous && current.id === previous.id && current.packets > previous.packets;
      previous = current;
      return Boolean(received);
    }, { timeout: 20000, message: direction }).toBe(true);
  };
  const verifyAudio = async page => {
    const identity = await page.evaluate(() => window.testRoom.localParticipant.identity);
    const friend = await observer.evaluate(() => window.testRoom.localParticipant.identity);
    await Promise.all([
      waitForAudio(observer, identity, '群友未收到通话设备的新语音包'),
      waitForAudio(page, friend, '通话设备未收到群友的新语音包'),
    ]);
    await observer.locator('.member-card').nth(1).waitFor();
    return identity;
  };

  await join(observer);
  await observer.evaluate(() => {
    window.maxRemoteMembers = 0;
    window.testRoom.on('participantConnected', () => {
      window.maxRemoteMembers = Math.max(window.maxRemoteMembers, window.testRoom.remoteParticipants.size);
    });
  });
  await join(first);
  const initial = await verifyAudio(first);
  const sid = await first.evaluate(async () => {
    window.interruptedMic = window.testRoom.localParticipant.getTrackPublication('microphone').track.mediaStreamTrack;
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext('2d');
    const timer = setInterval(() => context.fillRect(0, 0, 320, 180), 125);
    const [track] = canvas.captureStream(8).getVideoTracks();
    window.syntheticShare = { track, timer };
    await window.testRoom.localParticipant.publishTrack(track, { source: 'screen_share' });
    return window.testRoom.localParticipant.sid;
  });
  assert.equal(await first.evaluate(() => window.testRoom.localParticipant.trackPublications.size), 2);
  await first.evaluate(() => window.testRoom.simulateScenario('full-reconnect'));
  await first.waitForFunction(previous => window.testRoom.localParticipant.sid !== previous
    && window.testRoom.localParticipant.permissions.canPublish, sid);
  await first.getByText('语音已连接', { exact: true }).waitFor();
  await first.waitForFunction(() => window.testRoom.localParticipant.isMicrophoneEnabled);
  assert.deepEqual(await first.evaluate(() => {
    clearInterval(window.syntheticShare.timer);
    const local = window.testRoom.localParticipant;
    return [window.republished, [...local.trackPublications.values()].map(track => track.source),
      window.interruptedMic.readyState, window.syntheticShare.track.readyState];
  }), [[0], ['microphone'], 'ended', 'ended']);

  // 原通话重新授权后只恢复原先开着的麦克风。另一设备接管时，新轨道也必须停止。
  await first.evaluate(() => {
    window.previousMic = window.testRoom.localParticipant.getTrackPublication('microphone').track.mediaStreamTrack;
  });
  assert.equal(await verifyAudio(first), initial);
  await first.getByRole('button', { name: '创建并加入分组' }).click();
  const created = first.getByRole('button', { name: '分组2', exact: true });
  await expect(created).toHaveAttribute('aria-current', 'true');
  await expect(first.getByRole('dialog')).toHaveCount(0);
  await first.screenshot({ path: output + '/created.png', animations: 'disabled' });
  await first.getByRole('button', { name: '分组2分组菜单' }).click();
  await first.getByRole('button', { name: '分组设置' }).click();
  await expect(first.getByLabel('分组名称（最多 3 个字）')).toHaveValue('分组2');
  await expect(first.getByLabel('仅组内可看')).not.toBeChecked();
  await first.getByLabel('分组名称（最多 3 个字）').fill('开黑');
  await first.getByLabel('仅组内可看').check();
  await first.getByRole('button', { name: '保存', exact: true }).click();
  const team = observer.getByRole('button', { name: '开黑', exact: true });
  await expect(team).toHaveAttribute('title', /仅组内可看/);
  await team.click();
  // 单击只预览。双方都不能继续订阅对方的麦克风。
  for (const page of [first, observer]) {
    await page.waitForFunction(() => {
      const [peer] = window.testRoom.remoteParticipants.values();
      const mic = peer?.getTrackPublication('microphone');
      return mic && !mic.isSubscribed;
    });
  }
  await observer.screenshot({ path: output + '/voice-groups.png', animations: 'disabled' });
  await observer.getByRole('button', { name: '加入分组', exact: true }).click();
  assert.equal(await verifyAudio(first), initial);
  for (const page of [observer, first]) {
    await page.getByRole('button', { name: '分组1', exact: true }).dblclick();
  }
  await expect(observer.locator('.voice-tab-select')).toHaveCount(0);
  assert.equal(await verifyAudio(first), initial);
  await join(second);
  assert.notEqual(await verifyAudio(second), initial);
  await first.getByText('语音已切换到手机。', { exact: true }).waitFor();
  await first.getByRole('button', { name: '加入当前群组语音' }).waitFor();
  assert.equal(await first.evaluate(() => window.testRoom.state), 'disconnected');
  assert.equal(await first.evaluate(() => window.previousMic.readyState), 'ended');
  assert.equal(await observer.evaluate(() => window.testRoom.remoteParticipants.size), 1);
  assert.equal(await observer.evaluate(() => window.maxRemoteMembers), 1);
  for (const [index, device] of [...devices.keys()].entries()) {
    await pages[index].screenshot({ path: output + '/' + device + '.png', animations: 'disabled' });
  }
  await first.locator('.voice-preview-member strong').filter({ hasText: '小狼' }).waitFor();
  await first.screenshot({ path: output + '/first-preview.png', animations: 'disabled' });

  // 只预览另一群时，第二台仍可通话。第一台明确加入该群后，原群只剩旁观者。
  await first.getByRole('button', { name: /^远足，/ }).click();
  await first.getByRole('heading', { name: '远足', exact: true }).waitFor();
  await verifyAudio(second);
  await join(first);
  await second.getByText('语音已切换到电脑。', { exact: true }).waitFor();
  assert.equal(await second.evaluate(() => window.testRoom.state), 'disconnected');
  await observer.waitForFunction(() => window.testRoom.remoteParticipants.size === 0);
  assert.notEqual(await first.evaluate(() => window.testRoom.localParticipant.identity), initial);
  await first.screenshot({ path: output + '/cross-group.png', animations: 'disabled' });
} finally {
  await browser?.close();
  await server.close();
}
