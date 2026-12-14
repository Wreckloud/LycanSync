export type FileTrafficState = 'off' | 'start' | 'good' | 'busy' | 'poor' | 'hold';
export function createFilePacer(): {
  rangeBytes(): number;
  update(state: FileTrafficState): void;
  stream(source: ReadableStream<Uint8Array<ArrayBuffer>>, signal: AbortSignal): ReadableStream<Uint8Array<ArrayBuffer>>;
};
export const fileUploads: ReturnType<typeof createFilePacer>;
export const fileDownloads: ReturnType<typeof createFilePacer>;
export function updateFileTraffic(state: FileTrafficState): void;
export function fetchFileDownload(size: number, signal: AbortSignal,
  request: (range?: string) => Promise<Response>): Promise<Response>;
