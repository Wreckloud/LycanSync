import { expect, it } from 'vitest';
import { combineAbortSignals } from './androidChat';

it('取消与超时以先发生的一项为准，已取消的请求不重新开始', () => {
  const request = new AbortController();
  const deadline = new AbortController();
  const combined = combineAbortSignals([request.signal, deadline.signal]);
  expect(combined.aborted).toBe(false);
  const timeout = new DOMException('超时', 'TimeoutError');
  deadline.abort(timeout);
  request.abort();
  expect(combined.reason).toBe(timeout);
  expect(combineAbortSignals([request.signal, deadline.signal]).reason).toBe(request.signal.reason);
  expect(combineAbortSignals([new AbortController().signal, deadline.signal]).reason).toBe(timeout);
});
