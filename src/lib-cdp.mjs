const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function loopbackUrl(value, protocol = 'http:') {
  const url = new URL(value);
  if (url.protocol !== protocol || !localHosts.has(url.hostname) || url.username || url.password) {
    throw Error('开发客户端连接必须使用本机地址');
  }
  return url;
}

export function connectSocket(url, onEvent, signal) {
  loopbackUrl(url, 'ws:');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let sequence = 0;
    let closed = false;
    function close(error = Error('CDP 连接已关闭')) {
      if (closed) return;
      closed = true;
      for (const call of pending.values()) call.reject(error);
      pending.clear();
      reject(error);
      if (socket.readyState < WebSocket.CLOSING) socket.close();
      signal.removeEventListener('abort', aborted);
    }
    const aborted = () => close(signal.reason);
    signal.addEventListener('abort', aborted, {once:true});
    socket.addEventListener('error', () => close(Error('CDP WebSocket 连接失败')));
    socket.addEventListener('close', () => close());
    socket.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.method && !msg.id) { onEvent(msg.method, msg.params ?? {}); return; }
      const call = pending.get(msg.id);
      if (!call) return;
      pending.delete(msg.id);
      if (msg.error) call.reject(Error(msg.error.message)); else call.resolve(msg.result);
    });
    socket.addEventListener('open', () => {
      // The connection deadline applies to opening, individual sends have their own budgets.
      signal.removeEventListener('abort', aborted);
      resolve({
        close,
        send(method, params = {}, {signal:callSignal,timeoutMs=12000} = {}) {
          callSignal?.throwIfAborted();
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(Error('CDP 连接已断开'));
          const id = ++sequence;
          return new Promise((ok, fail) => {
            const timeout = setTimeout(() => cancel(Error(method + ' 等待 CDP 超时')), timeoutMs);
            const onAbort = () => cancel(callSignal.reason);
            function cancel(error) { pending.delete(id); settle(fail, error); }
            function settle(callback, value) {
              clearTimeout(timeout);
              callSignal?.removeEventListener('abort', onAbort);
              callback(value);
            }
            callSignal?.addEventListener('abort', onAbort, {once:true});
            pending.set(id, {resolve:v=>settle(ok,v),reject:e=>settle(fail,e)});
            try { socket.send(JSON.stringify({id,method,params})); } catch (e) { cancel(e); }
          });
        }
      });
    }, {once:true});
  });
}

export async function evaluate(client, expression, {awaitPromise=false,timeoutMs=5000}={}) {
  const result = await client.send('Runtime.evaluate', {expression, awaitPromise,returnByValue:true,timeout:timeoutMs});
  if (result.exceptionDetails) throw Error(result.exceptionDetails.text || '渲染端表达式执行异常');
  return result.result?.value;
}
