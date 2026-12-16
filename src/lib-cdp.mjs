import {cleanText} from './storage.mjs';

const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

const connectionLost = message => Object.assign(Error(message), {code:'CDP_CONNECTION_LOST'});

export function isCdpUnavailable(error) {
  return error?.code === 'CDP_TIMEOUT' || error?.code === 'CDP_CONNECTION_LOST';
}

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
    function close(error = connectionLost('CDP 连接已关闭')) {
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
    socket.addEventListener('error', () => close(connectionLost('CDP WebSocket 连接失败')));
    socket.addEventListener('close', () => close());
    socket.addEventListener('message', event => {
      if (closed) return;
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
        get healthy() { return !closed && socket.readyState === WebSocket.OPEN; },
        send(method, params = {}, {signal:callSignal,timeoutMs=12000} = {}) {
          callSignal?.throwIfAborted();
          if (closed || socket.readyState !== WebSocket.OPEN) return Promise.reject(connectionLost('CDP 连接已断开'));
          const id = ++sequence;
          return new Promise((ok, fail) => {
            const timeout = setTimeout(() => cancel(Object.assign(Error(method + ' 等待 CDP 超时'), {
              name:'TimeoutError', code:'CDP_TIMEOUT', method
            })), timeoutMs);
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

function formatCdpException(exceptionDetails) {
  const {exception, text} = exceptionDetails ?? {};
  const rawDesc = typeof exception?.description === 'string' ? exception.description.split(/\r?\n/,1)[0] : '';
  const isGenericObject = !rawDesc || rawDesc === 'Object' || /^\[object \w+\]$/.test(rawDesc);
  if (isGenericObject && Array.isArray(exception?.preview?.properties) && exception.preview.properties.length) {
    const summary = exception.preview.properties
      .filter(p=>['code','causeCode','message','diagnosticMessage','name'].includes(p.name))
      .map(p => `${p.name}: ${p.value ?? p.type ?? ''}`)
      .join(', ');
    if (summary) return `{${summary}}`;
  }
  if (!isGenericObject) return rawDesc;
  if (typeof exception?.value === 'string' && exception.value.trim()) return exception.value;
  return rawDesc || text || '渲染端表达式执行异常';
}

export async function evaluate(client, expression, {awaitPromise=false,timeoutMs=5000,signal}={}) {
  const result = await client.send('Runtime.evaluate', {expression, awaitPromise,returnByValue:true,generatePreview:true,timeout:timeoutMs}, {timeoutMs,signal});
  if (result.exceptionDetails) {
    throw Object.assign(Error(cleanText(formatCdpException(result.exceptionDetails)).slice(0,300)), {code:'CDP_EVALUATION_ERROR'});
  }
  return result.result?.value;
}

export async function evaluateReadOnly(client, expression, options) {
  try { return await evaluate(client, expression, options); }
  catch (error) {
    options?.signal?.throwIfAborted();
    if (!isCdpUnavailable(error)) throw error;
    const recovered = await client.recoverReadOnly?.(error, options?.signal);
    options?.signal?.throwIfAborted();
    if (!recovered && error.code !== 'CDP_TIMEOUT') throw error;
    return evaluate(client, expression, options);
  }
}
