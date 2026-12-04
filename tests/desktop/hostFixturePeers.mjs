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

// #1739: Correlate private replies and events independently of fixture control commands.
export function fixtureViewBridge(send) {
  const pending = new Map();
  const topics = new Map();
  const losses = new Set();
  let failed;
  let firstFrom;
  let attaches = 0;
  return {
    request(payload) {
      if (failed) return Promise.reject(failed);
      if (payload.action === 'attachView') attaches++;
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ kind: 'request', id, method: 'on', payload });
      });
    },
    receive(topic, listener) {
      topics.set(topic, listener);
      return () => topics.delete(topic);
    },
    onLoss(listener) {
      if (failed) listener(failed);
      else losses.add(listener);
      return () => losses.delete(listener);
    },
    frame(frame) {
      if (frame.kind === 'event') {
        if (frame.payload.kind === 'change') firstFrom ??= frame.payload.change.from;
        topics.get(frame.topic)?.(frame.payload);
      }
      if (frame.kind === 'response') {
        const reply = pending.get(frame.id);
        pending.delete(frame.id);
        reply?.resolve(frame.payload);
      }
    },
    firstChangeFrom: () => firstFrom,
    attachCount: () => attaches,
    lost(error) {
      if (failed) return;
      failed = error;
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
      for (const listener of losses) listener(error);
      losses.clear();
      topics.clear();
    },
  };
}
