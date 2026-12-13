import { RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication, type Room } from 'livekit-client';
import { applicationAudioName, screenAudioPublication } from './applicationAudio';

/** 只请求本机尽早播放，实际缓冲仍由 WebRTC 根据网络和音画同步决定。 */
export function startLowLatency(room: Room) {
  const applied = new Map<RTCRtpReceiver, { track: RemoteTrack; original: number | null }>();

  function receive(track: RemoteTrack, publication: RemoteTrackPublication) {
    const source = publication.source;
    if (source !== Track.Source.Microphone && source !== Track.Source.ScreenShare
        && !(source === Track.Source.ScreenShareAudio && !applicationAudioName(publication))) return;
    const receiver = track.receiver;
    if (!receiver || !('jitterBufferTarget' in receiver)) return;
    const previous = applied.get(receiver);
    if (previous?.track === track) return;
    try {
      const original = previous ? previous.original : receiver.jitterBufferTarget;
      receiver.jitterBufferTarget = 0;
      applied.set(receiver, { track, original });
    } catch {
      console.warn('当前接收轨道不支持低延迟设置，继续使用原有缓冲。');
    }
  }

  function restore(receiver: RTCRtpReceiver, original: number | null) {
    applied.delete(receiver);
    try {
      if (receiver.jitterBufferTarget === 0) receiver.jitterBufferTarget = original;
    } catch {
      console.warn('未能恢复接收轨道原有的缓冲设置。');
    }
  }

  function unsubscribe(track: RemoteTrack) {
    // SDK 可能先清空 track.receiver，也可能把同一个接收器交给下一条轨道。
    for (const [receiver, current] of applied) {
      if (current.track === track) restore(receiver, current.original);
    }
  }

  room.on(RoomEvent.TrackSubscribed, receive);
  room.on(RoomEvent.TrackUnsubscribed, unsubscribe);
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of [participant.getTrackPublication(Track.Source.Microphone),
      participant.getTrackPublication(Track.Source.ScreenShare), screenAudioPublication(participant)]) {
      if (publication?.track) receive(publication.track, publication);
    }
  }
  return () => {
    room.off(RoomEvent.TrackSubscribed, receive);
    room.off(RoomEvent.TrackUnsubscribed, unsubscribe);
    for (const [receiver, current] of applied) restore(receiver, current.original);
  };
}
