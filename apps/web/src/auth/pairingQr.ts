// 二维码只代替手输配对码。兑换凭据和供人核对的四位数字都留在新设备。
export function pairingPayload(server: string, code: string) {
  if (!/^[0-9]{8}$/.test(code)) throw new Error('配对码格式不正确，请重新获取。');
  return 'LycanSync:pair:1:' + new URL(server).origin + '#' + code;
}

export function readPairingCode(payload: string, server: string) {
  const code = payload.slice(-8);
  return /^[0-9]{8}$/.test(code) && payload === pairingPayload(server, code) ? code : null;
}

export async function pairingImage(code: string) {
  const server = window.lycanDesktop ? (await window.lycanDesktop.getServerSettings()).apiUrl : window.location.origin;
  const { default: qrcode } = await import('qrcode-generator');
  const qr = qrcode(0, 'M');
  qr.addData(pairingPayload(server, code));
  qr.make();
  return qr.createDataURL(6);
}
