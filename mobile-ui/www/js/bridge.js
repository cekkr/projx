// Web UI side of the native bridge. Contract: docs/BRIDGE.md.

export const BRIDGE_VERSION = 1;
export const DEFAULT_TIMEOUT_MS = 10_000;

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

/** Returns the `result` of a success envelope or throws the envelope's error as a BridgeError. */
export function unwrapResponse(response) {
  if (response !== null && typeof response === 'object') {
    if (response.ok === true && response.result !== null && typeof response.result === 'object') {
      return response.result;
    }
    if (response.ok === false && response.error && typeof response.error.code === 'string') {
      throw new BridgeError(response.error.code, String(response.error.message ?? ''));
    }
  }
  throw new BridgeError('invalid_response', 'Malformed bridge response');
}

/**
 * Detects the host environment and returns `{ platform, call(method, params) }`.
 * `call` resolves with the method result or rejects with a BridgeError.
 */
export function createBridge(env = globalThis, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const iosHandler = env.webkit?.messageHandlers?.projx;
  if (iosHandler) {
    return createIosBridge(iosHandler);
  }
  if (env.ProjXNative) {
    return createAndroidBridge(env.ProjXNative, timeoutMs);
  }
  return {
    platform: 'browser',
    async call() {
      throw new BridgeError('bridge_unavailable', 'Native bridge unavailable: running outside the projX app.');
    },
  };
}

function createIosBridge(handler) {
  return {
    platform: 'ios',
    async call(method, params = {}) {
      let response;
      try {
        response = await handler.postMessage({ method, params });
      } catch (error) {
        throw new BridgeError('invalid_response', String(error?.message ?? error));
      }
      return unwrapResponse(response);
    },
  };
}

function createAndroidBridge(port, timeoutMs) {
  let nextId = 1;
  const pending = new Map();

  port.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const entry = pending.get(message?.id);
    if (!entry) {
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    try {
      entry.resolve(unwrapResponse(message));
    } catch (error) {
      entry.reject(error);
    }
  };

  return {
    platform: 'android',
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new BridgeError('timeout', `No reply to ${method} within ${timeoutMs} ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        port.postMessage(JSON.stringify({ id, method, params }));
      });
    },
  };
}
