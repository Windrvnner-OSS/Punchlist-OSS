import { createInterface } from 'node:readline';

export function messages(stream, send) {
  const queued = new Map();
  const waiting = new Map();
  return {
    receive({ kind, value }) {
      const match = waiting.get(kind)?.shift();
      if (match) match(value);
      else {
        if (!queued.has(kind)) queued.set(kind, []);
        queued.get(kind).push(value);
      }
    },
    next(kind) {
      const queue = queued.get(kind);
      if (queue?.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => {
        if (!waiting.has(kind)) waiting.set(kind, []);
        waiting.get(kind).push(resolve);
      });
    },
    send: (kind, value) => send({ kind, value }),
    stream,
  };
}

export function socketMessages(socket) {
  const channel = messages(socket, (message) => socket.write(JSON.stringify(message) + '\n'));
  // #1739: A force-killed peer resets the connection on Windows; 'close' already reports the end.
  socket.on('error', () => undefined);
  const lines = createInterface({ input: socket });
  // readline re-emits its input's errors on itself, so it needs the same quiet handler
  lines.on('error', () => undefined);
  lines.on('line', (line) => channel.receive(JSON.parse(line)));
  return channel;
}

