// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest';
import { StoreKeeper, type WantedDoc } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { MissingSourceRead } from '../../src/backend/presence';
import { checklistRun } from '../../src/backend/checklistRunState';
import { inJobFiles, noteIssued } from '../../src/backend/issuedFiles';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import type { SourceRecord } from '../../src/backend/sourceRecord';
import type { Folder } from '../../src/backend/logRepository';

class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(n: string) { const t = this.files.get(n); return t == null ? -1 : Buffer.byteLength(t); }
  read(n: string) { return this.files.get(n) ?? null; }
  append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); }
  write(n: string, t: string) { this.files.set(n, t); }
}
const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const source = (n: number, dealId = 'd1'): SourceRecord => ({ from: { dealId }, docId: id(n) });
const doc = (n: number, dealId = 'd1'): WantedDoc => ({
  docId: id(n), name: `Document ${n}.pdf`, source: source(n, dealId),
  read: () => new TextEncoder().encode(`contents ${n}`),
});
const notes: ErrorNote[] = [];
installErrorNotes((note) => notes.push(note));
afterEach(() => { notes.length = 0; });

/** `readable`: the documents that can be read again now, by deal and document; one missing is a moved folder */
function setup(limit = 3) {
  const svc = new StandInService();
  const keeper = new StoreKeeper(svc, new Mem(), { limit, recheckMs: 0 });
  const readable = new Map<string, WantedDoc>();
  keeper.reread = async (record) => {
    const from = record.from as { dealId: string };
    const found = readable.get(`${from.dealId}/${record.docId}`);
    if (!found) throw new MissingSourceRead(`${from.dealId} ${record.docId}`);
    return found;
  };
  for (const n of [1, 2, 3, 4]) {
    readable.set(`d1/${id(n)}`, doc(n));
    readable.set(`d2/${id(n)}`, doc(n, 'd2'));
  }
  return { svc, keeper, readable };
}

describe('a file the service lost is uploaded again from the source the job was given it with', () => {
  it('when this keeper itself rotated it out to make room for other documents', () => inJobFiles(async () => {
    const { svc, keeper } = setup(2);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    await keeper.ensure([doc(2)]);
    await keeper.ensure([doc(3)]);                            // takes document 1 out of the store
    expect(svc.removed).toContain(old);
    const restored = (await keeper.restore([old])).get(old)!;
    expect(svc.files.has(restored)).toBe(true);
    expect(svc.removed).not.toContain(restored);              // nothing was taken out to make room
  }));

  it('a file the service still lists whose source left the deal is not sent again with the others', () =>
    inJobFiles(async () => {
      const { svc, keeper } = setup(5);
      const { [id(1)]: lost, [id(2)]: listed } = await keeper.ensure([doc(1), doc(2)]);
      svc.files.delete(lost);
      keeper.present = async ({ docId }) => {
        if (docId === id(2)) throw new MissingSourceRead('Document 2.pdf');
      };
      await expect(keeper.restore([lost, listed])).rejects.toBeInstanceOf(MissingSourceRead);
    }));

  it('a copy another job uploaded is not reused when this job\'s source left the deal', () => inJobFiles(async () => {
    const { svc, keeper } = setup(5);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    await inJobFiles(() => keeper.ensure([doc(1, 'd2')]));       // another job puts the same document back
    keeper.present = async () => { throw new MissingSourceRead('Document 1.pdf'); };
    await expect(keeper.restore([old])).rejects.toBeInstanceOf(MissingSourceRead);
  }));

  it('the first failed check of a source is kept when another source of the file is present', () =>
    inJobFiles(async () => {
      const { keeper } = setup(5);
      const { [id(1)]: listed } = await keeper.ensure([doc(1)]);
      noteIssued(listed, id(1), [source(1, 'd2')]);
      keeper.present = async ({ from }) => {
        if ('dealId' in from && from.dealId === 'd1') throw new MissingSourceRead('Document 1.pdf');
      };
      await keeper.restore([listed]);
      expect(notes.some(({ what }) => what.includes('source of a file that is still listed'))).toBe(true);
    }));

  it('at the default limit, when other documents filled the store between two reads', () => inJobFiles(async () => {
    const { svc, keeper } = setup(500);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const others = Array.from({ length: 500 }, (_, n) => doc(n + 10));
    await keeper.ensure(others);                              // 500 more: document 1, the oldest, is rotated out
    expect(svc.files.has(old)).toBe(false);
    const removedBefore = svc.removed.length;
    const restored = (await keeper.restore([old])).get(old)!;
    expect(svc.files.has(restored)).toBe(true);
    expect(svc.files.size).toBe(501);                         // briefly over the limit; nothing taken out to make room
    expect(svc.removed.length).toBe(removedBefore);
  }));

  it('when a look found it gone before the call that holds it was answered', () => inJobFiles(async () => {
    const { svc, keeper } = setup(5);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    await keeper.ensure([doc(2)]);                            // looks at the store and forgets document 1
    expect(keeper.loaded()).not.toContain(id(1));
    expect(svc.files.has((await keeper.restore([old])).get(old)!)).toBe(true);
  }));

  it('when another PC uploaded a copy of the same name that is still processing', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const name = svc.files.get(old)!.name;
    svc.files.delete(old);
    const theirs = await svc.upload({ name, bytes: new Uint8Array([1]) });
    await keeper.ensure([doc(2)]);                            // takes their copy into the list
    const restored = (await keeper.restore([old])).get(old)!;
    expect(restored).not.toBe(theirs);
    expect(svc.files.has(restored)).toBe(true);
  }));

  it('when duplicate cleanup swapped in a peer copy whose id sorts first', () => inJobFiles(async () => {
    const { svc, keeper } = setup(20);
    for (let n = 0; n < 8; n++) await svc.upload({ name: `other ${n}.txt`, bytes: new Uint8Array([n]) });
    const { [id(1)]: mine } = await keeper.ensure([doc(1)]);
    expect(mine).toBe('file_9');
    const theirs = await svc.upload({ name: svc.files.get(mine)!.name, bytes: new Uint8Array([1]) });
    expect(theirs).toBe('file_10');                           // sorts before file_9
    await keeper.ensure([doc(2)]);                            // keeps the lower id and removes the other
    expect(svc.files.has(mine)).toBe(false);
    const restored = (await keeper.restore([mine])).get(mine)!;
    expect(restored).not.toBe(theirs);                        // the peer's copy may still be processing
    expect(svc.files.has(restored)).toBe(true);
  }));

  it('once for two calls of the job that hold the same lost id', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const first = (await keeper.restore([old])).get(old)!;
    expect((await keeper.restore([old])).get(old)).toBe(first);
    expect(svc.uploads).toBe(2);
  }));

  it('and a second job that was given the same copy can put the restored one back again', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: held } = await keeper.ensure([doc(1)]);            // this job is given the copy
    const first = await inJobFiles(async () => {                        // another job is given it too, and restores it
      await keeper.ensure([doc(1)]);
      svc.files.delete(held);
      return (await keeper.restore([held])).get(held)!;
    });
    expect((await keeper.restore([held])).get(held)).toBe(first);       // this job gets the copy the other restored
    svc.files.delete(first);
    const again = (await keeper.restore([first])).get(first)!;          // and can put that one back too
    expect(again).not.toBe(first);
  }));

  it('and not uploaded when the round was stopped while the file was read', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const stop = { keep() {}, refusal: undefined as Error | undefined };
    keeper.reread = async () => ({
      ...doc(1), read: () => { stop.refusal = new Error('Round stopped.'); return doc(1).read(); },
    });
    const uploads = svc.uploads;
    const error = await checklistRun.run(stop, () => keeper.restore([old])).catch((e: unknown) => e);
    expect(error).toBe(stop.refusal);
    expect(svc.uploads).toBe(uploads);
  }));

  it('and not by the replacement the store also lost', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const second = (await keeper.restore([old])).get(old)!;
    svc.files.delete(second);
    const third = (await keeper.restore([old])).get(old)!;
    expect(third).not.toBe(second);
    expect(svc.files.has(third)).toBe(true);
  }));

  it('with the source of the job that holds the id when two deals hold identical bytes', async () => {
    const { svc, keeper, readable } = setup();
    const first = await inJobFiles(() => keeper.ensure([doc(1, 'd1')]));
    const old = first[id(1)];
    readable.delete(`d2/${id(1)}`);                           // the other deal's folder is gone
    await inJobFiles(() => keeper.ensure([doc(1, 'd2')]));
    svc.files.delete(old);
    await inJobFiles(async () => {
      noteIssued(old, id(1), [source(1, 'd1')]);
      expect(svc.files.has((await keeper.restore([old])).get(old)!)).toBe(true);
    });
  });
});

describe('two ids of one document in one call', () => {
  it('are put back with one upload, whichever source is unavailable', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup(5);
    const { [id(1)]: first } = await keeper.ensure([doc(1, 'd1')]);
    svc.files.delete(first);
    await keeper.ensure([doc(2)]);                            // looks at the store and forgets document 1
    const { [id(1)]: second } = await keeper.ensure([doc(1, 'd2')]);
    svc.files.delete(second);
    readable.delete(`d1/${id(1)}`);                           // the first id's source is away, the second's is not
    const restored = await keeper.restore([first, second]);
    expect(restored.get(first)).toBe(restored.get(second));
    expect(svc.files.has(restored.get(first)!)).toBe(true);
    expect(svc.uploads).toBe(4);
  }));
});

describe('what the service says on the way', () => {
  it('names the model on a failure to upload again', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    svc.upload = async () => { throw Object.assign(new Error('Overloaded.'), { status: 503 }); };
    const error = await keeper.restore([old], 'model-fast').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 503, model: 'model-fast', message: 'Overloaded.' });
  }));
});

describe('what is not put back', () => {
  it('a file the job was not given', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await inJobFiles(() => keeper.ensure([doc(1)]));
    svc.files.delete(old);
    await inJobFiles(async () => expect((await keeper.restore([old])).size).toBe(0));
    expect((await keeper.restore([old])).size).toBe(0);       // no job at all
  });

  it('a file the store still lists, though another file of the call is lost', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const ids = await keeper.ensure([doc(1), doc(2)]);
    readable.delete(`d1/${id(1)}`);                           // the original of the listed file is away
    svc.files.delete(ids[id(2)]);
    const restored = await keeper.restore([ids[id(1)], ids[id(2)]]);
    expect(restored.has(ids[id(1)])).toBe(false);
    expect(svc.files.has(restored.get(ids[id(2)])!)).toBe(true);
  }));

  it('no file is taken out to make room', () => inJobFiles(async () => {
    const { svc, keeper } = setup(2);
    const ids = await keeper.ensure([doc(1), doc(2)]);
    svc.files.delete(ids[id(1)]);
    await keeper.restore([ids[id(1)]]);
    expect(svc.files.has(ids[id(2)])).toBe(true);
    expect(svc.removed).toEqual([]);
  }));
});

describe('a source that cannot be read', () => {
  it('still puts back the other lost files, and throws the failures together', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const ids = await keeper.ensure([doc(1), doc(2), doc(3)]);
    for (const n of [1, 2, 3]) svc.files.delete(ids[id(n)]);
    readable.delete(`d1/${id(1)}`);
    readable.delete(`d1/${id(2)}`);
    const error = await keeper.restore([ids[id(1)], ids[id(2)], ids[id(3)]]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect(keeper.loaded()).toContain(id(3));                 // the readable one was uploaded again
  }));

  it('keeps every failure when no source of one file can be read', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1, 'd1')]);
    noteIssued(old, id(1), [source(1, 'd2')]);
    readable.clear();
    svc.files.delete(old);
    const error = await keeper.restore([old]).catch((e: unknown) => e);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect(svc.uploads).toBe(1);
  }));

  it('is noted when a later source of the same file was uploaded', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1, 'd1')]);
    noteIssued(old, id(1), [source(1, 'd2')]);
    readable.delete(`d1/${id(1)}`);
    svc.files.delete(old);
    expect(svc.files.has((await keeper.restore([old])).get(old)!)).toBe(true);
    expect(notes.some(({ what }) => what === 'reading a source of a file again')).toBe(true);
  }));

  it('is not uploaded if it is another file than the one lost', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    readable.set(`d1/${id(1)}`, { ...doc(1), variant: 'a'.repeat(64) });
    svc.files.delete(old);
    await expect(keeper.restore([old])).rejects.toBeInstanceOf(MissingSourceRead);
  }));

  it('is not uploaded when the presence check says the file left this PC', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const confirm = async (ids: readonly string[]) => ({
      present: [], missing: ids.map((docId) => ({ docId, reason: 'gone' })),
    });
    readable.set(`d1/${id(1)}`, { ...doc(1), confirm });
    svc.files.delete(old);
    await expect(keeper.restore([old])).rejects.toThrow(/left this PC's copy|gone/);
    expect(svc.uploads).toBe(1);
  }));

  it('does not run the document callbacks again', () => inJobFiles(async () => {
    const { svc, keeper, readable } = setup();
    const sent = vi.fn();
    const check = vi.fn();
    const first = { ...doc(1), sent, check };
    readable.set(`d1/${id(1)}`, first);
    const { [id(1)]: old } = await keeper.ensure([first]);
    svc.files.delete(old);
    sent.mockClear();
    check.mockClear();
    await keeper.restore([old]);
    expect(sent).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  }));
});

describe('what a job is given', () => {
  it('is kept apart for jobs that run at the same time', async () => {
    const { svc, keeper } = setup(5);
    const lose = (n: number) => inJobFiles(async () => {
      const ids = await keeper.ensure([doc(n)]);
      svc.files.delete(ids[id(n)]);
      return keeper.restore([ids[id(1)] ?? ids[id(2)], 'file_x']);
    });
    const [one, two] = await Promise.all([lose(1), lose(2)]);
    expect([one.size, two.size]).toEqual([1, 1]);
  });

  it('is not saved: store.json holds only the file ids and when they were used', async () => {
    const local = new Mem();
    const keeper = new StoreKeeper(new StandInService(), local, { recheckMs: 0 });
    await inJobFiles(() => keeper.ensure([doc(1)]));
    expect(local.read('store.json')).not.toContain('sources');
    expect(local.files.size).toBe(1);
  });
});

describe('a copy another PC uploaded is used only once the service has processed it (#411)', () => {
  it('is waited for, then used', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const waited: string[] = [];
    svc.ready = async (fileId) => { waited.push(fileId); };
    const theirs = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    expect((await keeper.ensure([doc(1)]))[id(1)]).toBe(theirs);
    expect(waited).toEqual([theirs]);
    await keeper.ensure([doc(1)]);
    expect(waited).toEqual([theirs]);                        // asked about once: it was used since
  }));

  it('is not used while the service has not processed it: the file is uploaded again', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    svc.ready = async () => {
      throw Object.assign(new Error('The service could not read the file: still processing.'), { code: 'rejected' });
    };
    const theirs = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    const got = (await keeper.ensure([doc(1)]))[id(1)];
    expect(got).not.toBe(theirs);
    expect(svc.files.has(theirs)).toBe(false);               // it would win a later duplicate cleanup if left listed
    await keeper.ensure([doc(2)]);                            // a look: the document is still the one this PC uploaded
    expect((await keeper.ensure([doc(1)]))[id(1)]).toBe(got);
    expect(notes.some(({ text }) => text.includes('still processing'))).toBe(true);
  }));

  it('is left alone when the wait fails for another reason, and the call fails', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    svc.ready = async () => { throw new Error('The service was still processing the file.'); };
    const theirs = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    await expect(keeper.ensure([doc(1)])).rejects.toThrow('still processing');
    expect(svc.files.has(theirs)).toBe(true);
  }));

  it('is forgotten and uploaded again when the service no longer has it', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const theirs = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    await keeper.ensure([doc(2)]);                            // takes their copy into the list without using it
    keeper['recheckMs'] = 60_000;                              // the next call goes by that list
    svc.files.delete(theirs);
    svc.ready = async () => { throw Object.assign(new Error('No such file.'), { status: 404 }); };
    const got = (await keeper.ensure([doc(1)]))[id(1)];
    expect(got).not.toBe(theirs);
    expect(svc.files.has(got)).toBe(true);
  }));

  it('settles every wait before the next call of the keeper starts', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const a = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    const b = await svc.upload({ name: keeper['uploadName'](doc(2)), bytes: new Uint8Array([2]) });
    let release = () => {};
    const slow = new Promise<void>((resolve) => { release = resolve; });
    let settled = false;
    svc.ready = async (fileId) => {
      if (fileId === a) throw new Error('lookup failed');
      await slow;
      settled = true;
    };
    let ended = false;
    const first = keeper.ensure([doc(1), doc(2)]).catch((e: unknown) => e).finally(() => { ended = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ended).toBe(false);                                // the failed wait is not reported while the other runs
    release();
    expect(await first).toMatchObject({ message: 'lookup failed' });
    expect(settled).toBe(true);
    expect(svc.files.has(b)).toBe(true);
  }));

  it('duplicate cleanup does not wait for a peer copy; only the call that sends it does', () =>
    inJobFiles(async () => {
      const { svc, keeper } = setup(20);
      for (let n = 0; n < 8; n++) await svc.upload({ name: `other ${n}.txt`, bytes: new Uint8Array([n]) });
      const { [id(1)]: mine } = await keeper.ensure([doc(1)]);        // file_9
      const theirs = await svc.upload({ name: svc.files.get(mine)!.name, bytes: new Uint8Array([1]) });  // file_10
      const waited: string[] = [];
      svc.ready = async (fileId) => { waited.push(fileId); };
      await keeper.ensure([doc(2)]);                                  // a look keeps the lower id
      expect(waited).toEqual([]);                                     // nothing waited for a copy it does not send
      expect((await keeper.ensure([doc(1)]))[id(1)]).toBe(theirs);
      expect(waited).toEqual([theirs]);                               // the call that sends it waits
    }));

  it('a peer copy that duplicate cleanup swapped in is waited for before it is used', () => inJobFiles(async () => {
    const { svc, keeper } = setup(20);
    for (let n = 0; n < 8; n++) await svc.upload({ name: `other ${n}.txt`, bytes: new Uint8Array([n]) });
    const { [id(1)]: mine } = await keeper.ensure([doc(1)]);          // file_9
    const theirs = await svc.upload({ name: svc.files.get(mine)!.name, bytes: new Uint8Array([1]) });  // file_10
    const waited: string[] = [];
    svc.ready = async (fileId) => { waited.push(fileId); };
    await keeper.ensure([doc(2)]);                                    // a look keeps the lower id
    const got = (await keeper.ensure([doc(1)]))[id(1)];
    expect(waited).toContain(got);
    expect(got).toBe(svc.files.has(mine) ? mine : theirs);
  }));

  it('a peer copy adopted while room is made is waited for too, and one the service rejected is replaced', () =>
    inJobFiles(async () => {
      const { svc, keeper } = setup(2);
      await keeper.ensure([doc(2)]);
      await keeper.ensure([doc(3)]);                                  // the store is full
      keeper['recheckMs'] = 60_000;
      const theirs = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
      svc.ready = async () => { throw Object.assign(new Error('Could not read the file.'), { code: 'rejected' }); };
      const got = (await keeper.ensure([doc(1)]))[id(1)];
      expect(got).not.toBe(theirs);
      expect(svc.files.has(theirs)).toBe(false);
    }));

  it('every failed wait is kept in the log, and a copy the service lost is noted', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const a = await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    await svc.upload({ name: keeper['uploadName'](doc(2)), bytes: new Uint8Array([2]) });
    svc.ready = async (fileId) => {
      if (fileId === a) throw new Error('first lookup failed');
      throw new Error('second lookup failed');
    };
    await expect(keeper.ensure([doc(1), doc(2)])).rejects.toThrow('first lookup failed');
    expect(notes.some(({ text }) => text.includes('second lookup failed'))).toBe(true);
  }));

  it('is not asked about for a document this call will not send', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    await svc.upload({ name: keeper['uploadName'](doc(1)), bytes: new Uint8Array([1]) });
    const waited: string[] = [];
    svc.ready = async (fileId) => { waited.push(fileId); throw new Error('lookup failed'); };
    const missing = [{ docId: id(1), reason: 'Left this PC.' }];
    const gone = { ...doc(1), confirm: async () => ({ present: [], missing }) };
    const ids = await keeper.ensure([gone, doc(2)], undefined, undefined, undefined, () => {});
    expect(ids[id(1)]).toBeUndefined();
    expect(ids[id(2)]).toBeDefined();
    expect(waited).toEqual([]);
  }));

  it('is not asked about for a file this keeper uploaded', () => inJobFiles(async () => {
    const { svc, keeper } = setup();
    const waited: string[] = [];
    svc.ready = async (fileId) => { waited.push(fileId); };
    await keeper.ensure([doc(1)]);
    await keeper.ensure([doc(1)]);
    expect(waited).toEqual([]);
  }));
});
