// 只连接当前服务器的固定路径。会话随首帧发送，不写入 URL、日志或子协议。
export function connectChatStream(origin, token, groupId, progress, receive) {
  const url = new URL('/api/chat/stream', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  let timer = setTimeout(lost, 8000);
  let closed = false;

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  }

  function lost() {
    if (closed) return;
    stop();
    receive(null);
  }

  socket.onopen = () => {
    socket.send(JSON.stringify({ token, groupId, membershipId: progress.membershipId, syncCursor: progress.syncCursor }));
  };
  socket.onmessage = event => {
    clearTimeout(timer);
    timer = setTimeout(lost, 35_000);
    let page;
    try { page = JSON.parse(event.data); }
    catch { lost(); return; }
    if (!page || !Array.isArray(page.messages) || page.membershipId !== progress.membershipId
        || !Number.isSafeInteger(page.fromSequence) || !Number.isSafeInteger(page.syncCursor)) {
      lost();
      return;
    }
    receive(page);
    if (!closed && socket.readyState === WebSocket.OPEN) socket.send('ack');
  };
  socket.onerror = socket.onclose = lost;
  return stop;
}
