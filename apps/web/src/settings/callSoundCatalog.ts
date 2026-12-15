export const CALL_SOUND_EVENTS = [
  { id: 'joined', label: '自己加入语音', channel: 'connection', file: 'navigation_forward-selection.ogg', cue: 'connect', mix: 'minimal' },
  { id: 'left', label: '自己离开／断开语音', channel: 'connection', file: 'navigation_backward-selection.ogg', cue: 'disconnect', mix: 'minimal' },
  { id: 'participantJoined', label: '成员加入语音', channel: 'participant', file: 'navigation_forward-selection.ogg', cue: 'open', mix: 'soft' },
  { id: 'participantLeft', label: '成员离开语音', channel: 'participant', file: 'navigation_backward-selection.ogg', cue: 'close', mix: 'soft' },
  { id: 'screenShareStarted', label: '开始共享', channel: 'sharing', file: 'navigation_selection-complete-celebration.ogg', cue: 'start', mix: 'studio' },
  { id: 'screenShareStopped', label: '停止共享', channel: 'sharing', file: 'navigation-cancel.ogg', cue: 'stop', mix: 'studio' },
  { id: 'microphoneOn', label: '麦克风恢复', channel: 'voice', file: 'navigation_forward-selection-minimal.ogg', cue: 'toggle-on', mix: 'minimal' },
  { id: 'microphoneOff', label: '麦克风静音', channel: 'voice', file: 'navigation_backward-selection-minimal.ogg', cue: 'toggle-off', mix: 'minimal' },
  { id: 'listeningOn', label: '恢复收听', channel: 'voice', file: 'navigation_forward-selection-minimal-short.wav', cue: 'select', mix: 'zen' },
  { id: 'listeningOff', label: '停止收听', channel: 'voice', file: 'navigation_hover-tap.ogg', cue: 'deselect', mix: 'zen' },
] as const;

type SoundEvent = typeof CALL_SOUND_EVENTS[number];
export type CallSoundEvent = SoundEvent['id'];
export type EventMap<T> = Record<CallSoundEvent, T>;

export function mapEvents<T>(value: (event: SoundEvent) => T) {
  return Object.fromEntries(CALL_SOUND_EVENTS.map(event => [event.id, value(event)])) as EventMap<T>;
}

export const channels = mapEvents(event => event.channel);
export const defaultSounds = mapEvents(event => 'material/' + event.file);
const packs = [
  { id: 'minimal', name: 'Minimal' },
  { id: 'soft', name: 'Soft' },
  { id: 'arcade', name: 'Arcade' },
];
function clip(pack: string, event: SoundEvent) {
  return 'uisfx/' + pack + '/' + event.cue + '.ogg';
}

export const builtInPresets = [
  { id: 'default', name: 'Google Material Design', sounds: defaultSounds },
  { id: 'mix', name: 'UI SFX · Mix', sounds: mapEvents(event => clip(event.mix, event)) },
  ...packs.map(pack => ({ id: pack.id, name: 'UI SFX · ' + pack.name, sounds: mapEvents(event => clip(pack.id, event)) })),
];

// Material 中自己和成员进出语音共用两段素材，选择列表中只展示一次。
export const soundGroups = [
  { name: builtInPresets[0].name, clips: CALL_SOUND_EVENTS.filter(event => event.channel !== 'participant')
    .map(event => ({ file: defaultSounds[event.id], label: event.file })) },
  ...[...packs, { id: 'zen', name: 'Zen' }, { id: 'studio', name: 'Studio' }].map(pack => ({
    name: 'UI SFX · ' + pack.name,
    clips: CALL_SOUND_EVENTS.filter(event => packs.includes(pack) || event.mix === pack.id)
      .map(event => ({ file: clip(pack.id, event), label: pack.name + ' / ' + event.cue + '.ogg' })),
  })),
];

export const bundledSounds = new Set(soundGroups.flatMap(group => group.clips.map(item => item.file)));
