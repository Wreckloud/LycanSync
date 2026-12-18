import { expect, it } from 'vitest';
import { pairingPayload, readPairingCode } from './pairingQr';

const origin = 'https://chat.example';
const payload = pairingPayload(origin, '01234567');

it('二维码只传当前服务来源与配对码，保留前导零', () => {
  expect(payload).toBe('LycanSync:pair:1:https://chat.example#01234567');
  expect(readPairingCode(payload, origin)).toBe('01234567');
});

it.each([payload.replace(origin, origin + '.invalid'), payload.replace(origin, origin + ':8443'),
  payload.replace('https', 'http'), payload + '0', payload.slice(0, -1), payload + '?extra=1',
  'https://chat.example/join#token=01234567', '01234567', payload + '\n'])('拒绝不匹配的二维码 %s', value => {
  expect(readPairingCode(value, origin)).toBeNull();
});
