import { expect, it } from 'vitest';
import { classifyScreenShareReception, createScreenShareReceivePolicy } from './screenShareReceiveProtection';

const healthy = { loss: 0, packets: 100, lost: 0, concealment: 0, videoStalled: false };

it('只有视频实际收包损伤与人声补偿或画面停顿同时出现才判断为拥塞', () => {
  const impaired = { ...healthy, loss: 18, lost: 18 };
  const audio = { ...impaired, concealment: 8 };
  expect(classifyScreenShareReception([healthy], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...healthy, videoStalled: true }], [healthy])).toBe('unknown');
  expect(classifyScreenShareReception([impaired], [audio])).toBe('bad');
  expect(classifyScreenShareReception([{ ...impaired, loss: 12, lost: 12 }], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...impaired, videoStalled: true }], [])).toBe('bad');
  expect(classifyScreenShareReception([{ ...impaired, loss: 100, packets: 1, lost: 1 }], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([healthy], [])).toBe('good');
});

it('持续异常先暂停次要预览再降一级，恢复时分阶段回到原画质', () => {
  const policy = createScreenShareReceivePolicy();
  const observe = (sample: 'bad' | 'good' | 'unknown') => policy.observe(sample, true);
  expect([observe('bad'), observe('bad'), observe('unknown'), observe('bad')]).toEqual(Array(4).fill('normal'));
  expect(observe('bad')).toBe('normal');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('reduced');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('reduced');
  expect(observe('unknown')).toBe('reduced');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('reduced');
  expect(observe('good')).toBe('previews-paused');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('previews-paused');
  expect(observe('good')).toBe('normal');
});

it('单路观看遇到持续拥塞可降层，不额外等待一个无法暂停预览的阶段', () => {
  const policy = createScreenShareReceivePolicy();
  expect(policy.observe('bad', false)).toBe('normal');
  expect(policy.observe('bad', false)).toBe('normal');
  expect(policy.observe('bad', false)).toBe('reduced');
});
