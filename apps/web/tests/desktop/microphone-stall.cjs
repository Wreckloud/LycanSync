// 在 apps/web 运行 electron tests/desktop/microphone-stall.cjs --user-data-dir=<临时绝对路径>。
// 仅阻塞本测试的主进程。独立进程模拟采集和 Worklet，不打开声卡或连接服务器。
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { join } = require('node:path');

function simulateAudio(parent) {
  parent.once('message', ({ data: sessionId, ports: [port] }) => {
    let received = 0, written = 0;
    port.on('message', ({ data }) => {
      received++;
      port.postMessage({ type: 'accepted', sessionId, sequence: data.sequence, rejectedChunks: 0, droppedChunks: 0 });
      if (data.sequence === 800) parent.postMessage({ written, received });
    });
    port.start();
    port.postMessage({ type: 'ready', sessionId });
    parent.once('message', ({ data: pipeId }) => {
      const pipe = require('node:net').connect('\\\\.\\pipe\\lycansync-microphone-audio-' + pipeId);
      const packet = Buffer.alloc(1928);
      packet.writeUInt32LE(480);
      pipe.once('error', error => parent.postMessage({ error: error.code, written, received }));
      function write() {
        // 与原生宿主一样，同一时刻只允许一笔未完成的写入。
        const timeout = setTimeout(() => {
          parent.postMessage({ error: 'writeWait', written, received });
          pipe.destroy();
        }, 3000);
        pipe.write(packet, error => {
          clearTimeout(timeout);
          if (error || pipe.destroyed) return;
          written++;
          if (written === 10) parent.postMessage({ ready: true });
          if (written < 800) setTimeout(write, 10);
        });
      }
      pipe.once('connect', write);
    });
  });
}

async function checkStall() {
  const { app, MessageChannelMain, utilityProcess } = require('electron');
  assert(app.commandLine.hasSwitch('user-data-dir'), '请指定临时数据目录');
  await app.whenReady();
  const { createNativeMicrophone } = require('../../electron/native-microphone.cjs');
  const peer = utilityProcess.fork(__filename);
  const exited = once(peer, 'exit');
  const session = 'stall-test';
  let deliveryExit;
  const errors = [];
  const window = { isDestroyed: () => false, webContents: {
    isDestroyed: () => false, postMessage: (_, id, ports) => peer.postMessage(id, ports),
    send: (_, event) => errors.push(event.code),
  } };
  const mic = createNativeMicrophone({
    host: { start: pipeId => peer.postMessage(pipeId), stop: async () => ({ changed: true }) },
    getWindow: () => window, isClosing: () => false, stallContext: () => ({}), writeDiagnostic: () => {},
    createChannel: () => new MessageChannelMain(),
    forkDelivery() {
      const child = utilityProcess.fork(join(__dirname, '../../electron/microphone-delivery.cjs'));
      deliveryExit = once(child, 'exit');
      return child;
    },
  });
  try {
    const ready = once(peer, 'message');
    await mic.start(session, { inputGain: 1, noiseSuppression: false, autoGainControl: false,
      voiceEnhancement: false, echoCancellation: false });
    assert.equal((await ready)[0].ready, true);
    const result = once(peer, 'message');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000);
    const [stats] = await result;
    console.log({ ...stats, errors });
    assert.equal(stats.error, undefined);
    assert.equal(stats.written, 800);
    assert.equal(stats.received, 800, '主进程停顿期间应持续交付音频');
    assert.deepEqual(errors, []);
    assert.equal(mic.sessionId, session);
  } finally {
    await mic.stop(session);
    peer.kill();
    await Promise.all([exited, deliveryExit]);
  }
}

if (process.parentPort) simulateAudio(process.parentPort);
else {
  const { app } = require('electron');
  setTimeout(() => { console.error('麦克风停顿测试超时'); app.exit(1); }, 30000);
  checkStall().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}
