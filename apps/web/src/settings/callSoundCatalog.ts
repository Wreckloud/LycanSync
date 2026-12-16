export const CALL_SOUND_EVENTS = [
  { id: 'joined', label: '自己加入语音', channel: 'connection', file: 'navigation_forward-selection.ogg' },
  { id: 'left', label: '自己离开／断开语音', channel: 'connection', file: 'navigation_backward-selection.ogg' },
  { id: 'participantJoined', label: '成员加入语音', channel: 'participant', file: 'navigation_forward-selection.ogg' },
  { id: 'participantLeft', label: '成员离开语音', channel: 'participant', file: 'navigation_backward-selection.ogg' },
  { id: 'screenShareStarted', label: '开始共享', channel: 'sharing', file: 'navigation_selection-complete-celebration.ogg' },
  { id: 'screenShareStopped', label: '停止共享', channel: 'sharing', file: 'navigation-cancel.ogg' },
  { id: 'microphoneOn', label: '麦克风恢复', channel: 'voice', file: 'navigation_forward-selection-minimal.ogg' },
  { id: 'microphoneOff', label: '麦克风静音', channel: 'voice', file: 'navigation_backward-selection-minimal.ogg' },
  { id: 'listeningOn', label: '恢复收听', channel: 'voice', file: 'navigation_forward-selection-minimal-short.wav' },
  { id: 'listeningOff', label: '停止收听', channel: 'voice', file: 'navigation_hover-tap.ogg' },
  { id: 'messageReceived', label: '收到新消息', channel: 'message', file: 'notification_simple-01.ogg' },
] as const;

type SoundEvent = typeof CALL_SOUND_EVENTS[number];
export type CallSoundEvent = SoundEvent['id'];
export type EventMap<T> = Record<CallSoundEvent, T>;

export function mapEvents<T>(value: (event: SoundEvent) => T) {
  return Object.fromEntries(CALL_SOUND_EVENTS.map(event => [event.id, value(event)])) as EventMap<T>;
}

export const channels = mapEvents(event => event.channel);
export const defaultSounds = mapEvents(event => 'material/' + event.file);
export const defaultPreset = { id: 'default', name: 'Google Material Design', sounds: defaultSounds };
// 自己和成员进出语音共用两段素材，选择列表中只展示一次。
export const bundledSounds = new Map(CALL_SOUND_EVENTS.map(event => [defaultSounds[event.id], event.file]));
