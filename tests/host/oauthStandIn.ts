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
