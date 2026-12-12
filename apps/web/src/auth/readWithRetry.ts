import { ApiRequestError } from './authApi';

// 仅用于读取。网络短暂中断时补读一次，不能重放已经提交的操作。
export async function readWithRetry<T>(read: () => Promise<T>, active: () => boolean): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const transient = error instanceof ApiRequestError ? [502, 503, 504].includes(error.status)
      : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
    if (!transient || !active()) throw error;
    await new Promise(resolve => setTimeout(resolve, 500));
    if (!active()) throw error;
    return read();
  }
}
