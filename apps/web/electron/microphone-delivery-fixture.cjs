const { EventEmitter } = require('node:events');
const { attachMicrophoneDelivery } = require('./microphone-delivery.cjs');

// 测试中保留真实的两端消息协议，只替换进程边界和命名管道。
function createDeliveryFixture(createPipeServer) {
  const child = new EventEmitter();
  child.pid = 1;
  const parent = new EventEmitter();
  child.postMessage = (data, ports) => parent.emit('message', { data, ports });
  parent.postMessage = data => child.emit('message', data);
  let server, socket;
  attachMicrophoneDelivery(parent, () => {
    server = createPipeServer();
    server.once('connection', connected => { socket = connected; });
    return server;
  });
  child.kill = () => {
    child.postMessage({ type: 'drain' });
    socket?.destroy();
    if (server.listening) server.close();
    child.emit('exit', 0);
  };
  return child;
}

module.exports = { createDeliveryFixture };
