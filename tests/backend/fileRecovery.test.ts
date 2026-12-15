import { describe, it, expect, afterEach } from 'vitest';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { withFileRecovery, isFileMissing } from '../../src/backend/fileRecovery';
import { northStandIn } from './northStandIn';
import { Mem } from './reviewKit';
import { inJobFiles, noteIssued } from '../../src/backend/issuedFiles';
import { errorText } from '../../src/domain/result';
import { curable } from '../../src/backend/retry';
import { checklistRun } from '../../src/backend/checklistRunState';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const TIERS = { fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough' };
const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const doc = (n: number) => ({
  docId: id(n), name: `Doc ${n}.pdf`, read: () => new TextEncoder().encode(`%PDF-1.7 ${n}`),
  source: { from: { dealId: 'd1' }, docId: id(n) },
});
/** what can be read again now: the documents by id; a document not listed is gone from its folder */
const readable = new Map<string, ReturnType<typeof doc>>();
let close: (() => Promise<void>) | undefined;
const notes: ErrorNote[] = [];
installErrorNotes((note) => notes.push(note));
afterEach(async () => { await close?.(); close = undefined; notes.length = 0; });

async function setUp() {
  const north = await northStandIn({
    answer: (_b, files) => `read ${files.map((f) => f.filename).join(',')}`, keepsConversationFiles: true,
  });
  close = north.close;
  const raw = northService({
    address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS,
    sleep: async () => {}, pollMs: 1,
  });
  const keeper = new StoreKeeper(raw, new Mem(), { recheckMs: 0 });
  readable.clear();
  for (const n of [1, 2, 3]) readable.set(id(n), doc(n));
  keeper.reread = async ({ docId }) => {
    const found = readable.get(docId);
    if (!found) throw new Error('the folder is gone');
    return found;
  };
  return { north, raw, keeper, svc: withFileRecovery(raw, keeper) };
}
const lose = (north: Awaited<ReturnType<typeof setUp>>['north'], fileId: string) => north.files.delete(fileId);

describe('a file North no longer holds is uploaded again', () => {
  it('complete: repeats once with the new id', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    expect(await svc.complete({ model: 'fast', prompt: 'q', files: [old] })).toContain(id(1));
    expect(north.chats).toHaveLength(1);   // the refused call is not recorded
    expect(north.chats[0].file_ids).not.toEqual([old]);
  }));

  it('converse: repeats on the same conversation', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const next = await svc.converse!({ model: 'fast', prompt: 'q', files: [old], conversation: first.conversation });
    expect(next.text).toContain(id(1));
    expect(north.chats[1].conversation).toEqual({ id: first.conversation });
  }));

  it('a later turn with no files that finds a file lost ends the conversation', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const first = await svc.converse!({ model: 'fast', prompt: 'hi', files: [old] });
    lose(north, old);
    const error = await svc.converse!({ model: 'fast', prompt: 'and?', conversation: first.conversation })
      .catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'gone' });                      // the caller carries on in a new conversation
    expect(errorText(error)).toContain('FILE_NOT_FOUND');
    expect(north.files.size).toBe(1);                                   // and the file is in the store again
    // the new conversation sends the document again, by the id it held: that is put back from the store's list
    const fresh = await svc.converse!({ model: 'fast', prompt: 'and?', files: [old] });
    expect(fresh.text).toContain(id(1));
    expect(north.files.size).toBe(1);
  }));

  it('a later turn with no files that is refused 404 ends the conversation even if this job holds no file', () =>
    inJobFiles(async () => {
      const { north, svc } = await setUp();
      const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
      north.faults.push({ path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'A file of an earlier job' });
      const error = await svc.converse!({ model: 'fast', prompt: 'and?', conversation: first.conversation })
        .catch((e: Error) => e);
      expect(error).toMatchObject({ code: 'gone' });
      expect(errorText(error)).toContain('A file of an earlier job');
    }));

  it('a turn that sends a live file while an earlier one is lost ends the conversation', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: lost, [id(2)]: live } = await keeper.ensure([doc(1), doc(2)]);
    const first = await svc.converse!({ model: 'fast', prompt: 'hi', files: [lost] });
    lose(north, lost);
    const next = { model: 'fast', prompt: 'and?', files: [live], conversation: first.conversation };
    const error = await svc.converse!(next).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'gone' });
    expect(north.files.size).toBe(2);                                   // the lost file is in the store again
  }));

  it('a document this job was given that cannot be read does not stop a conversation from ending', () =>
    inJobFiles(async () => {
      const { north, keeper, svc } = await setUp();
      const { [id(2)]: other } = await keeper.ensure([doc(2)]);
      const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
      lose(north, other);
      readable.delete(id(2));
      north.faults.push({ path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'A file is gone.' });
      const error = await svc.converse!({ model: 'fast', prompt: 'and?', conversation: first.conversation })
        .catch((e: Error) => e);
      expect(error).toMatchObject({ code: 'gone' });
      expect(notes.some(({ text }) => text.includes('the folder is gone'))).toBe(true);   // the read failure is kept
    }));

  it('a conversation that holds an earlier lost file is put right when the repeat is refused', () =>
    inJobFiles(async () => {
      const { north, keeper, svc } = await setUp();
      const { [id(1)]: earlier, [id(2)]: current } = await keeper.ensure([doc(1), doc(2)]);
      const first = await svc.converse!({ model: 'fast', prompt: 'hi', files: [earlier] });
      lose(north, earlier);
      lose(north, current);
      const turn = { model: 'fast', prompt: 'and?', files: [current], conversation: first.conversation };
      const error = await svc.converse!(turn).catch((e: Error) => e);
      expect(error).toMatchObject({ code: 'gone' });
      expect(north.files.size).toBe(2);                                 // the earlier document is in the store again
    }));

  it('the refusal that ended a conversation is kept in the log', () => inJobFiles(async () => {
    const { north, svc } = await setUp();
    const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
    north.faults.push({ path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'A file is gone.' });
    await svc.converse!({ model: 'fast', prompt: 'and?', conversation: first.conversation }).catch((e: Error) => e);
    expect(notes.some(({ what, text }) => what.includes('ended a conversation') && text.includes('A file is gone.')))
      .toBe(true);
  }));

  it('a turn that sends a live file and is refused for a missing agent is not taken for a lost file', () =>
    inJobFiles(async () => {
      const { north, keeper, svc } = await setUp();
      const { [id(1)]: live } = await keeper.ensure([doc(1)]);
      const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
      north.faults.push({ path: '/v1/chat', status: 404, code: 'AGENT_NOT_FOUND', message: 'No such agent.' });
      const turn = { model: 'fast', prompt: 'and?', files: [live], conversation: first.conversation };
      const error = await svc.converse!(turn).catch((e: Error) => e);
      expect(error).toMatchObject({ status: 404, providerCode: 'AGENT_NOT_FOUND' });
      expect(error).not.toMatchObject({ code: 'gone' });
      expect(north.files.size).toBe(1);                                   // nothing was uploaded again
    }));

  it('a call with no files and no conversation raises its refusal', () => inJobFiles(async () => {
    const { north, svc } = await setUp();
    north.faults.push({ path: '/v1/chat', status: 404, code: 'SOMETHING_ELSE', message: 'Not a file.' });
    const error = await svc.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    expect(error).toMatchObject({ status: 404, providerCode: 'SOMETHING_ELSE' });
  }));

  it('a later call that still holds the old id is recovered without another upload', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    await svc.complete({ model: 'fast', prompt: 'a', files: [old] });
    const stored = north.files.size;
    await svc.complete({ model: 'fast', prompt: 'b', files: [old] });
    expect(north.files.size).toBe(stored);
  }));

  it('a file with no remembered document raises North\'s own error', () => inJobFiles(async () => {
    const { north, raw, svc } = await setUp();
    const old = await raw.upload({ name: `${id(1)}__Doc.pdf`, bytes: new TextEncoder().encode('x') });
    lose(north, old);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .rejects.toMatchObject({ status: 404, northCode: 'FILE_NOT_FOUND' });
  }));

  it('a document that cannot be read raises that error with North\'s answer in it', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    readable.delete(id(1));
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(errorText(error)).toContain('the folder is gone');
    expect(errorText(error)).toContain('FILE_NOT_FOUND');                    // what North had said is kept
    expect(curable(error)).toBe(false);                                      // the doomed call is not sent again
    expect(north.chats).toHaveLength(0);
  }));

  it('a call that fails again raises its own last error and keeps the first refusal', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    north.faults.push(
      { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'First refusal.' },
      { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'Second refusal.' },
    );
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ status: 404, providerCode: 'FILE_NOT_FOUND' });
    expect(errorText(error)).toContain('Second refusal.');
    expect(notes.some(({ what, text }) => what.startsWith('the refusal before') && text.includes('First refusal.')))
      .toBe(true);
  }));

  it('a conversation that still refuses the repeat for a file is ended, as the service no longer has it', () =>
    inJobFiles(async () => {
      const { north, keeper, svc } = await setUp();
      const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
      const { [id(1)]: old } = await keeper.ensure([doc(1)]);
      lose(north, old);
      north.faults.push(
        { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'First refusal.' },
        { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'It holds a file that is gone.' },
      );
      const error = await svc.converse!({ model: 'fast', prompt: 'q', files: [old], conversation: first.conversation })
        .catch((e: Error) => e);
      expect(error).toMatchObject({ code: 'gone' });
      expect(errorText(error)).toContain('It holds a file that is gone.');
    }));

  it('a local read error of a source does not take the place of the service\'s refusal', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    keeper.restore = async () => {
      throw Object.assign(new Error('no such file'), { code: 'ENOENT', syscall: 'open' });
    };
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ status: 404 });
    expect(error).not.toHaveProperty('code', 'ENOENT');
  });

  it('a round stopped after the files were put back keeps the refusal that led there', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const stop = { keep() {}, refusal: undefined as Error | undefined };
    const restore = keeper.restore.bind(keeper);
    keeper.restore = async (...a) => {
      const restored = await restore(...a);
      stop.refusal = new Error('Round stopped.');
      return restored;
    };
    const error = await checklistRun.run(stop, () => svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .catch((e: Error) => e);
    expect(error).toBe(stop.refusal);
    const note = notes.find(({ what }) => what.startsWith('the refusal before a stopped round'));
    expect(note?.what).toContain('fast');
  }));

  it('a round stopped while a file is read again raises the stop, with the refusal kept', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const stop = { keep() {}, refusal: undefined as Error | undefined };
    const reread = keeper.reread!;
    keeper.reread = async (record) => {
      stop.refusal = new Error('Round stopped.');
      return reread(record);
    };
    const error = await checklistRun.run(stop, () => svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .catch((e: Error) => e);
    expect(error).toBe(stop.refusal);
    expect(notes.some(({ what }) => what.startsWith('the refusal before a stopped round'))).toBe(true);
  }));

  it('a round stopped while the second source of a file is read raises the stop', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    noteIssued(old, id(1), [{ from: { dealId: 'd2' }, docId: id(1) }]);
    lose(north, old);
    const stop = { keep() {}, refusal: undefined as Error | undefined };
    const reread = keeper.reread!;
    keeper.reread = async (record) => {
      if ('dealId' in record.from && record.from.dealId === 'd1') throw new Error('the folder is gone');
      stop.refusal = new Error('Round stopped.');
      return reread(record);
    };
    const error = await checklistRun.run(stop, () => svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .catch((e: Error) => e);
    expect(error).toBe(stop.refusal);
    expect(notes.some(({ text }) => text.includes('the folder is gone'))).toBe(true);   // the earlier failure is kept
  }));

  it('the call keeps its own ids; a later call holding them is put back with no upload', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const files = [old];
    await svc.complete({ model: 'fast', prompt: 'a', files });
    expect(files).toEqual([old]);                       // every holder of the old id keeps one id, none is half changed
    const stored = north.files.size;
    await svc.complete({ model: 'fast', prompt: 'b', files });
    expect(north.files.size).toBe(stored);
    expect(north.chats).toHaveLength(2);
  }));

  it('a checklist round stopped while the file was put back is not asked again', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const stop = { keep() {}, refusal: undefined as Error | undefined };
    const restore = keeper.restore.bind(keeper);
    keeper.restore = async (...a) => {
      const restored = await restore(...a);
      stop.refusal = new Error('Round stopped.');
      return restored;
    };
    const error = await checklistRun.run(stop, () => svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .catch((e: Error) => e);
    expect(error).toBe(stop.refusal);
    expect(north.chats).toHaveLength(0);
  }));

  it('an outage while the file is put back is classified as the outage, with the refusal beside it', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    keeper.restore = async () => { throw Object.assign(new Error('Service unreachable.'), { code: 'unreachable' }); };
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(error).not.toHaveProperty('status', 404);
    expect(errorText(error)).toContain('Service unreachable.');
    expect(errorText(error)).toContain('FILE_NOT_FOUND');
  });

  it('several failures while the files are put back are classified by the one that names the outage', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    keeper.restore = async () => {
      throw new AggregateError(
        [new Error('Folder is gone.'), Object.assign(new Error('Service unreachable.'), { code: 'unreachable' })],
        'Several lost files could not be uploaded again',
      );
    };
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(error).not.toHaveProperty('status', 404);
  });

  it('an outage nested inside several failures of several files still classifies the result', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const outage = Object.assign(new Error('Service unreachable.'), { code: 'unreachable' });
    keeper.restore = async () => {
      throw new AggregateError([
        new AggregateError([new Error('No source.'), outage], 'No source of the file could be read again'),
        new Error('Folder is gone.'),
      ], 'Several lost files could not be uploaded again');
    };
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
  });

  it('a refusal that was put right is noted with the model id', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    await svc.complete({ model: 'model-fast', prompt: 'q', files: [old] });
    const note = notes.find(({ what }) => what.startsWith('a file the service lost was uploaded again'));
    expect(note?.what).toContain('model-fast');
  }));

  it('repeats only once: a second miss is raised', () => inJobFiles(async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const miss = { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'File gone.' };
    north.faults.push(miss, miss, miss);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [old] })).rejects.toMatchObject({ status: 404 });
    expect(north.faults).toHaveLength(1);
  }));

  it('leaves calls without files and a lost conversation alone', () => inJobFiles(async () => {
    const { svc } = await setUp();
    await expect(svc.converse!({ model: 'fast', prompt: 'q', conversation: 'conv_lost' }))
      .rejects.toMatchObject({ code: 'gone' });
  }));
});

describe('a lost file the keeper holds no document for', () => {
  it('is not repeated when nothing could be put back', () => inJobFiles(async () => {
    const { north, raw } = await setUp();
    const stored = await raw.upload({ name: 'transcript.txt', bytes: new TextEncoder().encode('t'), transcript: true });
    north.files.delete(stored);
    const keeper = { restore: async () => new Map<string, string>() };
    const svc = withFileRecovery(raw, keeper);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [stored] }))
      .rejects.toMatchObject({ status: 404, northCode: 'FILE_NOT_FOUND' });
    expect(north.chats).toHaveLength(0);
  }));
});

describe('isFileMissing', () => {
  it('is a 404 other than a conversation North does not have', () => {
    expect(isFileMissing({ status: 404, providerCode: 'FILE_NOT_FOUND' })).toBe(true);
    expect(isFileMissing({ status: 404 })).toBe(true);
    expect(isFileMissing({ status: 404, code: 'gone' })).toBe(false);
    expect(isFileMissing({ status: 404, providerCode: 'AGENT_NOT_FOUND' })).toBe(false);   // the published example
    expect(isFileMissing({ status: 400, providerCode: 'FILE_NOT_READY' })).toBe(false);
    expect(isFileMissing(new Error('x'))).toBe(false);
  });
});
