import { z } from 'zod';
import type { ViewChange, ViewEffect } from '../app/hostChanges';
import { failedWith, ok, unavailable } from '../domain/result';
import type { PrivateViewEvent, PrivateViewFrame } from '../shell/bridge';
import type { FolderRuntime } from './runtime';

const requestPayload = z.strictObject({
  action: z.enum(['attachView', 'detachView']),
  subscriptionId: z.string().min(1),
});

interface PrivatePeerOptions {
  active(): FolderRuntime | null;
  signal: AbortSignal;
  send(frame: PrivateViewFrame): Promise<void>;
  disconnect(): void;
}

function subscription(
  runtime: FolderRuntime, responseId: string, topic: string, options: PrivatePeerOptions, failed: () => void,
) {
  let closed = false;
  let sending = true;
  let pending: ViewChange | 'snapshot' | undefined;
  let events: ViewEffect[] = [];
  const attachment = runtime.attachView((change) => {
    if (closed) return;
    // #1739: A stalled send retains ordered effects and lets the next snapshot carry current records.
    pending = pending ? 'snapshot' : change;
    for (const event of change.events) events.push(event);
    if (sending) return;
    sending = true;
    queueMicrotask(() => { void drain(); });
  });

  async function drain() {
    try {
      sending = true;
      while (pending && !closed) {
        const payload: PrivateViewEvent = pending === 'snapshot'
          ? { kind: 'snapshot', snapshot: runtime.snapshot(), events }
          : { kind: 'change', change: pending };
        pending = undefined;
        events = [];
        await options.send({ kind: 'event', topic, payload });
      }
    } catch {
      if (!closed) failed();
    } finally {
      sending = false;
    }
  }

  async function start() {
    try {
      await options.send({ kind: 'response', id: responseId, payload: ok(attachment.snapshot) });
      await drain();
    } catch {
      if (!closed) failed();
    }
  }

  return {
    runtime,
    start,
    dispose() {
      closed = true;
      pending = undefined;
      events = [];
      attachment.dispose();
    },
  };
}

function attach(
  options: PrivatePeerOptions, subscriptions: Map<string, ReturnType<typeof subscription>>,
  id: string, subscriptionId: string, reply: (payload: unknown) => void, failed: () => void,
) {
  const runtime = options.active();
  if (!runtime) return reply(unavailable('No folder view is available.'));
  if (subscriptions.has(subscriptionId)) return reply(unavailable('The view subscription is already attached.'));
  try {
    const channel = subscription(runtime, id, subscriptionId, options, failed);
    subscriptions.set(subscriptionId, channel);
    void channel.start();
  } catch (error) {
    reply(failedWith('Could not attach the folder view', error));
  }
}


export function createPrivateViewPeer(options: PrivatePeerOptions) {
  const subscriptions = new Map<string, ReturnType<typeof subscription>>();
  const retired = new Set<string>();
  let closed = options.signal.aborted;
  const stop = () => {
    closed = true;
    options.signal.removeEventListener('abort', stop);
    for (const channel of subscriptions.values()) channel.dispose();
    subscriptions.clear();
    retired.clear();
  };
  if (!closed) options.signal.addEventListener('abort', stop, { once: true });

  function failed() {
    if (closed) return;
    stop();
    options.disconnect();
  }

  function send(frame: PrivateViewFrame) {
    void Promise.resolve().then(() => {
      if (!closed) return options.send(frame);
    }).catch(failed);
  }

  function detach(id: string) {
    subscriptions.get(id)?.dispose();
    subscriptions.delete(id);
  }

  function request(id: string, payload: unknown) {
    if (closed) return;
    const parsed = requestPayload.safeParse(payload);
    const reply = (payload: unknown) => send({ kind: 'response', id, payload });
    if (!parsed.success) return reply(unavailable('The private view request is invalid.'));
    const { action, subscriptionId } = parsed.data;
    if (action === 'detachView') {
      detach(subscriptionId);
      retired.delete(subscriptionId);
      return reply(ok(null));
    }
    attach(options, subscriptions, id, subscriptionId, reply, failed);
  }

  function runtimeChanged(runtime: FolderRuntime | null, settled = false) {
    for (const [topic, channel] of subscriptions) {
      if (channel.runtime === runtime) continue;
      detach(topic);
      retired.add(topic);
      if (!runtime) send({ kind: 'event', topic, payload: { kind: 'suspended' } });
    }
    if (!runtime && !settled) return;
    const kind = runtime ? 'invalidated' : 'unavailable';
    for (const topic of retired) send({ kind: 'event', topic, payload: { kind } });
    retired.clear();
  }

  return { request, runtimeChanged };
}
