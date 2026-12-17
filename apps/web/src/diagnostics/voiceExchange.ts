import { ConnectionState, RoomEvent, type RemoteParticipant, type Room } from 'livekit-client';
import { authenticatedFetch } from '../auth/authApi';
import { VOICE_REASONS, type VoiceChange } from '../rtc/directVoice';

const TOPIC = 'lycan.voice.diagnostics.v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
// 同房的 0.9.10 客户端仍会上报 checking、proxy-or-unknown 和切换原因 proxy。
const states = ['direct', 'recovering', 'connecting', 'waiting', 'stopped', 'ineligible',
  'checking', 'inactive', 'proxy-or-unknown', 'off'];
type Count = number | null;
type Measurement = { source: string; route: string; state: string; received: Count; lost: Count;
  jitterMs: Count; packetAgeMs: Count; concealedMs: Count; relayReceived: Count; relayLost: Count };
type Change = Omit<VoiceChange, 'identity'> & { source: string };
export type RoomVoice = { listener: string; time: string; receivedAt: string;
  paths?: Measurement[]; change?: Change };

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// 只接受本房间仍有效的来源，导出时统一换成本机别名。收听者身份始终取自 SDK。
function decode(bytes: Uint8Array, source: (sid: string) => string | undefined) {
  if (bytes.length > 12000) return;
  let message;
  try { message = JSON.parse(decoder.decode(bytes)); } catch { return; }
  if (!Number.isSafeInteger(message?.at) || Math.abs(Date.now() - message.at) > 300000) return;
  const time = new Date(message.at).toISOString();
  const event = message.change;
  if (event) {
    const member = source(event.source);
    if (!member || !VOICE_REASONS.includes(event.reason) || !['livekit', 'p2p'].includes(event.from)
      || !['livekit', 'p2p'].includes(event.to)) return;
    return { time, change: { source: member, from: event.from, to: event.to, reason: event.reason,
      received: count(event.received), lost: count(event.lost), packetAgeMs: count(event.packetAgeMs) } };
  }
  if (!Array.isArray(message.paths) || message.paths.length > 32) return;
  const paths: Measurement[] = [];
  for (const item of message.paths) {
    const member = source(item?.source);
    if (!member || !states.includes(item.state) || !['livekit', 'p2p', 'inactive'].includes(item.route)
      || paths.some(p => p.source === member)) continue;
    paths.push({ source: member, state: item.state, route: item.route, received: count(item.received),
      lost: count(item.lost), packetAgeMs: count(item.packetAgeMs), jitterMs: count(item.jitterMs),
      concealedMs: count(item.concealedMs), relayReceived: count(item.relayReceived), relayLost: count(item.relayLost) });
  }
  if (paths.length) return { time, paths };
}

export function connectVoiceDiagnostics(room: Room, groupId: string, administrator: boolean,
  alias: (identity: string) => string, collect: (entry: RoomVoice) => void, unavailable: (value: boolean) => void) {
  let owner: RemoteParticipant | undefined;
  let verifiedSid: string | undefined;
  let validUntil = 0;
  let checking = false;
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted && room.state === ConnectionState.Connected;
  const budget = new WeakMap<RemoteParticipant, { start: number; count: number }>();

  function receive(bytes: Uint8Array, sender?: RemoteParticipant, _kind?: unknown, topic?: string) {
    if (topic !== TOPIC || !active() || !sender?.permissions?.canPublishData
      || room.remoteParticipants.get(sender.identity) !== sender) return;
    const now = performance.now();
    let window = budget.get(sender);
    if (!window || now - window.start >= 2000) {
      window = { start: now, count: 0 };
      budget.set(sender, window);
    }
    if (++window.count > 16) return;
    const members = [room.localParticipant, ...room.remoteParticipants.values()];
    const reading = decode(bytes, sid => {
      const participant = members.find(p => p.sid === sid);
      return participant && participant !== sender ? alias(participant.identity) : undefined;
    });
    if (reading) collect({ ...reading, receivedAt: new Date().toISOString(), listener: alias(sender.identity) });
  }

  async function verify() {
    if (!active() || checking || administrator || !room.remoteParticipants.size) return;
    checking = true;
    try {
      const response = await authenticatedFetch('/api/rtc/diagnostic-owner?groupId=' + encodeURIComponent(groupId),
        { cache: 'no-store', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]) });
      if (!response.ok) throw new Error('无法核对服主连接');
      const { participantSid } = await response.json();
      if (!active()) return;
      owner = participantSid && typeof participantSid === 'string'
        ? [...room.remoteParticipants.values()].find(p => p.sid === participantSid) : undefined;
      verifiedSid = owner?.sid;
      validUntil = performance.now() + 15000;
      unavailable(false);
    } catch {
      owner = undefined;
      if (active()) unavailable(true);
    } finally { checking = false; }
  }

  function send(payload: { paths: Measurement[] } | { change: Change }) {
    if (!active() || !owner || owner.sid !== verifiedSid || performance.now() >= validUntil || !room.localParticipant.permissions?.canPublishData
      || room.remoteParticipants.get(owner.identity) !== owner || !owner.permissions?.canSubscribe) return;
    const bytes = encoder.encode(JSON.stringify({ at: Date.now(), ...payload }));
    if (bytes.length > 12000) return;
    void room.localParticipant.publishData(bytes, { topic: TOPIC, reliable: true,
      destinationIdentities: [owner.identity] }).catch(() => { if (active()) unavailable(true); });
  }

  if (administrator) room.on(RoomEvent.DataReceived, receive);
  else void verify();
  const timer = administrator ? undefined : setInterval(verify, 12000);
  return {
    change(event: VoiceChange) {
      const source = room.remoteParticipants.get(event.identity)?.sid;
      if (!source) return;
      send({ change: { source, from: event.from, to: event.to, reason: event.reason,
        received: event.received, lost: event.lost, packetAgeMs: event.packetAgeMs } });
    },
    sample(paths: Measurement[]) {
      if (paths.length) send({ paths });
    },
    stop() {
      lifetime.abort();
      clearInterval(timer);
      room.off(RoomEvent.DataReceived, receive);
      owner = undefined;
    },
  };
}
