import type { RemoteAudioTrack } from 'livekit-client';

const shareGains = new WeakMap<RemoteAudioTrack, GainNode>();

export function setRemotePlaybackVolume(track: RemoteAudioTrack, volume: number, { immediate = false } = {}) {
  const gain = shareGains.get(track);
  if (!gain) {
    track.setVolume(volume);
    return;
  }
  const now = gain.context.currentTime;
  if (immediate) {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(volume, now);
  } else {
    gain.gain.setTargetAtTime(volume, now, 0.1);
  }
}

export function prepareSharePlayback(track: RemoteAudioTrack, context: AudioContext, volume: number) {
  // SDK 每次连接的输出节点从 1 开始渐变。先在其上游设好实际增益，静音重连也不会漏出首帧。
  const gain = context.createGain();
  gain.gain.value = volume;
  track.setWebAudioPlugins([gain]);
  track.setVolume(1);
  shareGains.set(track, gain);
  return () => {
    shareGains.delete(track);
    track.setWebAudioPlugins([]);
    gain.disconnect();
  };
}
