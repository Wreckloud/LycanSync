import { RoomEvent, type Room } from 'livekit-client';
import { currentVoiceSession, TokenRequestError, updateVoiceSession } from './tokenApi';

export async function activateVoice(room: Room, operationId: string, signal: AbortSignal) {
  const local = room.localParticipant;
  const sid = local.sid;
  await updateVoiceSession('activate', operationId, sid);
  // 控制接口成功和 SDK 接到权限变更没有先后保证。两者到齐后才启用麦克风、数据和共享。
  const ready = () => local.sid === sid && local.permissions?.canSubscribe && local.permissions.canPublish
    && local.permissions.canPublishData;
  if (ready()) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(failed, 5000);
    function clear() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', failed);
      room.off(RoomEvent.ParticipantPermissionsChanged, check);
    }
    function failed() {
      clear();
      reject(new TokenRequestError('未能确认语音连接，请重新加入。'));
    }
    function check() {
      if (!ready()) return;
      clear();
      resolve();
    }
    room.on(RoomEvent.ParticipantPermissionsChanged, check);
    signal.addEventListener('abort', failed, { once: true });
    if (signal.aborted) failed();
    else check();
  });
}

export async function disconnectNotice() {
  let current = await currentVoiceSession();
  if (current.state === 'STOPPING' || current.state === 'WAITING' || current.state === 'GRANTING') {
    // 旧端先断开，新端才能开始入房。只补查一次，未确认时不把断线误报成切换成功。
    await new Promise(resolve => setTimeout(resolve, 1500));
    current = await currentVoiceSession();
  }
  if (!current.currentDevice && current.state === 'ACTIVE') return `语音已切换到${current.deviceName || '其他设备'}。`;
  if (!current.currentDevice && current.state === 'WAITING') return '其他设备正在加入语音，本机语音已断开。';
  return '语音连接已断开。';
}
