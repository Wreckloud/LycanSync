const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { saveChatDownload } = require('./chat-download.cjs');
const { createChatVideoClipboard } = require('./chat-clipboard.cjs');

test('保存聊天文件时校验完整字节，失败或取消保留原文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-download-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const target = join(directory, '诊断.json');
  const original = Buffer.from('previous file');
  await writeFile(target, original);
  const chunks = [Buffer.alloc(64 * 1024, 65), Buffer.from([0, 255, 4])];
  const expected = Buffer.concat(chunks);
  const response = () => new Response(Readable.toWeb(Readable.from(chunks)));
  for (const size of [expected.length + 1, expected.length - 1]) {
    await assert.rejects(saveChatDownload(target, response(), size, new AbortController().signal, () => {}), /完整下载/);
    assert.deepEqual(await readFile(target), original);
    assert.deepEqual(await readdir(directory), ['诊断.json']);
  }
  const controller = new AbortController();
  await assert.rejects(saveChatDownload(target, response(), expected.length, controller.signal, () => controller.abort()), { name: 'AbortError' });
  assert.deepEqual(await readFile(target), original);
  const progress = [];
  await saveChatDownload(target, response(), expected.length, new AbortController().signal, bytes => progress.push(bytes));
  assert.equal(progress.at(-1), expected.length);
  assert.deepEqual(await readFile(target), expected);
  assert.deepEqual(await readdir(directory), ['诊断.json']);
});

test('视频副本只在完整下载后可复制，清理过期副本保留其他文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-clipboard-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const clipboard = createChatVideoClipboard(directory);
  const signal = new AbortController().signal;
  const bytes = Buffer.from([1, 2, 3]);
  const filename = '分享.webm';
  let received = 0;
  const progress = bytes => { received = bytes; };
  const commit = async () => {
    const [folder] = await readdir(directory);
    assert.deepEqual(await readFile(join(directory, folder, filename)), bytes);
  };
  await assert.rejects(clipboard.copy(filename, new Response(bytes), bytes.length + 1, signal, commit, progress), /完整下载/);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(clipboard.copy(filename, new Response(bytes), bytes.length, signal, async () => { throw Error('clipboard busy'); }, progress), /clipboard busy/);
  assert.deepEqual(await readdir(directory), []);
  received = 0;
  await clipboard.copy(filename, new Response(bytes), bytes.length, signal, commit, progress);
  assert.equal(received, bytes.length);
  const [recent] = await readdir(directory);
  const expired = 'video-' + (Date.now() - 25 * 60 * 60_000) + '-ABC123';
  await mkdir(join(directory, expired));
  await mkdir(join(directory, 'keep'));
  await clipboard.clean();
  assert.deepEqual((await readdir(directory)).sort(), ['keep', recent].sort());
});
