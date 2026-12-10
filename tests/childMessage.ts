import { EventEmitter, on } from 'node:events';
import { whenSettled } from '../src/domain/errors';
import { type ChildSpec, startChild } from './processChild';

/** Observe IPC from launch, so a reply cannot overtake its test's next read. */
export function startChildChannel(spec: ChildSpec, noMessage: string) {
  const events = new EventEmitter();
  const messages = on(events, 'message', { close: ['closed'] });
  const child = startChild({ ...spec, onMessage: (message) => events.emit('message', message) });
  void whenSettled(child.result).then(() => events.emit('closed'));
  async function receive(): Promise<unknown> {
    const message = await messages.next();
    if (!message.done) return message.value[0];
    const { code, signal, stderr } = await child.result;
    throw new Error(`${noMessage}: ${code ?? signal}${stderr ? '\n' + stderr : ''}`);
  }
  return { child, receive };
}

export function startChildAwaitingMessage(spec: ChildSpec, noMessage: string) {
  const { child, receive } = startChildChannel(spec, noMessage);
  return { child, message: receive() };
}
