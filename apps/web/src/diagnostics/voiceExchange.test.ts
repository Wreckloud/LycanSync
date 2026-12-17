import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionState, RoomEvent, type Room } from 'livekit-client';
import { authenticatedFetch } from '../auth/authApi';
import { connectVoiceDiagnostics } from './voiceExchange';

vi.mock('../auth/authApi', () => ({ authenticatedFetch: vi.fn() }));

function fixture(administrator = false) {
  const owner = { identity: 'private-owner', sid: 'PA_owner', permissions: { canSubscribe: true, canPublishData: true } };
  const peer = { identity: 'private-peer', sid: 'PA_peer', permissions: { canSubscribe: true, canPublishData: true } };
  const send = vi.fn(async (_payload: Uint8Array, _settings: unknown) => {});
  const on = vi.fn(), off = vi.fn(), collect = vi.fn(), unavailable = vi.fn();
  const room = { state: ConnectionState.Connected, on, off,
    localParticipant: { sid: 'PA_self', identity: 'private-self', permissions: { canPublishData: true }, publishData: send },
    remoteParticipants: new Map([[owner.identity, owner], [peer.identity, peer]]) };
  const exchange = connectVoiceDiagnostics(room as unknown as Room, 'group', administrator,
    id => id === peer.identity ? 'member-1' : 'member-2', collect, unavailable);
  const change = () => exchange.change({ identity: peer.identity, from: 'p2p', to: 'livekit', reason: 'packet-gap',
    received: 99, lost: 5, packetAgeMs: 380 });
  return { room, owner, peer, send, on, off, collect, unavailable, exchange, change };
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

describe('同房语音诊断', () => {
  it('只定向发给服务端确认的连接，接收方重进或核对失败即停发', async () => {
    vi.useFakeTimers();
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(Response.json({ participantSid: 'PA_owner' }))
      .mockRejectedValueOnce(new Error('offline'));
    const f = fixture();
    f.change();
    expect(f.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5);
    f.change();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0][1]).toMatchObject({ destinationIdentities: ['private-owner'], reliable: true });
    expect(new TextDecoder().decode(f.send.mock.calls[0][0])).not.toContain('private-');
    f.owner.sid = 'PA_rejoined';
    f.change();
    expect(f.send).toHaveBeenCalledOnce();
    f.room.remoteParticipants.set(f.owner.identity, { ...f.owner, sid: 'PA_other' });
    f.change();
    await vi.advanceTimersByTimeAsync(12000);
    f.change();
    expect(f.unavailable).toHaveBeenLastCalledWith(true);
    expect(f.send).toHaveBeenCalledOnce();
    f.exchange.stop();
    await vi.advanceTimersByTimeAsync(24000);
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  });

  it('关闭后不接受迟到的身份核对，不向房间广播', async () => {
    vi.useFakeTimers();
    vi.mocked(authenticatedFetch).mockResolvedValue(Response.json({ participantSid: 'PA_owner' }));
    const f = fixture();
    f.exchange.stop();
    await vi.advanceTimersByTimeAsync(12000);
    f.change();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('仅信任当前房间实际发件人，剔除自报身份、网络地址、异常值和未知连接', () => {
    const f = fixture(true);
    const receive = f.on.mock.calls.find(([event]) => event === RoomEvent.DataReceived)![1];
    const deliver = (sender: unknown, paths: unknown[]) => receive(new TextEncoder().encode(JSON.stringify({
      at: Date.now(), listener: 'forged', paths })), sender, undefined, 'lycan.voice.diagnostics.v1');
    const sample = { source: 'PA_self', route: 'p2p', state: 'direct', lost: 6, received: 94,
      jitterMs: '192.0.2.1', name: 'private-content' };
    deliver({ ...f.peer }, [sample]);
    deliver(f.peer, [{ ...sample, source: 'PA_unknown' }]);
    expect(f.collect).not.toHaveBeenCalled();
    deliver(f.peer, [sample, sample]);
    const result = f.collect.mock.calls[0][0];
    expect(result.listener).toBe('member-1');
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0]).toMatchObject({ source: 'member-2', received: 94, lost: 6, jitterMs: null });
    expect(JSON.stringify(result)).not.toMatch(/private|forged|192\.0|PA_/);
    f.exchange.stop();
    expect(f.off).toHaveBeenCalledWith(RoomEvent.DataReceived, receive);
  });
});
