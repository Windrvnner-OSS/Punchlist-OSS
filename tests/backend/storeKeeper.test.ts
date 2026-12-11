// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { StoreKeeper, storeName, fromStoreName } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { recordUploadLoss, type SourceLossLedger } from '../../src/backend/checklistLosses';
import type { Folder } from '../../src/backend/logRepository';
import { MissingSourceRead } from '../../src/backend/presence';
import { deferred } from '../fixtures/deferred';

class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; } size(n: string) { const t = this.files.get(n); return t == null ? -1 : Buffer.byteLength(t); }
  read(n: string) { return this.files.get(n) ?? null; } append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); } write(n: string, t: string) { this.files.set(n, t); }
}
const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const doc = (n: number) => ({ docId: id(n), name: `Document ${n}.pdf`, read: () => new TextEncoder().encode(`contents of ${n}`) });
function setup(limit = 3, svc = new StandInService(), local = new Mem()) { let t = 0; const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, t++)).toISOString(); return { svc, local, keeper: new StoreKeeper(svc, local, { limit, clock, recheckMs: 0 }) }; }
const inStore = async (svc: StandInService) => (await svc.list()).map((f) => fromStoreName(f.name)?.docId ?? f.name).sort();

describe('the file store is kept within its limit', () => {
  it('persists one store snapshot for a mixed ensure, including progress before an error', async () => {
    const { svc, local, keeper } = setup();
    await keeper.ensure([doc(1), doc(2)]);
    const write = vi.spyOn(local, 'write');
    const broken = { ...doc(4), read: () => { throw new Error('locked'); } };
    await expect(keeper.ensure([doc(1), doc(3), broken])).rejects.toThrow('locked');
    expect(write).toHaveBeenCalledTimes(1);
    const restarted = new StoreKeeper(svc, local);
    expect(restarted.loaded().sort()).toEqual([id(1), id(3)]);
    await restarted.ensure([doc(3)]);
    expect(svc.uploads).toBe(3);
    write.mockClear();
    await keeper.ensure([]);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not lose uploaded IDs when one file in a group is rejected', async () => {
    const { svc, local, keeper } = setup();
    const upload = svc.upload.bind(svc);
    svc.upload = async (file) => {
      if (file.name.startsWith(id(2))) throw Object.assign(new Error('Provider refused PDF'), { status: 422 });
      return upload(file);
    };
    const sent = vi.fn();
    const write = vi.spyOn(local, 'write');
    const ids = await keeper.ensure([doc(1), { ...doc(2), sent }, doc(3)], () => {});
    expect(Object.keys(ids)).toEqual([id(1), id(3)]);
    expect(sent).toHaveBeenCalledExactlyOnceWith({ ok: false, error: 'Provider refused PDF' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(new StoreKeeper(svc, local).loaded()).toEqual([id(1), id(3)]);
  });

  it('rechecks cached presence after another group member uploads', async () => {
    const { local, keeper } = setup();
    await keeper.ensure([doc(1)]);
    let present = true;
    const cached = {
      ...doc(1),
      confirm: async () => ({ present: present ? [id(1)] : [], missing: [] }),
    };
    const incoming = { ...doc(2), sent: () => { present = false; } };
    const write = vi.spyOn(local, 'write');
    const ids = await keeper.ensure([cached, incoming]);
    expect(Object.keys(ids)).toEqual([id(2)]);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('uses the shared control-file limit when constructed without an override', async () => {
    vi.resetModules();
    vi.doMock('../../src/control', async (original) => {
      const actual = await original<typeof import('../../src/control')>();
      return { ...actual, control: { ...actual.control, limits: { ...actual.control.limits, storedFiles: 10 } } };
    });
    try {
      const { StoreKeeper: ConfiguredKeeper } = await import('../../src/backend/storeKeeper');
      const service = new StandInService();
      const keeper = new ConfiguredKeeper(service, new Mem());
      await keeper.ensure(Array.from({ length: 10 }, (_, index) => doc(index + 1)));
      await keeper.ensure([doc(11)]);
      expect(service.files.size).toBe(10);
      expect(service.removed).toHaveLength(1);
    } finally {
      vi.doUnmock('../../src/control');
      vi.resetModules();
    }
  });

  it('a document is uploaded once, under a name that carries its id, and found there afterwards', async () => {
    const { svc, keeper } = setup();
    const first = await keeper.ensure([doc(1), doc(2)]); const again = await keeper.ensure([doc(1)]);
    expect(svc.uploads).toBe(2); expect(again[id(1)]).toBe(first[id(1)]);
    expect((await svc.list()).map((f) => f.name)).toEqual([storeName(id(1), 'Document 1.pdf'), storeName(id(2), 'Document 2.pdf')]);
    expect(keeper.loaded().sort()).toEqual([id(1), id(2)]); expect(fromStoreName('Somebody else’s notes.pdf')).toBeNull();
  });

  it('retains the first upload while awaiting the second and persists both together', async () => {
    const { svc, local, keeper } = setup();
    const secondRead = deferred<void>();
    const release = deferred<void>();
    const second = doc(2);
    const run = keeper.ensure([doc(1), {
      ...second,
      async read() {
        secondRead.resolve();
        await release.promise;
        return second.read();
      },
    }]);
    try {
      await secondRead.promise;
      expect(svc.uploads).toBe(1);
      expect(keeper.loaded()).toEqual([id(1)]);
      expect(local.read('store.json')).toBeNull();
    } finally {
      release.resolve();
      await run;
    }
    expect(JSON.parse(local.read('store.json')!)[id(1)]).toMatchObject({
      fileId: expect.any(String), usedAt: '2026-11-10T09:00:02.000Z',
    });
    expect(new StoreKeeper(svc, local).loaded()).toEqual([id(1), id(2)]);
  });

  it('remembers successful uploads when a later upload in the batch fails', async () => {
    const { svc, local, keeper } = setup();
    const refusal = new Error('The second document was refused');
    const upload = svc.upload.bind(svc);
    vi.spyOn(svc, 'upload').mockImplementation((file) =>
      file.name.endsWith('Document 2.pdf') ? Promise.reject(refusal) : upload(file));

    await expect(keeper.ensure([doc(1), doc(2)])).rejects.toBe(refusal);
    expect(new StoreKeeper(svc, local).loaded()).toEqual([id(1)]);
  });

  it('when room is needed, the document used longest ago goes, and using a document counts', async () => {
    const limit = 2100;
    const { svc, keeper } = setup(limit);
    const initial = Array.from({ length: limit }, (_, index) => doc(index + 1));
    const saved = await keeper.ensure(initial);
    expect(await inStore(svc)).toEqual(initial.map(({ docId }) => docId));
    const touched = await keeper.ensure([doc(1)]);
    expect(touched[id(1)]).toBe(saved[id(1)]);
    await keeper.ensure([doc(2101), doc(2102), doc(2103)]);
    const fromFive = Array.from({ length: 2099 }, (_, index) => id(index + 5));
    expect(await inStore(svc)).toEqual([id(1), ...fromFive]);
    expect(svc.removed).toEqual([saved[id(2)], saved[id(3)], saved[id(4)]]);
    expect(svc.uploads).toBe(2103);

    const reloaded = await keeper.ensure([doc(2)]);
    expect(reloaded[id(2)]).not.toBe(saved[id(2)]);
    expect(await inStore(svc)).toEqual([id(1), id(2), ...fromFive.slice(1)]);
    expect(svc.removed).toEqual([saved[id(2)], saved[id(3)], saved[id(4)], saved[id(5)]]);
    expect(svc.uploads).toBe(2104);
  });

  it('the store never holds more than the limit, however many documents pass through', async () => {
    const { svc, keeper } = setup(5); let most = 0;
    for (let n = 1; n <= 40; n++) { await keeper.ensure([doc(n), doc(Math.max(1, n - 1))]); most = Math.max(most, svc.files.size); }
    expect(most).toBe(5); expect(svc.files.size).toBe(5);
  });

  it('files this app did not upload are never removed and do not count toward the limit', async () => {
    const { svc, keeper } = setup(3); const theirs = await svc.upload({ name: 'Somebody else’s notes.pdf', bytes: new Uint8Array([1]) });
    await keeper.ensure([doc(1), doc(2)]); await keeper.ensure([doc(3)]);
    expect(svc.files.has(theirs)).toBe(true); expect(await inStore(svc)).toEqual(['Somebody else’s notes.pdf', id(1), id(2), id(3)].sort());
    await keeper.ensure([doc(4)]); expect(await inStore(svc)).toEqual(['Somebody else’s notes.pdf', id(2), id(3), id(4)].sort());
    await expect(keeper.ensure([doc(5), doc(6), doc(7), doc(8)])).rejects.toThrow(/4 documents cannot all be loaded at once: the store holds 3/);
    expect(svc.files.has(theirs)).toBe(true); expect(await inStore(svc)).toContain(id(4));         // and nothing was thrown away for a request that could not be met
  });

  it('a document another PC uploaded is recognized and not uploaded twice; with no record of its use here, ' +
    'it goes first', async () => {
    const svc = new StandInService(); const office = setup(3, svc), home = setup(3, svc);
    await office.keeper.ensure([doc(1), doc(2)]);
    await home.keeper.ensure([doc(2), doc(3)]); expect(svc.uploads).toBe(3);
    await home.keeper.ensure([doc(4)]); expect(await inStore(svc)).toEqual([id(2), id(3), id(4)]);
    await office.keeper.ensure([doc(1)]); expect(svc.uploads).toBe(5);         // the office finds 1 gone, and puts it back
    expect(svc.files.size).toBe(3);
  });

  it('two PCs that upload the same document at once end up keeping the same copy', async () => {
    const svc = new StandInService(); const a = await svc.upload({ name: storeName(id(1), 'Document 1.pdf'), bytes: new Uint8Array([1]) }); const b = await svc.upload({ name: storeName(id(1), 'Document 1.pdf'), bytes: new Uint8Array([1]) });
    const office = setup(3, svc), home = setup(3, svc); office.local.write('store.json', JSON.stringify({ [id(1)]: { fileId: b, usedAt: '2026-11-10T08:00:00.000Z' } }));
    const o = new StoreKeeper(svc, office.local, { limit: 3 }); const h = new StoreKeeper(svc, home.local, { limit: 3 }); home.local.write('store.json', JSON.stringify({ [id(1)]: { fileId: a, usedAt: '2026-11-10T08:00:00.000Z' } }));
    await o.trim(); await h.trim();
    expect([...svc.files.keys()]).toEqual([a]); expect((await o.ensure([doc(1)]))[id(1)]).toBe(a); expect(svc.uploads).toBe(2);
  });

  it('the check run every once in a while takes out whatever is over the limit', async () => {
    const svc = new StandInService(); const { keeper } = setup(3, svc);
    await keeper.ensure([doc(1), doc(2), doc(3)]);
    for (const n of [7, 8]) await svc.upload({ name: storeName(id(n), `Document ${n}.pdf`), bytes: new Uint8Array([n]) });      // another PC, with a higher limit or none
    expect(await keeper.trim()).toBe(2); expect(svc.files.size).toBe(3); expect(await inStore(svc)).toEqual([id(1), id(2), id(3)]);   // the ones with no record of use went first
    expect(await keeper.trim()).toBe(0);
  });

  it('between looks at the store, what this PC remembers is used: no call to the store for a document already there', async () => {
    const svc = new StandInService(); let lists = 0; const list = svc.list.bind(svc); svc.list = async () => { lists++; return list(); };
    const keeper = new StoreKeeper(svc, new Mem(), { limit: 3 });               // the default: look again after a minute
    await keeper.ensure([doc(1)]); await keeper.ensure([doc(1)]); await keeper.ensure([doc(1), doc(2)]);
    expect(lists).toBe(1); expect(svc.uploads).toBe(2);
  });

  it('two requests at once do not both take the last place', async () => {
    const { svc, keeper } = setup(3); await keeper.ensure([doc(1), doc(2)]);
    await Promise.all([keeper.ensure([doc(3)]), keeper.ensure([doc(4)]), keeper.ensure([doc(5)])]);
    expect(svc.files.size).toBe(3);
  });

  it('what was used when is remembered across a restart', async () => {
    const svc = new StandInService(), local = new Mem(); const first = setup(3, svc, local);
    await first.keeper.ensure([doc(1)]); await first.keeper.ensure([doc(2)]); await first.keeper.ensure([doc(3)]); await first.keeper.ensure([doc(1)]);
    const again = new StoreKeeper(svc, local, { limit: 3, clock: () => '2026-11-11T09:00:00.000Z' });
    expect(again.loaded().sort()).toEqual([id(1), id(2), id(3)]);
    await again.ensure([doc(4)]); expect(await inStore(svc)).toEqual([id(1), id(3), id(4)]);
  });
});

describe('what the service did with each document sent is reported for that document (#1661)', () => {
  const reports = () => {
    const seen: unknown[] = [];
    return { seen, sent: (outcome: unknown) => seen.push(outcome) };
  };
  const refusing = (message: string, extra: object) => {
    const svc = new StandInService();
    svc.upload = async () => { throw Object.assign(new Error(message), extra); };
    return svc;
  };
  const rejections: [string, object][] = [
    ['an HTTP 422 answer', { status: 422 }],
    ['an HTTP 400 answer', { status: 400 }],
    ['an HTTP 413 answer', { status: 413 }],
    ['a file the connector could not process', { code: 'rejected' }],
  ];

  it.each(rejections)('%s is reported with its exact text, and the failure is still thrown', async (_name, extra) => {
    const message = 'Provider could not read Document 1.pdf: file is damaged';
    const { keeper } = setup(3, refusing(message, extra));
    const { seen, sent } = reports();
    await expect(keeper.ensure([{ ...doc(1), sent }])).rejects.toThrow('file is damaged');
    expect(seen).toEqual([{ ok: false, error: message }]);
  });

  it.each([
    ['a service that cannot be reached', { code: 'unreachable' }],
    ['a rate limit', { status: 429 }],
    ['a sign-in refusal', { status: 401 }],
    ['a server error', { status: 503 }],
    ['a busy service that answered 400 and was retried until out of reach', { status: 400, code: 'unreachable' }],
    ['an error with no status', {}],
  ])('%s is not a rejection of the document', async (_name, extra) => {
    const { keeper } = setup(3, refusing('Provider said no', extra));
    const { seen, sent } = reports();
    await expect(keeper.ensure([{ ...doc(1), sent }])).rejects.toThrow('Provider said no');
    expect(seen).toEqual([]);
  });

  it('a file that cannot be opened here is not reported to the service side at all', async () => {
    const { keeper } = setup();
    const { seen, sent } = reports();
    const missing = { ...doc(1), sent, read: () => { throw new Error('EBUSY: file is locked'); } };
    await expect(keeper.ensure([missing])).rejects.toThrow('EBUSY');
    expect(seen).toEqual([]);
  });

  it('a document already in the store is reported as reused, so a stale rejection can end', async () => {
    const { keeper } = setup();
    await keeper.ensure([doc(1)]);
    const { seen, sent } = reports();
    await keeper.ensure([{ ...doc(1), sent }]);
    expect(seen).toEqual([{ ok: true, reused: true }]);
  });

  it('a document that is sent is reported as sent', async () => {
    const { keeper } = setup();
    const { seen, sent } = reports();
    await keeper.ensure([{ ...doc(1), sent }]);
    expect(seen).toEqual([{ ok: true }]);
  });
});

it.each(['read', 'sent', 'save'])('does not attribute local upload-path errors to the provider (%s)', async (stage) => {
  const { svc, keeper, local } = setup();
  const error = Object.assign(new Error('local failure'), { status: 415 });
  const fail = () => { throw error; };
  const onFailure = vi.fn();
  const failedSend = vi.fn();
  const first = {
    ...doc(1),
    ...(stage === 'read' ? { read: fail } : {}),
    sent: (outcome: { ok: boolean }) => {
      if (!outcome.ok) failedSend(outcome);
      if (outcome.ok && stage === 'sent') fail();
    },
  };
  const write = local.write.bind(local);
  if (stage === 'save') {
    local.write = (name, data) => {
      if (svc.uploads) fail();
      write(name, data);
    };
  }

  await expect(keeper.ensure([first, doc(2)], onFailure)).rejects.toBe(error);
  expect(onFailure).not.toHaveBeenCalled();
  expect(failedSend).not.toHaveBeenCalled();
  if (stage !== 'save') expect(await inStore(svc)).not.toContain(id(2));
});

it('does not continue an unreachable upload even with status 413', async () => {
  const { svc, keeper } = setup();
  const error = Object.assign(new Error('Service unreachable'), { code: 'unreachable', status: 413 });
  const upload = vi.spyOn(svc, 'upload').mockRejectedValueOnce(error);
  const sent = vi.fn();
  const onFailure = vi.fn();
  await expect(keeper.ensure([{ ...doc(1), sent }, doc(2)], onFailure)).rejects.toBe(error);
  expect(sent).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
  expect(upload).toHaveBeenCalledTimes(1);
});

it('skips a missing local read without reporting a failed upload', async () => {
  const { svc, keeper } = setup();
  const sent = vi.fn();
  const onFailure = vi.fn();
  const first = { ...doc(1), sent, read: () => { throw new MissingSourceRead('Document 1.pdf'); } };
  const uploaded = await keeper.ensure([first, doc(2)], onFailure);
  expect(Object.keys(uploaded)).toEqual([id(2)]);
  expect(await inStore(svc)).toEqual([id(2)]);
  expect(sent).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
});

it.each([null, Object.assign(new Error('Unexpected provider failure'), { status: 500 })])(
  'propagates unclassified provider rejection %s without continuing',
  async (error) => {
    const { svc, keeper } = setup();
    const upload = vi.spyOn(svc, 'upload').mockRejectedValueOnce(error);
    const sent = vi.fn();
    const onFailure = vi.fn();
    await expect(keeper.ensure([{ ...doc(1), sent }, doc(2)], onFailure)).rejects.toBe(error);
    expect(sent).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(1);
  },
);

it.each([{ status: 400 }, { status: 413 }, { status: 415 }, { status: 422 }, { code: 'rejected' }])(
  'continues only opted-in classified upload failures (%j)', async (classification) => {
    const { svc, keeper } = setup();
    const error = Object.assign(new Error('Document refused'), classification);
    vi.spyOn(svc, 'upload').mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    const sent = vi.fn();
    const first = { ...doc(1), sent };
    await expect(keeper.ensure([first, doc(2)])).rejects.toBe(error);
    expect(sent.mock.calls).toEqual([[{ ok: false, error: error.message }]]);
    sent.mockClear();
    const onFailure = vi.fn();
    const uploaded = await keeper.ensure([first, doc(2)], onFailure);
    expect(Object.keys(uploaded)).toEqual([id(2)]);
    expect(sent.mock.calls).toEqual([[{ ok: false, error: error.message }]]);
    expect(onFailure.mock.calls).toEqual([[first, error]]);
  },
);

it('propagates a failure callback error without invoking it again', async () => {
  const { svc, keeper } = setup();
  const refused = Object.assign(new Error('Document refused'), { status: 415 });
  const callbackError = Object.assign(new Error('Could not record failure'), { status: 415 });
  vi.spyOn(svc, 'upload').mockRejectedValueOnce(refused);
  const onFailure = vi.fn(() => { throw callbackError; });
  await expect(keeper.ensure([doc(1), doc(2)], onFailure)).rejects.toBe(callbackError);
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(svc.uploads).toBe(0);
});

it('continues after a single classified upload rejection', async () => {
  const { svc, keeper } = setup();
  const message = 'Could not read  pages\nInvalid format';
  const error = Object.assign(new Error(message), { status: 415, provider: 'stand-in', model: 'standard' });
  vi.spyOn(svc, 'upload').mockRejectedValueOnce(error);
  const sent = vi.fn();
  const onFailure = vi.fn();
  const result = await keeper.ensure([{ ...doc(1), sent }, doc(2)], onFailure);
  expect(Object.keys(result)).toEqual([id(2)]);
  expect(sent.mock.calls).toEqual([[{ ok: false, error: `stand-in (standard): ${message}` }]]);
  expect(onFailure).toHaveBeenCalledTimes(1);
  const captured = onFailure.mock.calls[0][1];
  expect(captured).toBe(error);
  expect(captured).toMatchObject({ provider: 'stand-in', model: 'standard', message });
});

it('reports a classified provider error record to the failed-send callback', async () => {
  const { svc, keeper } = setup();
  const error = { status: 415, detail: 'Could not read  pages\nInvalid format' };
  vi.spyOn(svc, 'upload').mockRejectedValueOnce(error);
  const sent = vi.fn();
  const onFailure = vi.fn();
  const result = await keeper.ensure([{ ...doc(1), sent }, doc(2)], onFailure, undefined, 'standard');
  expect(Object.keys(result)).toEqual([id(2)]);
  expect(sent.mock.calls).toEqual([[{ ok: false, error: expect.any(String) }]]);
  const rendered = sent.mock.calls[0][0].error;
  const prefix = 'claude (standard): ';
  expect(rendered).toContain(prefix);
  expect(JSON.parse(rendered.slice(prefix.length))).toMatchObject({
    status: 415, detail: 'Could not read  pages\nInvalid format',
  });
  expect(onFailure.mock.calls[0][1]).toBe(error);
});

it.each([false, true])('does not retry a queued rejection (with a healthy source: %s)', async (includeHealthy) => {
  const { svc, keeper } = setup();
  const started = deferred<void>();
  const rejectUpload = deferred<string>();
  const refusal = Object.assign(new Error('File could not be processed'), { status: 415 });
  const originalUpload = svc.upload.bind(svc);
  const upload = vi.spyOn(svc, 'upload').mockImplementation((file) => {
    if (fromStoreName(file.name)?.docId === id(2)) return originalUpload(file);
    started.resolve();
    return rejectUpload.promise;
  });
  const losses: SourceLossLedger = new Map();
  const rejectedDoc = doc(1);
  const record = ({ docId, name }: Pick<typeof rejectedDoc, 'docId' | 'name'>, reason: unknown) => {
    recordUploadLoss(losses, docId, { kind: 'upload', name, reason });
  };
  const excluded = (docId: string) => losses.has(docId);
  const first = keeper.ensure([rejectedDoc, rejectedDoc], record, excluded);
  await started.promise;
  const queued = keeper.ensure(includeHealthy ? [rejectedDoc, doc(2)] : [rejectedDoc], record, excluded);
  rejectUpload.reject(refusal);
  expect(await first).toEqual({});
  expect(await queued).toEqual(includeHealthy ? { [id(2)]: expect.any(String) } : {});
  expect(upload.mock.calls.map(([file]) => fromStoreName(file.name)?.docId))
    .toEqual(includeHealthy ? [id(1), id(2)] : [id(1)]);
  expect(losses.get(rejectedDoc.docId)).toEqual([{ kind: 'upload', name: rejectedDoc.name, reason: refusal }]);
});

it('encodes only changed entries when saving 2,000 uploads in separate batches', async () => {
  const svc = new StandInService();
  const local = new Mem();
  const keeper = new StoreKeeper(svc, local, { limit: 2_000 });
  const encode = JSON.stringify;
  let encoded = 0;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown) => {
    if (value && typeof value === 'object') {
      if ('fileId' in value) encoded++;
      else encoded += Object.keys(value).filter((key) => key.startsWith('doc_')).length;
    }
    return encode(value);
  });
  try {
    for (let first = 1; first <= 2_000; first += 20) {
      await keeper.ensure(Array.from({ length: 20 }, (_, index) => doc(first + index)));
    }
  } finally {
    spy.mockRestore();
  }
  expect(keeper.loaded()).toHaveLength(2_000);
  expect(Object.keys(JSON.parse(local.read('store.json')!))).toEqual(keeper.loaded());
  expect(encoded).toBeLessThanOrEqual(4_000);
});
