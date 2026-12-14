const { Readable } = require('node:stream');

const { fileUploads } = require('./chat-pacing.mjs');

const UPLOAD_IDLE_MS = 60_000;

// 分块发送让文件读取跟随网络写入，避免代理提前读完整份文件后把慢上传判作停滞。
function uploadChatFile(net, session, url, { method, headers, body, signal, redirect, credentials }) {
  signal.throwIfAborted();
  if (!body) throw new Error('缺少上传内容。');
  return new Promise((resolve, reject) => {
    const request = net.request({ url, method, session, headers, redirect, credentials });
    request.chunkedEncoding = true;
    const source = Readable.fromWeb(fileUploads.stream(body, signal));
    let reply;
    let finished = false;
    const timer = setTimeout(() => {
      const detail = '文件上传长时间没有进展，请检查网络后重试。';
      stop(new Error(detail), true);
    }, UPLOAD_IDLE_MS);

    const cancel = () => stop(signal.reason);
    function cleanup() {
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      source.destroy();
    }
    function stop(error, timedOut = false) {
      if (finished) return;
      cleanup();
      if (reply) reply.destroy(error);
      else if (timedOut) resolve(Response.json({ detail: error.message }, { status: 504 }));
      else reject(error);
      request.abort();
    }

    signal.addEventListener('abort', cancel, { once: true });
    source.on('error', stop);
    request.on('error', stop);
    request.once('response', response => {
      if (finished) { response.destroy(); return; }
      reply = response;
      timer.refresh();
      response.once('end', cleanup);
      response.once('close', cleanup);
      response.once('error', cleanup);
      response.once('aborted', () => response.destroy(new Error('文件上传响应中断。')));
      // 上传只返回消息或错误 JSON，不透传压缩响应的长度。
      const status = response.statusCode;
      const empty = status === 204 || status === 205 || status === 304;
      const result = new Response(empty ? null : Readable.toWeb(response), {
        status, headers: { 'Content-Type': response.headers['content-type'] || 'application/json' },
      });
      if (empty) response.resume();
      resolve(result);
    });
    source.on('data', chunk => { if (chunk.length) timer.refresh(); });
    source.pipe(request);
  });
}

module.exports = { uploadChatFile };
