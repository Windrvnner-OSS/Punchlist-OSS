import { Server } from 'node:http';
import { vi } from 'vitest';

/** Use the actual OAuth handler and callback without binding a native socket. */
export function standInForLoopback() {
  let server: Server;
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
    server = this;
    queueMicrotask(() => this.emit('listening'));
    return this;
  });
  vi.spyOn(Server.prototype, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 49152 });
  return () => server;
}

/** Route device sign-in replies without sockets and record when the provider receives each poll. */
export function standInForDevice(replies: Record<string, () => Response>) {
  const polls: number[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/token') polls.push(Date.now());
    const reply = replies[path];
    if (!reply) throw new Error(`Unexpected sign-in request to ${path}`);
    return reply();
  };
  return { fetch, polls };
}
