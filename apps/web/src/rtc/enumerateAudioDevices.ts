type DeviceSource = Pick<MediaDevices, 'enumerateDevices'>;
const pending = new WeakMap<DeviceSource, Promise<MediaDeviceInfo[]>>();

// 输入和输出只共用同一次在途读取，完成后不缓存设备名或过期列表。
export function enumerateAudioDevices(media: DeviceSource) {
  const current = pending.get(media);
  if (current) return current;
  const request = media.enumerateDevices();
  pending.set(media, request);
  const clear = () => pending.delete(media);
  void request.then(clear, clear);
  return request;
}
