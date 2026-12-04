import { expect } from 'vitest';
import type { ViewSnapshot } from '../../src/app/hostChanges';
import { saveSharedFolder } from '../../src/desktop/host';
import { resultValue } from '../../src/domain/result';
import { connectLocal } from '../../src/host/localSocket';
import { installIdentity, ownershipEndpoint } from '../../src/host/ownership';
import { handshake, readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import { connectHostView } from '../../src/shell/hostBridge';
import type { PrivateViewEvent, PrivateViewFrame } from '../../src/shell/bridge';
import { fixtureCall, processHost, type fixture } from './hostLifecycleHarness';
// @ts-expect-error The fixture framing is shared with the standalone caller.
import { fixtureViewBridge } from './hostFixturePeers.mjs';

type Host = Awaited<ReturnType<typeof processHost>>;

export function callerView(host: Host) {
  async function request(kind: string, value?: unknown) {
    const id = crypto.randomUUID();
    host.ipc.send('command', { id, kind, value });
    return host.ipc.next(id);
  }
  return {
    attach: async () => await request('echo attach') as ViewSnapshot,
    revision: async (value: number) => await request('echo revision', value) as ViewSnapshot,
    epoch: async (value: string) => await request('echo epoch', value) as ViewSnapshot,
    delete: async (input: unknown) => resultValue(await request('delete', input)) as { opId: string },
    notices: () => request('echo notices'),
    effects: () => request('echo effects'),
    firstChangeFrom: () => request('echo first from'),
    identities: async (id: string) => await request('echo identities', id) as number,
    edit: async (input: unknown) => resultValue(await request('edit', input)),
  };
}

// #1739: A busy sender can carry the deletion in either a delta or a coalesced snapshot.
function missesDeletedRow(event: PrivateViewEvent, id: string): boolean {
  if (event.kind === 'snapshot') return !!event.snapshot.view.buckets.tombstones[id];
  return event.kind === 'change' && !!event.change.buckets.questions?.deletes.includes(id);
}

export function socketView(host: Host) {
  let snapshot: ViewSnapshot | undefined;
  let droppedQuestion: string | undefined;
  const waiters = new Set<{ check(): void; reject(error: unknown): void }>();
  let failure: unknown;
  const bridge = fixtureViewBridge((request: unknown) => host.control.send('echo request', request));
  let closed = false;
  const lost = () => {
    closed = true;
    bridge.lost(new Error('Fixture TCP peer closed.'));
  };
  void host.eof.then(lost);
  void host.control.next('echo lost').then(lost);
  void (async () => {
    while (!closed) {
      const frame = await host.control.next('echo frame') as PrivateViewFrame;
      if (droppedQuestion && frame.kind === 'event' && missesDeletedRow(frame.payload, droppedQuestion)) {
        droppedQuestion = undefined;
        continue;
      }
      bridge.frame(frame);
    }
  })();
  const client = connectHostView(bridge, {
    changed(replica) {
      snapshot = replica.snapshot;
      for (const waiter of waiters) waiter.check();
    },
    effect: () => {},
    failed(error) {
      failure = error;
      for (const waiter of waiters) waiter.reject(error);
      waiters.clear();
    },
  });
  function waitFor(matches: (snapshot: ViewSnapshot) => boolean): Promise<ViewSnapshot> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const waiter = {
        reject,
        check() {
          if (!snapshot || !matches(snapshot)) return;
          waiters.delete(waiter);
          resolve(snapshot);
        },
      };
      waiters.add(waiter);
      waiter.check();
    });
  }
  return {
    revision: (at: number) => waitFor((snapshot) => snapshot.revision >= at),
    epoch: (epoch: string) => waitFor((snapshot) => snapshot.epoch === epoch),
    get: () => client.get()?.snapshot,
    close: client.close,
    attachCount: bridge.attachCount,
    dropDelete: (id: string) => { droppedQuestion = id; },
  };
}

export async function expectPublicRefusal(options: ReturnType<typeof fixture>) {
  const peer = await connectLocal(await ownershipEndpoint(options.install));
  try {
    const frames = readFrames(peer);
    const hello = await handshake(peer, frames, {
      kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(options.install), epoch: null,
    });
    await writeFrame(peer, {
      kind: 'request', id: 'outside', method: 'on', payload: { action: 'attachView', subscriptionId: 'valid' },
    });
    expect((await frames.next()).value).toMatchObject({
      kind: 'response', id: 'outside', payload: { ok: false, error: { reason: 'unavailable' } },
    });
    return hello.epoch;
  } finally {
    peer.destroy();
  }
}

export async function reopenPortfolio(options: ReturnType<typeof fixture>, dealId: string, durable: ViewSnapshot) {
  saveSharedFolder(options.install.places().localPath, options.folder);
  const restarted = await processHost(options);
  try {
    await fixtureCall(restarted, 'load', dealId);
    for (const questionId of Object.keys(durable.view.buckets.audit)) {
      await fixtureCall(restarted, 'audit', questionId);
    }
    const caller = callerView(restarted);
    const attached = await caller.attach();
    const authority = await fixtureCall(restarted, 'host view') as ViewSnapshot;
    expect(attached).toEqual(authority);
    expect(attached.epoch).not.toBe(durable.epoch);
    for (const bucket of ['questions', 'findings', 'audit', 'ops', 'conflicts', 'threads'] as const) {
      expect(attached.view.buckets[bucket]).toEqual(durable.view.buckets[bucket]);
    }
    expect(await caller.effects()).toEqual([]);
    expect(await caller.notices()).toEqual([]);
  } finally {
    await restarted.close();
  }
}
