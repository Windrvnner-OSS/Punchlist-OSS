// @vitest-environment node
import { pendingReadback } from './pendingReadback';
import fs from 'node:fs';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { expect, it, vi } from 'vitest';
import { documentJournal } from '../../src/backend/documentJournal';
import { JournalAttachments } from '../../src/backend/journalAttachment';
import { sha256 } from '../../src/domain/sha256';
import { wordIndex } from '../../src/backend/wordIndex';
import { FA, folder, idOf, indexAll, pc, pdf, put, room, tmp, val } from './docsKit';
import { journalFiles } from './journalFixtures';
import { holdSharedStage } from './sharedFolderAdapterKit';
import { control } from '../../src/control';
import { errorText } from '../../src/domain/result';

it('materializes a recovered Home attachment beside conflicting bytes, then sends the exact file', async () => {
  const root = tmp();
  const original = pdf('original attachment');
  const conflict = pdf('different attachment');
  const scope = 'me_0123456789abcdef';
  const docId = idOf(original);
  const office = pc(root, 'office');
  const read = office.shared.readPublishedBytes;
  office.shared.readPublishedBytes = (name) => name.startsWith('journal.') ? null : read(name);
  const attached = await office.docs.attach(scope, { name: 'Agreement.pdf', bytes: original });
  expect(attached).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'saveNotConfirmed' } });

  const name = path.join(root, 'shared', 'attachments', scope, 'office', `${docId}.pdf`);
  expect(fs.existsSync(name)).toBe(false);
  put(root, path.relative(root, name), conflict);
  const reopened = pc(root, 'office');
  expect(reopened.docs.records(scope).map(({ docId }) => docId)).toEqual([docId]);
  const [wanted] = await reopened.docs.wanted(scope, [docId]);
  expect(Buffer.from(await wanted.read())).toEqual(Buffer.from(original));
  expect(fs.readFileSync(name)).toEqual(Buffer.from(conflict));
  expect(journalFiles(reopened.shared, scope)).toHaveLength(1);

  const peer = pc(root, 'peer');
  expect(val(await peer.docs.readDocumentFile(scope, { docId, doc: 'Agreement.pdf' })).path).not.toBe(name);
});

it('recovers exact attachment bytes without encoding them as a recovery string', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const bytes = Buffer.concat([Buffer.from(pdf('Signed agreement')), Buffer.alloc(8 * 1024 * 1024, 0xa5)]);
  const bufferToString = Buffer.prototype.toString;
  const encode = vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (
    this: Buffer, ...args: unknown[]
  ) {
    const [encoding, start, end] = args as Parameters<Buffer['toString']>;
    // Model the runtime's string limit without imposing any limit in production.
    if (encoding === 'base64' && this.length >= bytes.length) {
      throw new RangeError('Cannot create a string longer than the test limit');
    }
    return bufferToString.call(this, encoding, start, end);
  });
  try {
    const gate = pendingReadback(office.shared, '"name":"Agreement.pdf"', 'journal.');
    const attached = await office.docs.attach('d1', { name: 'Agreement.pdf', bytes });
    expect(attached).toMatchObject({ ok: false, error: { reason: 'saveNotConfirmed' } });
    expect(gate.names).toHaveLength(1);
    const reopened = pc(root, 'office');
    const [wanted] = await reopened.docs.wanted('d1', [idOf(bytes)]);
    expect(Buffer.from(await wanted.read()).equals(bytes)).toBe(true);
    expect(journalFiles(reopened.shared, 'd1')).toHaveLength(1);
  } finally {
    encode.mockRestore();
  }
});

it('recovers attachment indexing once on the saving install after commitment', async () => {
  const root = tmp();
  const bytes = pdf('Credit agreement');
  const docId = idOf(bytes);
  const options = { index: true };
  const office = pc(root, 'office', undefined, options);
  const read = office.shared.readPublishedBytes;
  office.shared.readPublishedBytes = (name) => name.startsWith('journal.') ? null : read(name);
  expect((await office.docs.attach('d1', { name: 'Credit.pdf', bytes })).ok).toBe(false);
  expect(wordIndex(office.local).has('d1', docId)).toBe(false);

  const reopened = pc(root, 'office', undefined, options);
  expect(reopened.docs.records('d1')).toHaveLength(1);
  await reopened.docs.settled('d1');
  expect(wordIndex(reopened.local).has('d1', docId)).toBe(true);
  const claims = () => reopened.shared.list().filter((name) => name.startsWith('effect.'));
  expect(claims()).toHaveLength(1);
  const again = pc(root, 'office', undefined, options);
  expect(again.docs.records('d1')).toHaveLength(1);
  await again.docs.settled('d1');
  expect(claims()).toHaveLength(1);
});

it('holds the claimed embedding after an interrupted dispatch without replaying it on restart', async () => {
  const root = tmp();
  const bytes = pdf('Credit agreement to index');
  const docId = idOf(bytes);
  let effects = 0;
  const options = { index: true, meaning: {
    async needs() { return true; },
    async put() {
      effects++;
      // A stopped process leaves the claim without an observed return or rejection.
      await new Promise<void>(() => {});
    },
    async cover() {},
    async rank(): Promise<never> { throw new Error('No search is needed'); },
    async endIngestion() {},
    async close() {},
  } };
  const office = pc(root, 'office', undefined, options);
  const attaching = office.docs.attach('d1', { name: 'Credit.pdf', bytes });
  await vi.waitFor(() => expect(effects).toBe(1));
  void attaching;
  expect(office.local.list().some((name) => name.endsWith('.done'))).toBe(false);
  val(await office.docs.index('d1', []));
  await vi.waitFor(() => expect(office.docs.indexing('d1')).toBe(false));
  expect(effects).toBe(1);

  const reopened = pc(root, 'office', undefined, options);
  expect(reopened.docs.records('d1').map((record) => record.docId)).toEqual([docId]);
  await reopened.docs.freshen!('d1');
  await reopened.docs.settled('d1');
  expect(effects).toBe(1);
  expect(reopened.docs.journalDelivery!('d1')?.saves).toContainEqual(expect.objectContaining({
    effect: 'attachment-index', state: 'held',
  }));
  expect(reopened.shared.list().filter((name) => name.startsWith('effect.'))).toHaveLength(1);
});

it('ignores a short attachment save on a peer and reprojects a later path conflict', async () => {
  const root = tmp();
  const original = pdf('Original contract');
  const conflict = pdf('Conflicting contract');
  const office = pc(root, 'office');
  const attached = val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes: original }));
  const [{ name, save }] = journalFiles(office.shared, 'd1');
  const shared = path.join(root, 'shared');
  const attachment = path.join(shared, 'attachments', 'd1', 'office', `${attached.docId}.pdf`);
  fs.rmSync(attachment);
  fs.writeFileSync(path.join(shared, name), save.bytes.subarray(0, 40));

  const peer = pc(root, 'peer');
  expect(peer.docs.records('d1')).toEqual([]);
  expect(fs.existsSync(attachment)).toBe(false);
  fs.writeFileSync(path.join(shared, name), save.bytes);
  expect(peer.docs.records('d1')).toHaveLength(1);
  expect(fs.readFileSync(attachment)).toEqual(Buffer.from(original));

  fs.writeFileSync(attachment, conflict);
  const occupiedAlias = path.join(path.dirname(attachment), `${save.sealedDigest}.pdf`);
  fs.writeFileSync(occupiedAlias, conflict);
  const [wanted] = await peer.docs.wanted('d1', [attached.docId]);
  expect(wanted).toBeDefined();
  expect(Buffer.from(await wanted.read())).toEqual(Buffer.from(original));
  expect(fs.readFileSync(attachment)).toEqual(Buffer.from(conflict));
  expect(fs.readFileSync(occupiedAlias)).toEqual(Buffer.from(conflict));
});

it('a recovered deal can materialize its attachment without the source journal on the peer', async () => {
  const root = tmp();
  const bytes = pdf('Agreement on recovered deal');
  const office = pc(root, 'office');
  const attached = val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes }));
  expect(val(await office.docs.carryAttached!('d1', 'recovered'))).toEqual({ written: 1, unresolved: 0 });
  const [{ name }] = journalFiles(office.shared, 'd1');
  fs.rmSync(path.join(root, 'shared', name));
  fs.rmSync(path.join(root, 'shared', 'attachments'), { recursive: true });
  const peer = pc(root, 'peer');
  const [wanted] = await peer.docs.wanted('recovered', [attached.docId]);
  expect(wanted).toBeDefined();
  expect(Buffer.from(await wanted.read())).toEqual(Buffer.from(bytes));
});

it('retries the exact refused attachment save after restart without another upload', async () => {
  const root = tmp();
  const dir = path.join(root, 'shared');
  const bytes = pdf('Frozen attachment');
  const office = pc(root, 'office');
  const refusal = holdSharedStage(dir, 'ENOSPC');
  try {
    expect((await office.docs.attach('d1', { name: 'Agreement.pdf', bytes })).ok).toBe(false);
  } finally {
    refusal.mockRestore();
  }
  const reopened = pc(root, 'office');
  expect(reopened.docs.records('d1')).toEqual([]);
  const [draft] = reopened.docs.journalDelivery!('d1')!.saves;
  expect(draft.state).toBe('refused');
  val(await reopened.docs.retryJournalSave!('d1', draft.id));
  const [wanted] = await reopened.docs.wanted('d1', [idOf(bytes)]);
  expect(Buffer.from(await wanted.read())).toEqual(Buffer.from(bytes));
  expect(reopened.svc.calls).toEqual([]);
});

it('a carry restores materialized copies without writing the same observation twice (#744)', async () => {
  const { root } = room();
  const office = pc(root, 'office');
  const attached: { doc: string; docId: string }[] = [];
  for (let i = 1; i <= 30; i++) {
    attached.push(val(await office.docs.attach('d1', { name: `Consent ${i}.pdf`, bytes: pdf(`c${i}`, 1) })));
  }
  expect(val(await office.docs.carryAttached!('d1', 'd2'))).toEqual({ written: 30, unresolved: 0 });
  const folder = path.join(root, 'shared', 'attachments', 'd1', 'office');
  for (const lost of attached.slice(0, 3)) fs.rmSync(path.join(folder, `${lost.docId}.pdf`));
  const journal = () => office.shared.list().filter((name) => name.startsWith('journal.')).sort();
  const before = journal();
  expect(val(await office.docs.carryAttached!('d1', 'd2'))).toEqual({ written: 0, unresolved: 0 });
  expect(journal()).toEqual(before);
});

it('reports an attachment unsendable when no exact file or verified save is available (#671)', async () => {
  const { root } = room();
  const office = pc(root, 'office');
  const kept = val(await office.docs.attach('d1', { name: 'Term sheet.pdf', bytes: pdf('term sheet', 2) }));
  const gone = val(await office.docs.attach('d1', { name: 'Fee letter.pdf', bytes: pdf('fee letter', 1) }));
  fs.rmSync(path.join(root, 'shared', 'attachments', 'd1', 'office', `${gone.docId}.pdf`));
  const never = 'doc_000000000000000000000000';
  expect(val(await office.docs.unsendable!('d1', [kept.docId, gone.docId, never]))).toEqual([never]);
});

it('uses verified cached reads during an outage but refuses new work that needs the team folder', async () => {
  const { root, vdr } = room();
  const dir = path.join(root, 'shared');
  const real = nodeFolder(dir);
  let down = false;
  const shared = {
    ...real,
    list() {
      if (down) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real.list();
    },
  };
  const office = pc(root, 'office', undefined, { shared });
  await indexAll(office, vdr);
  const file = { name: 'New.pdf', bytes: pdf('new') };
  down = true;
  val(await office.docs.page('d1', { doc: 'Credit Agreement.pdf', docId: idOf(FA) }, 'p. 1'));
  const peer = pc(root, 'home', undefined, { shared });
  expect(await peer.docs.page('d1', { doc: 'Credit Agreement.pdf', docId: idOf(FA) }, 'p. 1'))
    .toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  for (const result of [await office.docs.index('d1', [folder(vdr)]), await office.docs.attach('d1', file)]) {
    expect(result).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  }
  down = false;
  const refusal = holdSharedStage(dir, 'ENOSPC');
  try {
    expect(await office.docs.attach('d1', file)).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  } finally {
    refusal.mockRestore();
  }
  expect(val(await office.docs.attach('d1', file)).doc).toBe(file.name);
});

it('freezes the submitted bytes before waiting for the attachment upload', async () => {
  const root = tmp();
  const original = pdf('Original agreement');
  const supplied = Uint8Array.from(original);
  const office = pc(root, 'office');
  const upload = office.svc.upload.bind(office.svc);
  office.svc.upload = async (file) => {
    const uploaded = await upload(file);
    supplied.fill(0);
    return uploaded;
  };
  const attached = val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes: supplied }));
  const [wanted] = await office.docs.wanted('d1', [attached.docId]);
  expect(Buffer.from(await wanted.read())).toEqual(Buffer.from(original));
});

it('retries a proved refusal to publish an attachment effect on the next poll', async () => {
  const root = tmp();
  const office = pc(root, 'office', undefined, { index: true });
  const bytes = pdf('Claim retry agreement');
  const write = fs.writeFileSync;
  const refused = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (typeof file === 'string' && path.dirname(file) === path.join(root, 'shared')
      && Buffer.isBuffer(data) && data.includes(Buffer.from('"kind":"effect"'))) {
      throw Object.assign(new Error('Team folder is full'), { code: 'ENOSPC' });
    }
    write(file, data, options);
  });
  const { docId } = val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes }));
  refused.mockRestore();
  expect(wordIndex(office.local).has('d1', docId)).toBe(false);

  expect(office.docs.records('d1')).toHaveLength(1);
  await office.docs.settled('d1');
  expect(wordIndex(office.local).has('d1', docId)).toBe(true);
});

it('does not materialize a peer attachment through a redirected attachment root', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes: pdf('Saved attachment') }));
  const attachments = path.join(root, 'shared', 'attachments');
  fs.rmSync(attachments, { recursive: true });
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, attachments, 'junction');

  const peer = pc(root, 'peer');
  expect(peer.docs.records('d1')).toHaveLength(1);
  expect(fs.readdirSync(outside)).toEqual([]);
});

it('keeps the journal commitment and resumes attachment projection without appending twice', async () => {
  const root = tmp();
  const shared = nodeFolder(path.join(root, 'shared'));
  const local = nodeFolder(path.join(root, 'private'));
  const attachments = new JournalAttachments({
    root: path.join(root, 'attachments'), installId: 'office', owns: () => true, ready: () => true,
  });
  const cause = 'provider attachment read interrupted';
  const project = vi.spyOn(attachments, 'project').mockImplementationOnce(() => { throw new Error(cause); });
  const publish = vi.spyOn(shared, 'publishExclusiveBytes');
  const journal = documentJournal({
    shared, local, installId: 'office', clock: () => '2026-12-09T00:00:00Z',
  }, attachments);
  const bytes = pdf('Saved attachment');
  const docId = idOf(bytes);
  const observation = {
    docId, name: 'Agreement.pdf', folder: '@attachments', rel: 'd1/office/agreement.pdf', hash: sha256(bytes),
  };
  await journal.withSnapshot('d1', async () => {
    expect(() => journal.append('d1', observation, bytes)).not.toThrow();
    expect(journal.delivery('d1')?.saves).toMatchObject([{ effect: 'projection', cause }]);
    expect(journal.read('d1').docs.get(docId)).toMatchObject(observation);
    expect(project).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(root, 'attachments', observation.rel))).toEqual(Buffer.from(bytes));
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(journalFiles(shared, 'd1')).toHaveLength(1);
});

it('keeps the original description in flight until its journal observation is confirmed', async () => {
  const office = pc(tmp(), 'office');
  const { docId } = val(await office.docs.attach('d1', { name: 'Contract.pdf', bytes: pdf('Signed contract') }));
  const pending = pendingReadback(office.shared, '"summary":"Signed contract"', 'journal.');
  let finished = false;
  const write = Promise.resolve().then(() => office.docs.describe('d1', docId, {
    summary: 'Signed contract', keywords: ['signed'],
  }));
  const status = Promise.allSettled([write.finally(() => { finished = true; })]);
  try {
    await vi.waitFor(() => expect(pending.names).toHaveLength(1));
    expect(finished).toBe(false);
    expect(office.docs.records('d1')[0].summary).toBeUndefined();
  } finally {
    pending.reveal();
    await status;
  }
  await write;
  expect(office.docs.records('d1')[0].summary).toBe('Signed contract');
  expect(journalFiles(office.shared, 'd1')).toHaveLength(2);
});

it('reports unavailable projection with its original cause without calling a committed attachment a save failure',
  async () => {
    const office = pc(tmp(), 'office');
    const cause = 'north model-a: provider attachment read interrupted';
    const materialize = vi.spyOn(JournalAttachments.prototype, 'project').mockImplementation(() => {
      throw new Error(cause);
    });
    try {
      const result = await office.docs.attach('d1', { name: 'Contract.pdf', bytes: pdf('Signed contract') });
      expect(result).toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'attachmentUnavailable', cause, saveId: expect.any(String) },
      });
      expect(office.docs.journalDelivery!('d1')?.saves).toMatchObject([{ effect: 'projection', cause }]);
      expect(journalFiles(office.shared, 'd1')).toHaveLength(1);
    } finally {
      materialize.mockRestore();
    }
    expect(office.docs.records('d1')).toHaveLength(1);
    expect(journalFiles(office.shared, 'd1')).toHaveLength(1);
  });

const retrySetting = vi.hoisted(() => ({ retries: undefined as number | undefined }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get aiRetries() { return retrySetting.retries ?? actual.control.limits.aiRetries; },
  };
  const timings = { ...actual.control.timings, aiRetryWait: 20 };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

function attachmentRetryFixture(
  cause = new Error('provider rejected the embedding'),
) {
  const root = tmp();
  const bytes = pdf('Credit agreement to retry');
  const attempts: { at: number; releases: number; text: string[] }[] = [];
  let reject = true;
  let embedded = false;
  const options: Parameters<typeof pc>[3] = {
    index: true, folders: [],
    meaning: {
      async needs() { return !embedded; },
      async put(_deal, _doc, batches) {
        const text: string[] = [];
        for await (const batch of batches) text.push(...batch);
        attempts.push({ at: Date.now(), releases: receipts('.released').length, text });
        if (reject) throw cause;
        embedded = true;
      },
      async cover() {},
      async rank(): Promise<never> { throw new Error('No search is needed'); },
      async endIngestion() {},
      async close() {},
    },
  };
  const office = pc(root, 'office', undefined, options);
  const receipts = (suffix: string) => office.local.list().filter((name) =>
    name.startsWith('effect-attempt.') && name.endsWith(suffix));
  const attach = () => office.docs.attach('d1', { name: 'Contract.pdf', bytes });
  const held = () => office.docs.journalDelivery!('d1')?.saves.find(({ effect }) => effect === 'attachment-index');
  return { office, attach, held, receipts, options, root, cause, attempts, succeed: () => { reject = false; } };
}

it.each([undefined, 1, 0])('paces and bounds attachment attempts with retry limit %s', async (limit) => {
  retrySetting.retries = limit;
  try {
    const cause = Object.assign(new Error('provider rejected the embedding'), { provider: 'test', model: 'embed' });
    const fixture = attachmentRetryFixture(cause);
    val(await fixture.attach());
    const count = 1 + (limit ?? 2);
    expect(fixture.receipts('.released')).toHaveLength(count);
    expect(fixture.receipts('.done')).toHaveLength(0);
    const wait = control.timings.aiRetryWait;
    expect(fixture.attempts.map(({ releases }) => releases)).toEqual([0, 1, 2].slice(0, count));
    for (let attempt = 1; attempt < count; attempt++) {
      expect(fixture.attempts[attempt].at - fixture.attempts[attempt - 1].at)
        .toBeGreaterThanOrEqual(wait * 2 ** (attempt - 1));
    }
    const unit = count === 1 ? 'try' : 'tries';
    expect(fixture.held()?.cause).toBe(
      `Held after ${count} ${unit}: ${errorText(fixture.cause)}; it will be tried again on the next run`,
    );
    for (let lookup = 0; lookup < 3; lookup++) fixture.office.docs.records('d1');
    await fixture.office.docs.settled('d1');
    expect(fixture.attempts).toHaveLength(count);
  } finally {
    retrySetting.retries = undefined;
  }
});

it('re-reads exhausted attachment bytes on the next look without saving no text or uploading again', async () => {
  retrySetting.retries = 0;
  try {
    const fixture = attachmentRetryFixture();
    val(await fixture.attach());
    const before = journalFiles(fixture.office.shared, 'd1').map(({ name }) => name);
    expect(before).toHaveLength(1);
    expect(fixture.receipts('.done')).toHaveLength(0);
    fixture.succeed();
    const freshened = fixture.office.docs.freshen!('d1');
    expect(val(await freshened)).toBe('running');
    await fixture.office.docs.settled('d1');
    expect(fixture.attempts.map(({ text }) => text)).toEqual([fixture.attempts[0].text, fixture.attempts[0].text]);
    expect(fixture.attempts[0].text.join(' ')).toContain('Credit agreement to retry');
    expect(fixture.receipts('.done')).toHaveLength(1);
    expect(fixture.held()).toBeUndefined();
    expect(journalFiles(fixture.office.shared, 'd1').map(({ name }) => name)).toEqual(before);
    expect(fixture.office.svc.uploads).toBe(1);
  } finally {
    retrySetting.retries = undefined;
  }
});

it('shows the exact held cause on reopening before a fresh indexing budget', async () => {
  const fixture = attachmentRetryFixture();
  val(await fixture.attach());
  const released = fixture.receipts('.released');
  const reopened = pc(fixture.root, 'office', undefined, fixture.options);
  reopened.docs.records('d1');
  expect(reopened.docs.journalDelivery!('d1')?.saves).toContainEqual(expect.objectContaining({
    effect: 'attachment-index', cause: `${errorText(fixture.cause)}; it will be tried again on the next run`,
  }));
  await reopened.docs.settled('d1');
  expect(fixture.receipts('.released')).toEqual(released);
  val(await reopened.docs.index('d1', []));
  await reopened.docs.settled('d1');
  expect(fixture.attempts).toHaveLength(6);
  expect(fixture.receipts('.released')).toHaveLength(6);
  expect(fixture.receipts('.released')).toEqual(expect.arrayContaining(released));
});

it('retries a verified release even when the rejected job gave no error text', async () => {
  const fixture = attachmentRetryFixture(new Error(''));
  val(await fixture.attach());
  expect(fixture.receipts('.released')).toHaveLength(1 + control.limits.aiRetries);
  expect(fixture.held()?.cause).toContain('it will be tried again on the next run');
});
