const { createServer } = require('node:net');
const MAX_MICROPHONE_QUEUED_CHUNKS = 12;
const MAX_MICROPHONE_PENDING_CHUNKS = 13;
const MAX_MICROPHONE_IN_FLIGHT_CHUNKS = 3;

function deliverySnapshot(audio, now = performance.now()) {
  return {
    pipeReadPackets: audio.pipeReadPackets,
    lastPipeReadAgeMs: audio.lastRead === null ? null : Math.round(now - audio.lastRead),
    maxPipeReadGapMs: audio.maxReadGap,
    lastDropAgeMs: audio.lastDrop ? Math.round(now - audio.lastDrop.at) : null,
    lastDropPipeGapMs: audio.lastDrop?.gap ?? null,
    lastDropBatchChunks: audio.lastDrop?.batch ?? null,
    lastDropAckWaitMs: audio.lastDrop?.ackWait ?? null,
    acknowledgedChunks: audio.acknowledgedChunks,
    maxAckMs: audio.maxAckMs,
    deliveryDroppedChunks: audio.droppedChunks, rendererDroppedChunks: audio.rendererDroppedChunks,
    workletDroppedChunks: audio.workletDroppedChunks, queuedChunks: audio.queue.length,
    recoveredAudioMs: Math.round(audio.recoveredSamples / 48),
    workletUnderrunEvents: audio.underrunEvents,
    workletUnderrunMs: audio.underrunSamples === null ? null : Math.round(audio.underrunSamples / 48),
    maxWorkletUnderrunMs: audio.maxUnderrunSamples === null ? null : Math.round(audio.maxUnderrunSamples / 48),
  };
}

// 每个进程只接管一次开麦。主进程不参与音频包和 Worklet 确认的收发。
function attachMicrophoneDelivery(parent, createPipeServer = createServer) {
  parent.once('message', ({ data: { sessionId, pipeId }, ports: [port] }) => {
    const server = createPipeServer();
    const audio = {
      port, buffer: Buffer.alloc(0), queue: [], inFlight: new Map(), stopping: false,
      acknowledgedChunks: 0, maxAckMs: null, lastDrop: null, sequence: 0, droppedChunks: 0,
      rendererDroppedChunks: 0, recoveredSamples: 0, pipeReadPackets: 0, lastRead: null,
      maxReadGap: null, workletDroppedChunks: 0,
      underrunEvents: null, underrunSamples: null, maxUnderrunSamples: null,
    };

    function drain() {
      audio.stopping = true;
      audio.queue.length = 0;
      audio.inFlight.clear();
      audio.buffer = Buffer.alloc(0);
      port.close();
    }

    function fail(code) {
      if (audio.stopping) return;
      const snapshot = deliverySnapshot(audio);
      drain();
      parent.postMessage({ type: 'failure', code, snapshot });
      audio.socket?.destroy();
      if (server.listening) server.close();
    }

    parent.on('message', ({ data }) => {
      if (data.type === 'snapshot') {
        parent.postMessage({ type: 'snapshot', id: data.id, snapshot: deliverySnapshot(audio) });
      } else if (data.type === 'drain' && !audio.stopping) {
        // 宿主停止期间继续读空管道，避免宿主把主动停止当成写入失败。
        drain();
      }
    });
    port.on('message', ({ data }) => {
      if (audio.stopping || data?.sessionId !== sessionId) return;
      if (data.type === 'ready') parent.postMessage({ type: 'ready' });
      if (data.type === 'accepted') acknowledgeNativeMicrophoneChunk(data);
    });
    port.once('close', () => fail('microphoneWorkletClosed'));
    port.start();
    server.on('connection', socket => {
      if (audio.stopping || audio.socket) { socket.destroy(); return; }
      audio.socket = socket;
      socket.setNoDelay(true);
      socket.on('data', handleNativeMicrophonePipeData);
      socket.once('error', () => fail('microphoneCapturePipeFailed'));
      socket.once('close', () => fail('microphoneCapturePipeClosed'));
    });
    server.on('error', () => fail('microphoneCapturePipeFailed'));
    server.once('listening', () => {
      if (audio.stopping) server.close();
      else parent.postMessage({ type: 'listening' });
    });
    server.listen(`\\\\.\\pipe\\lycansync-microphone-audio-${pipeId}`);

    function handleNativeMicrophonePipeData(incoming) {
      if (audio.stopping) return;
      const now = performance.now();
      const gap = audio.lastRead === null ? null : Math.round(now - audio.lastRead);
      if (gap !== null) audio.maxReadGap = Math.max(audio.maxReadGap ?? 0, gap);
      if (gap >= 100) parent.postMessage({ type: 'gap', snapshot: deliverySnapshot(audio, now) });
      audio.lastRead = now;
      audio.buffer = audio.buffer.length ? Buffer.concat([audio.buffer, incoming]) : incoming;
      const beforeRead = audio.pipeReadPackets;
      while (audio.buffer.length >= 8) {
        const frames = audio.buffer.readUInt32LE(0);
        const transmissionEpoch = audio.buffer.readUInt32LE(4);
        if (frames !== 480) {
          fail('microphoneCaptureInvalidPacket');
          return;
        }
        const packetBytes = 8 + frames * 4;
        if (audio.buffer.length < packetBytes) break;
        audio.pipeReadPackets++;
        const pcm = Uint8Array.from(audio.buffer.subarray(8, packetBytes));
        audio.buffer = audio.buffer.subarray(packetBytes);
        if (audio.queue.length >= Math.min(MAX_MICROPHONE_QUEUED_CHUNKS, MAX_MICROPHONE_PENDING_CHUNKS - audio.inFlight.size)) {
          audio.queue.shift();
          audio.droppedChunks++;
          // 记录丢块现场，区分管道批量到达与下游确认滞后。
          const oldest = audio.inFlight.values().next().value;
          audio.lastDrop = { at: now, gap, batch: audio.pipeReadPackets - beforeRead,
            ackWait: oldest === undefined ? null : Math.round(now - oldest) };
        }
        audio.queue.push({ pcm, transmissionEpoch });
      }
      if (audio.buffer.length > 65_536) {
        fail('microphoneCaptureBufferOverflow');
        return;
      }
      drainNativeMicrophoneQueue();
    }

    function drainNativeMicrophoneQueue() {
      if (audio.stopping) return;
      // 每块仍由 Worklet 确认，流水发送让正常音频不受单次跨进程往返阻塞。
      while (audio.queue.length && audio.inFlight.size < MAX_MICROPHONE_IN_FLIGHT_CHUNKS) {
        const sequence = ++audio.sequence;
        const packet = audio.queue.shift();
        audio.inFlight.set(sequence, performance.now());
        try {
          audio.port.postMessage({ sequence, pcm: packet.pcm.buffer, transmissionEpoch: packet.transmissionEpoch });
        } catch {
          fail('microphoneWorkletClosed');
          return;
        }
      }
    }

    function acknowledgeNativeMicrophoneChunk({ sequence, rejectedChunks, droppedChunks, recoveredSamples,
      underrunEvents, underrunSamples, maxUnderrunSamples }) {
      if (!Number.isSafeInteger(sequence)
          || !Number.isSafeInteger(rejectedChunks) || rejectedChunks < 0
          || !Number.isSafeInteger(droppedChunks) || droppedChunks < 0) return;
      const sentAt = audio.inFlight.get(sequence);
      if (sentAt === undefined) return;
      audio.inFlight.delete(sequence);
      audio.acknowledgedChunks++;
      audio.maxAckMs = Math.max(audio.maxAckMs ?? 0, Math.round(performance.now() - sentAt));
      audio.rendererDroppedChunks = Math.max(audio.rendererDroppedChunks, rejectedChunks);
      audio.workletDroppedChunks = Math.max(audio.workletDroppedChunks, droppedChunks);
      if (Number.isSafeInteger(recoveredSamples) && recoveredSamples > audio.recoveredSamples) audio.recoveredSamples = recoveredSamples;
      if (Number.isSafeInteger(underrunEvents) && underrunEvents >= (audio.underrunEvents ?? 0)
          && Number.isSafeInteger(underrunSamples) && underrunSamples >= (audio.underrunSamples ?? 0)
          && Number.isSafeInteger(maxUnderrunSamples) && maxUnderrunSamples >= (audio.maxUnderrunSamples ?? 0)
          && maxUnderrunSamples <= underrunSamples && underrunEvents <= underrunSamples) {
        audio.underrunEvents = underrunEvents;
        audio.underrunSamples = underrunSamples;
        audio.maxUnderrunSamples = maxUnderrunSamples;
      }
      drainNativeMicrophoneQueue();
    }
  });
}

if (process.parentPort) attachMicrophoneDelivery(process.parentPort);
module.exports = { attachMicrophoneDelivery };
