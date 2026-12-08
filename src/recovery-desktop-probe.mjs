// This function is serialized into the isolated renderer with Runtime.evaluate.
export function installRecoverySseProbe(scopeOrigin, workspaceId, probeKey) {
  if (window[probeKey]) return false;
  const expectedOrigin = new URL(scopeOrigin).origin;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(expectedOrigin).hostname)) return false;

  const nativeFetch = window.fetch;
  const base = "/workspace/" + encodeURIComponent(workspaceId) + "/mobilecoder";
  const candidates = new Set([base + "/event", base + "/global/event"]);
  const streams = [];
  const controllers = new Map();
  let gate;

  function openGate() {
    if (!gate) return;
    const held = gate;
    gate = undefined;
    held.record.gateReleasedAt = Date.now();
    clearTimeout(held.timer);
    held.release();
  }

  function releaseOnAbort(signal) {
    if (!gate || !signal) return gate?.promise;
    const held = gate;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      held.promise.then(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      });
    });
  }

  function monitorBody(response, record) {
    const reader = response.body.getReader();
    const end = (termination) => {
      if (record.endedAt) return;
      record.endedAt = Date.now();
      record.termination = termination;
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            end("eof");
            controller.close();
            return;
          }
          record.chunks++;
          controller.enqueue(chunk.value);
        } catch (error) {
          end(error.name || "read-error");
          controller.error(error);
        }
      },
      cancel(reason) {
        end("cancelled");
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  async function wrapped(input, init) {
    const request = input instanceof Request ? input : undefined;
    let url;
    try {
      url = new URL(request?.url ?? String(input), location.href);
    } catch {
      return nativeFetch.call(window, input, init);
    }
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (method !== "GET" || url.origin !== expectedOrigin || !candidates.has(url.pathname)) {
      return nativeFetch.call(window, input, init);
    }

    const controller = new AbortController();
    const outerSignal = init?.signal ?? request?.signal;
    const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
    const record = { index: streams.length, path: url.pathname, seenAt: Date.now(), chunks: 0 };
    streams.push(record);
    controllers.set(record.index, controller);
    try {
      await releaseOnAbort(signal);
      signal.throwIfAborted();
      record.openedAt = Date.now();
      const response = await nativeFetch.call(window, input, { ...init, signal });
      record.httpStatus = response.status;
      if (!response.ok || !response.body || !/^text\/event-stream/i.test(response.headers.get("content-type") || "")) {
        record.endedAt = Date.now();
        return response;
      }
      record.handshakeAt = Date.now();
      return monitorBody(response, record);
    } catch (error) {
      record.endedAt = Date.now();
      record.termination = error.name || "fetch-error";
      throw error;
    }
  }

  window.fetch = wrapped;
  window[probeKey] = {
    streams,
    cut(index) {
      const current = streams[index];
      const controller = controllers.get(index);
      if (!current?.handshakeAt || current.endedAt || current.cutAt || !controller) return null;
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      gate = { promise, release, record: current, timer: setTimeout(openGate, 6500) };
      current.cutAt = Date.now();
      controller.abort();
      return current;
    },
    release: openGate,
    restore() {
      openGate();
      if (window.fetch === wrapped) window.fetch = nativeFetch;
      delete window[probeKey];
    },
  };
  return true;
}
