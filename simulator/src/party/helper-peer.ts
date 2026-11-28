// A simulated device's connection to the helper (docs/PROTOCOL.md §6), over Node's built-in
// WebSocket client. Used for virtual DJs (session hosts) and simulated phones (speakers).

import { PROTOCOL_VERSION } from 'projx-node-helper/protocol';

type Message = Record<string, unknown> & { type: string };

export class HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
  }
}

export class HelperPeer {
  readonly peerId: string;
  readonly #socket: WebSocket;
  readonly #waiting = new Set<(message: Message) => boolean>();
  readonly #listeners = new Set<(message: Message) => void>();

  private constructor(socket: WebSocket, peerId: string) {
    this.#socket = socket;
    this.peerId = peerId;
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message: Message;
      try {
        message = JSON.parse(event.data) as Message;
      } catch {
        return;
      }
      for (const waiter of [...this.#waiting]) {
        if (waiter(message)) this.#waiting.delete(waiter);
      }
      for (const listener of this.#listeners) listener(message);
    });
    socket.addEventListener('close', () => {
      for (const listener of this.#listeners) listener({ type: 'socket.closed' });
    });
  }

  /**
   * Opens a connection and resolves after the helper's `welcome`. The wait allows for an embedded helper
   * busy planning a party of hundreds (the countryside's 400 members take about 5 s).
   */
  static connect(url: string, timeoutMs = 15_000): Promise<HelperPeer> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new HelperError('timeout', 'helper did not answer'));
      }, timeoutMs);
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new HelperError('unreachable', `cannot reach ${url}`));
      }, { once: true });
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(String(event.data)) as Message;
        if (message.type === 'welcome') {
          clearTimeout(timer);
          resolve(new HelperPeer(socket, String(message.peerId)));
        }
      }, { once: true });
    });
  }

  /** Subscribes to every message; returns the unsubscribe function. */
  onMessage(listener: (message: Message) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Sends `message` and resolves with the first reply of type `replyType`, or rejects on `error`. */
  request(message: Message, replyType: string, timeoutMs = 5_000): Promise<Message> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(waiter);
        reject(new HelperError('timeout', `no ${replyType} from the helper`));
      }, timeoutMs);
      const waiter = (reply: Message) => {
        if (reply.type === replyType) {
          clearTimeout(timer);
          resolve(reply);
          return true;
        }
        if (reply.type === 'error') {
          clearTimeout(timer);
          reject(new HelperError(String(reply.code), String(reply.message)));
          return true;
        }
        return false;
      };
      this.#waiting.add(waiter);
      this.#socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...message }));
    });
  }

  /** Sends a message without waiting for a reply. */
  send(message: Message): void {
    if (this.#socket.readyState === this.#socket.OPEN) {
      this.#socket.send(JSON.stringify({ v: PROTOCOL_VERSION, ...message }));
    }
  }

  close(): void {
    this.#socket.close();
  }
}
