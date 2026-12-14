import { shallowReactive } from 'vue';
import { RoomEvent, type Participant, type RemoteParticipant, type Room } from 'livekit-client';
import { createCallPressureSampler } from './callPressure';
import type { FileTrafficState } from '../../electron/chat-pacing.mjs';
import { createRoomLatencySampler } from './mediaStats';

const LATENCY_TOPIC = 'lycansync.latency.v1';
const SAMPLE_MS = 2_000;
const EXPIRE_MS = 12_000;
const milliseconds = shallowReactive(new WeakMap<Participant, number>());

export function roomLatency(participant: Participant) {
  return milliseconds.get(participant);
}

/** 每个成员只测自己的主连接。接收远端轨道测到的往返时间仍属于本机。 */
export function startRoomLatency(room: Room, onTraffic?: (state: FileTrafficState) => void) {
  const pressure = createCallPressureSampler();
  let missing = 0;
  const measure = createRoomLatencySampler(room);
  const expiry = new Map<Participant, ReturnType<typeof setTimeout>>();
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  let sending = false;

  function forget(participant: Participant) {
    clearTimeout(expiry.get(participant));
    expiry.delete(participant);
    milliseconds.delete(participant);
  }

  function update(participant: Participant, value: number) {
    clearTimeout(expiry.get(participant));
    milliseconds.set(participant, value);
    expiry.set(participant, setTimeout(() => forget(participant), EXPIRE_MS));
  }

  function receive(payload: Uint8Array, sender?: RemoteParticipant, _kind?: unknown, topic?: string) {
    if (topic !== LATENCY_TOPIC || payload.length !== 2 || !sender || room.remoteParticipants.get(sender.identity) !== sender) return;
    update(sender, payload[0] * 256 + payload[1]);
  }

  async function send(value: number) {
    sending = true;
    try {
      // 两字节大端毫秒数，身份只取房间事件中的发送者。
      await room.localParticipant.publishData(Uint8Array.of(value >> 8, value), { topic: LATENCY_TOPIC, reliable: false });
    } catch {
      // 数据通道恢复后只发新读数，旧值不补发。
    } finally { sending = false; }
  }

  async function sample() {
    let state: FileTrafficState | undefined;
    try {
      const measured = await measure(onTraffic ? (report, pairId, rtt) => {
        if (stopped) return;
        const result = pressure(report, pairId, rtt);
        // ICE 没有新回执时不累计健康次数，也不打断之前的恢复观察。
        if (rtt !== null || result === 'poor') state = result;
      } : undefined);
      if (stopped || measured === null) return;
      const value = Math.round(measured);
      if (value < 0 || value > 0xffff) return;
      update(room.localParticipant, value);
      // 建立数据通道可能要等数秒，不能阻塞本机测量，也不排队积压。
      if (!sending && room.remoteParticipants.size && room.localParticipant.permissions?.canPublishData !== false) void send(value);
    } catch {
      // 统计暂不可用时等下次新样本，已有数值按原期限失效。
    } finally {
      if (!stopped) {
        timer = setTimeout(sample, SAMPLE_MS);
        if (onTraffic) {
          const quality = room.localParticipant.connectionQuality;
          missing = state ? 0 : missing + 1;
          if (quality === 'poor' || quality === 'lost') onTraffic('poor');
          else if (state) onTraffic(state);
          else if (missing >= 4) onTraffic('busy');
        }
      }
    }
  }

  room.on(RoomEvent.DataReceived, receive);
  room.on(RoomEvent.ParticipantDisconnected, forget);
  void sample();
  return () => {
    stopped = true;
    clearTimeout(timer);
    room.off(RoomEvent.DataReceived, receive);
    room.off(RoomEvent.ParticipantDisconnected, forget);
    for (const participant of expiry.keys()) forget(participant);
  };
}
