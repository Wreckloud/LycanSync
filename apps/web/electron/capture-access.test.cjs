const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCaptureAccess } = require('./capture-access.cjs');

function fixture(confirmTemporaryAccess) {
  const pending = [];
  const access = createCaptureAccess({ executablePath: 'C:\\Program Files\\LycanSync\\host.exe', platform: 'win32',
    confirmTemporaryAccess,
    runFile: (path, args, options, done) => pending.push({ path, args, options, done }) });
  return { access, pending };
}

test('授权状态来自系统，拒绝缺失或伪造的成功状态', async () => {
  const { access, pending } = fixture();
  const status = access.status();
  assert.deepEqual(pending[0].args, ['--capture-access', 'status']);
  pending.shift().done(null, '{"enabled":false,"available":true}');
  assert.deepEqual(await status, { enabled: false, available: true });
  const invalid = access.status();
  pending.shift().done(null, '{}');
  await assert.rejects(invalid, /captureAccessStatusInvalid/);
});

test('需要 UAC 时先解释，只有继续授权才启动交互命令', async () => {
  for (const decision of ['allow', 'skip', 'stop']) {
    const controller = new AbortController();
    let answer;
    const { access, pending } = fixture(signal => new Promise(resolve => {
      assert.equal(signal, controller.signal);
      answer = resolve;
    }));
    const preparing = access.prepare(controller.signal);
    const outcome = decision === 'allow' ? preparing : assert.rejects(preparing, /captureAccessCancelled/);
    const silent = pending.shift();
    assert.deepEqual(silent.args, ['--capture-access', 'prepare']);
    silent.done({ code: 3 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 0);
    if (decision === 'stop') controller.abort();
    answer(decision !== 'skip');
    await new Promise(resolve => setImmediate(resolve));
    if (decision === 'allow') {
      const interactive = pending.shift();
      assert.deepEqual(interactive.args, ['--capture-access', 'prepare-interactive']);
      interactive.done(null, '');
    }
    await outcome;
    assert.equal(pending.length, 0);
  }
});

test('同一次临时授权合并请求，取消不缓存为授权成功', async () => {
  const { access, pending } = fixture();
  const first = access.prepare(), second = access.prepare();
  assert.equal(first, second); assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].args, ['--capture-access', 'prepare']);
  pending.shift().done({ code: 1223 });
  await assert.rejects(first, /captureAccessCancelled/);
  const retry = access.prepare();
  assert.equal(pending.length, 1); pending.shift().done(null, ''); await retry;
});

test('设置变更必须再次查询确认，操作期间不启动另一次授权', async () => {
  const { access, pending } = fixture();
  const enabling = access.setEnabled(true);
  await assert.rejects(access.prepare(), /captureAccessBusy/);
  await assert.rejects(access.setEnabled(false), /captureAccessBusy/);
  assert.deepEqual(pending[0].args, ['--capture-access', 'enable']);
  pending.shift().done(null, '');
  await new Promise(resolve => setImmediate(resolve));
  pending.shift().done(null, '{"enabled":false,"available":true}');
  await assert.rejects(enabling, /captureAccessChangeUnconfirmed/);
});

test('非 Windows 和非法程序路径不启动系统操作', async () => {
  for (const options of [{ platform: 'linux', executablePath: 'C:\\host.exe' }, { platform: 'win32', executablePath: 'host.exe' }]) {
    const access = createCaptureAccess({ ...options, runFile: () => assert.fail('unexpected launch') });
    await assert.rejects(access.prepare(), /captureAccessUnavailable/);
  }
});
