import { ConnectionState, RemoteAudioTrack, RoomEvent, Track, TrackPublication, type RemoteParticipant,
  type RemoteTrackPublication, type Room } from 'livekit-client';

const TOPIC = 'lycan.voice.direct.v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Signal = {
  type: 'hello' | 'ready' | 'offer' | 'answer' | 'bye' | 'talk' | 'quiet';
  from: string;
  to: string;
  id: string;
  reply?: string;
  sdp?: string;
};

function parse(bytes: Uint8Array): Signal | undefined {
  if (bytes.length > 14000) return;
  let msg;
  try { msg = JSON.parse(decoder.decode(bytes)); } catch { return; }
  if (!msg || typeof msg.id !== 'string' || msg.id.length !== 36 || typeof msg.type !== 'string') return;
  if (msg.type === 'offer' || msg.type === 'answer') {
    if (typeof msg.sdp !== 'string' || !/^m=audio /m.test(msg.sdp) || msg.sdp.match(/^m=/gm)?.length !== 1) return;
  }
  return msg;
}

export class VoiceHealth {
  reason: VoiceReason = 'waiting-for-media';
  private lastPacket = 0;
  private packets = 0;
  private windowStart = 0;
  private concealed = 0;
  private badWindows = 0;
  private healthySince?: number;
  private recovering = false;

  get packetAgeMs() {
    return this.lastPacket ? Math.max(0, Math.round(performance.now() - this.lastPacket)) : null;
  }

  interrupt(reason: VoiceReason = 'media-unavailable') {
    this.reason = reason;
    this.recovering = true;
    this.healthySince = undefined;
    return false;
  }

  sample(now: number, stats: RTCInboundRtpStreamStats, pair: Pick<Pair, 'speaking' | 'lastSignal' | 'direct'>) {
    if (stats.packetsReceived === undefined) return this.interrupt();
    if (stats.packetsReceived > this.packets) this.lastPacket = now;
    this.packets = stats.packetsReceived;
    const count = (stats.concealedSamples ?? 0) - (stats.silentConcealedSamples ?? 0);
    if (!this.windowStart || now - this.windowStart >= 500) {
      const bad = this.windowStart && (count - this.concealed) / 48 >= (now - this.windowStart) * 0.1;
      this.badWindows = bad ? this.badWindows + 1 : 0;
      this.windowStart = now;
      this.concealed = count;
    }
    const signalAgeMs = now - pair.lastSignal;
    const fresh = signalAgeMs < 850;
    const packetGap = now - this.lastPacket >= 300;
    // 发声状态经服务器转发，可能晚于直连音频。仅在持续收包时容忍短暂延迟，切入直连仍需新鲜状态。
    if (signalAgeMs >= 2000 || (!fresh && packetGap)) return this.interrupt('signal-stale');
    if (this.badWindows >= 2) return this.interrupt('concealment');
    // 对方安静时 Opus 可以停发。
    if (pair.speaking && packetGap) return this.interrupt('packet-gap');
    if (!this.recovering) return this.packets >= 5 && (pair.direct || fresh);
    if (this.badWindows || packetGap) {
      this.healthySince = undefined;
      return false;
    }
    this.healthySince ??= now;
    if (!fresh || now - this.healthySince < 15000) return false;
    this.recovering = false;
    return true;
  }
}

export const VOICE_REASONS = ['waiting-for-media', 'media-unavailable', 'signal-stale', 'concealment', 'packet-gap',
  'media-ready', 'stable-again', 'disconnected', 'signal-error', 'peer-restarted', 'peer-stopped',
  'negotiation-error', 'connection-failed', 'no-candidate', 'timeout', 'stats-error',
  'member-left', 'mic-or-access-changed', 'disabled', 'proxy', 'session-ended'] as const;
type VoiceReason = typeof VOICE_REASONS[number];

export type VoiceChange = { identity: string; from: 'livekit' | 'p2p'; to: 'livekit' | 'p2p';
  reason: VoiceReason; received: number | null; lost: number | null; packetAgeMs: number | null };

interface Pair {
  member: RemoteParticipant;
  publication: RemoteTrackPublication;
  id: string;
  other?: string;
  pc?: RTCPeerConnection;
  audio?: RemoteAudioTrack;
  direct: boolean;
  lastInbound?: RTCInboundRtpStreamStats;
  reason?: VoiceReason;
  health: VoiceHealth;
  lastSignal: number;
  started?: number;
  speaking: boolean;
  sampling?: boolean;
  blocked?: boolean;
}

/** 仅借用当前房间已授权的麦克风。共享、成员身份和发布权限仍由 LiveKit 管理。 */
export class DirectVoice {
  private pairs = new Map<string, Pair>();
  private input?: MediaStreamTrack;
  private sid = '';
  private timer?: number;
  private level?: AnalyserNode;
  private source?: MediaStreamAudioSourceNode;
  private samples = new Float32Array(1024);
  private nextPulse = 0;
  private closed = false;

  constructor(private room: Room, private context: AudioContext, private changed: () => void,
    private report?: (change: VoiceChange) => void) {
    room.on(RoomEvent.DataReceived, this.receive);
    room.on(RoomEvent.ParticipantPermissionsChanged, this.permissionsChanged);
    room.on(RoomEvent.TrackSubscriptionPermissionChanged, this.permissionsChanged);
  }

  private permissionsChanged = () => this.sync();

  private microphone(member: RemoteParticipant) {
    const pub = member.getTrackPublication(Track.Source.Microphone);
    const permissions = member.permissions;
    if (!permissions?.canSubscribe || !permissions.canPublish || !permissions.canPublishData
      || !pub?.track || !pub.isDesired || !pub.isSubscribed || pub.isMuted
      || pub.permissionStatus !== TrackPublication.PermissionStatus.Allowed) return;
    return pub;
  }

  get count() {
    return [...this.pairs.values()].filter(pair => pair.direct).length;
  }

  track(identity: string) {
    const pair = this.pairs.get(identity);
    if (pair?.direct) return pair.audio;
  }

  diagnostics(identity: string) {
    const pair = this.pairs.get(identity);
    const state = !pair ? 'ineligible' : pair.direct ? 'direct' : pair.blocked ? 'stopped'
      : !pair.pc ? 'waiting' : pair.reason ? 'recovering' : 'connecting';
    return { state, inbound: pair?.lastInbound, reason: pair?.reason, packetAgeMs: pair?.health.packetAgeMs };
  }

  sync() {
    if (this.closed) return;
    const mic = this.room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const input = mic?.track?.sender?.track;
    const permissions = this.room.localParticipant.permissions;
    if (!input || !mic || mic.isMuted || !input.enabled || input.readyState !== 'live'
      || !permissions?.canSubscribe || !permissions.canPublish || !permissions.canPublishData
      || this.room.state !== ConnectionState.Connected) {
      this.clear();
      return;
    }
    if (input !== this.input || mic.trackSid !== this.sid) {
      this.clear();
      this.input = input;
      this.sid = mic.trackSid;
    }
    const members = this.room.remoteParticipants;
    for (const pair of this.pairs.values()) {
      const member = members.get(pair.member.identity);
      if (member !== pair.member || this.microphone(member) !== pair.publication) {
        this.remove(pair, member ? 'mic-or-access-changed' : 'member-left');
      }
    }
    for (const member of members.values()) {
      const pub = this.microphone(member);
      if (this.pairs.has(member.identity) || !pub) continue;
      const pair: Pair = { member, publication: pub, id: crypto.randomUUID(), direct: false,
        health: new VoiceHealth(), lastSignal: 0, speaking: false };
      this.pairs.set(member.identity, pair);
      void this.send(pair, 'hello');
    }
  }

  private async send(pair: Pair, type: Signal['type'], sdp?: string) {
    const msg: Signal = { type, from: this.sid, to: pair.publication.trackSid, id: pair.id, reply: pair.other, sdp };
    try {
      await this.room.localParticipant.publishData(encoder.encode(JSON.stringify(msg)), {
        reliable: type !== 'talk' && type !== 'quiet', topic: TOPIC, destinationIdentities: [pair.member.identity],
      });
    } catch {
      if (type !== 'bye' && this.current(pair)) this.fallback(pair, 'signal-error');
    }
  }

  private current(pair: Pair) {
    return !this.closed && this.room.state === ConnectionState.Connected
      && this.pairs.get(pair.member.identity) === pair
      && this.room.remoteParticipants.get(pair.member.identity) === pair.member;
  }

  private receive = (bytes: Uint8Array, sender?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== TOPIC || !sender) return;
    const pair = this.pairs.get(sender.identity);
    if (!pair || !this.current(pair) || pair.member !== sender) return;
    const msg = parse(bytes);
    if (!msg || msg.to !== this.sid || msg.from !== pair.publication.trackSid) return;
    if (msg.type === 'hello') {
      if (pair.other !== msg.id) {
        this.fallback(pair, 'peer-restarted');
        pair.other = msg.id;
        pair.blocked = false;
      }
      void this.send(pair, 'ready');
      return;
    }
    if (msg.reply !== pair.id || (pair.other && pair.other !== msg.id)) return;
    if (msg.type === 'bye') {
      this.fallback(pair, 'peer-stopped');
      pair.other = undefined;
      return;
    }
    if (pair.blocked) return;
    if (msg.type === 'ready') {
      if (!pair.other) {
        pair.other = msg.id;
        void this.send(pair, 'ready');
      }
      if (!pair.pc && this.room.localParticipant.sid < sender.sid) void this.negotiate(pair);
    } else if (msg.type === 'offer' && !pair.pc && this.room.localParticipant.sid > sender.sid && pair.other) {
      void this.negotiate(pair, msg.sdp);
    } else if (msg.type === 'answer' && pair.pc?.signalingState === 'have-local-offer') {
      const pc = pair.pc;
      void pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {
        if (pc === pair.pc) this.fallback(pair, 'negotiation-error');
      });
    } else if ((msg.type === 'talk' || msg.type === 'quiet') && pair.pc) {
      pair.lastSignal = performance.now();
      pair.speaking = msg.type === 'talk';
    }
  };

  private async negotiate(pair: Pair, offer?: string) {
    const input = this.input;
    if (!input || !this.current(pair)) return;
    const session = pair.other;
    try {
      // 只使用当前房间下发的 STUN，不附加第三方地址，不把 TURN 当直连。
      const urls = this.room.engine.latestJoinResponse?.iceServers.flatMap(s => s.urls)
        .filter(url => /^stuns?:/i.test(url)) ?? [];
      const pc = new RTCPeerConnection({ iceServers: urls.length ? [{ urls }] : [] });
      pair.pc = pc;
      pair.reason = undefined;
      pair.lastSignal = performance.now();
      pair.started = pair.lastSignal;
      pair.health = new VoiceHealth();
      pc.addTrack(input);
      pc.ontrack = event => {
        if (pair.pc !== pc || event.track.kind !== 'audio' || pair.audio) return;
        pair.audio = new RemoteAudioTrack(event.track, 'direct-' + pair.id, event.receiver, this.context);
      };
      pc.onconnectionstatechange = () => {
        if (pc !== pair.pc) return;
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.fallback(pair, 'connection-failed');
        else if (pc.connectionState === 'disconnected') {
          pair.started = performance.now();
          pair.health.interrupt();
          this.route(pair, false, 'disconnected');
        }
      };
      this.monitor();
      if (offer) await pc.setRemoteDescription({ type: 'offer', sdp: offer });
      if (pair.pc !== pc) return;
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer());
      const started = performance.now();
      while (pair.pc === pc && pc.iceGatheringState !== 'complete' && performance.now() - started < 3500) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (pair.pc !== pc || !this.current(pair)) return;
      const sdp = pc.localDescription?.sdp;
      if (!sdp || sdp.length > 12500 || !sdp.includes('a=candidate:')) {
        this.fallback(pair, 'no-candidate');
        return;
      }
      await this.send(pair, offer ? 'answer' : 'offer', sdp);
    } catch {
      if (this.current(pair) && session === pair.other) this.fallback(pair, 'negotiation-error');
    }
  }

  private monitor() {
    if (this.timer !== undefined || !this.input) return;
    this.source = this.context.createMediaStreamSource(new MediaStream([this.input]));
    this.level = this.context.createAnalyser();
    this.level.fftSize = this.samples.length;
    this.source.connect(this.level);
    this.timer = window.setInterval(() => {
      const now = performance.now();
      const pulse = now >= this.nextPulse;
      if (pulse) {
        this.level!.getFloatTimeDomainData(this.samples);
        this.nextPulse = now + 200;
      }
      const talking = pulse && this.samples.some(v => Math.abs(v) > 0.01);
      for (const pair of this.pairs.values()) {
        if (!pair.pc) continue;
        if (pulse) void this.send(pair, talking ? 'talk' : 'quiet');
        if (now - pair.lastSignal > 10000 || (pair.pc.connectionState !== 'connected'
          && now - (pair.started ?? now) > 12000)) this.fallback(pair, 'timeout');
        else if (pair.pc.connectionState === 'connected' && !pair.sampling) void this.sample(pair);
      }
    }, 100);
  }

  private async sample(pair: Pair) {
    const pc = pair.pc;
    const receiver = pair.audio?.receiver;
    if (!pc || !receiver) return;
    pair.sampling = true;
    try {
      const stats = await receiver.getStats();
      if (pc !== pair.pc || !this.current(pair) || pc.connectionState !== 'connected') return;
      const inbound = [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'audio');
      pair.lastInbound = inbound;
      if (!inbound || receiver.track.muted || receiver.track.readyState !== 'live') {
        if (pair.direct) pair.health.interrupt();
        this.route(pair, false, 'media-unavailable');
        return;
      }
      const healthy = pair.health.sample(performance.now(), inbound, pair);
      this.route(pair, healthy, healthy ? pair.reason ? 'stable-again' : 'media-ready' : pair.health.reason);
    } catch {
      if (pair.pc === pc) this.fallback(pair, 'stats-error');
    } finally { pair.sampling = false; }
  }

  private record(pair: Pair, direct: boolean, reason: VoiceReason) {
    pair.reason = reason;
    this.report?.({ identity: pair.member.identity, from: pair.direct ? 'p2p' : 'livekit',
      to: direct ? 'p2p' : 'livekit', reason, received: pair.lastInbound?.packetsReceived ?? null,
      lost: pair.lastInbound?.packetsLost ?? null, packetAgeMs: pair.health.packetAgeMs });
  }

  private route(pair: Pair, direct: boolean, reason: VoiceReason) {
    if (direct === pair.direct) return;
    this.record(pair, direct, reason);
    // 先关闭旧播放入口。保留发布和订阅资格，恢复转发不需要重新开麦。
    if (direct) {
      const track = pair.publication.track;
      if (track instanceof RemoteAudioTrack) track.setVolume(0);
    } else pair.audio?.setVolume(0);
    pair.direct = direct;
    if (pair.publication.isDesired) pair.publication.setEnabled(!direct);
    this.changed();
  }

  private fallback(pair: Pair, reason: VoiceReason) {
    if (!pair.direct && (pair.pc || pair.other || reason === 'signal-error')) this.record(pair, false, reason);
    this.route(pair, false, reason);
    pair.lastInbound = undefined;
    pair.blocked = true;
    const pc = pair.pc;
    pair.pc = undefined;
    pc?.close();
    pair.audio?.stop();
    pair.audio = undefined;
    if (![...this.pairs.values()].some(p => p.pc)) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.source?.disconnect();
      this.source = undefined;
      this.level = undefined;
    }
  }

  private remove(pair: Pair, reason: VoiceReason) {
    if (pair.other) void this.send(pair, 'bye');
    this.fallback(pair, reason);
    this.pairs.delete(pair.member.identity);
  }

  private clear(reason: VoiceReason = 'mic-or-access-changed') {
    for (const pair of this.pairs.values()) this.remove(pair, reason);
    this.input = undefined;
    this.sid = '';
  }

  stop(reason: VoiceReason = 'session-ended') {
    this.closed = true;
    this.room.off(RoomEvent.DataReceived, this.receive);
    this.room.off(RoomEvent.ParticipantPermissionsChanged, this.permissionsChanged);
    this.room.off(RoomEvent.TrackSubscriptionPermissionChanged, this.permissionsChanged);
    this.clear(reason);
  }
}
