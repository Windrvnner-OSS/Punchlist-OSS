// @vitest-environment node
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { journalObservation } from '../../src/backend/journalAttachment';
import { SharedFirstStream } from '../../src/backend/sharedFirstStream';
import { stopCut } from '../../src/backend/stopCut';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { clock, pc, pdf, tmp, val } from './docsKit';
import { journalFiles, plantJournal } from './journalFixtures';
import { pendingReadback } from './pendingReadback';
import { holdSharedStage } from './sharedFolderAdapterKit';

async function sendFixture() {
  const root = tmp();
  const peer = pc(root, 'peer');
  const { docId } = val(await peer.docs.attach('d1', { name: 'Contract.pdf', bytes: pdf('Contract to send') }));
  const office = pc(root, 'office');
  const [wanted] = await office.docs.wanted('d1', [docId]);
  const send = () => office.keeper.ensure([wanted]);
  const cached = () => JSON.parse(office.local.read('store.json') ?? '{}')[docId];
  const receipts = () => journalFiles(office.shared, 'd1').map(({ save }) => journalObservation(save).line);
  return { ...office, root, docId, send, cached, receipts };
}

it('returns and caches an upload while its send receipt is Pending', async () => {
  const office = await sendFixture();
  const pending = pendingReadback(office.shared, '"sentOk":true', 'journal.');
  try {
    await expect(office.send()).resolves.toEqual({ [office.docId]: 'file_1' });
    expect(office.cached()).toMatchObject({ fileId: 'file_1' });
    expect(pending.names).toHaveLength(1);
    expect(office.receipts().filter((line) => line.sentOk)).toHaveLength(0);
  } finally {
    pending.reveal();
  }
  office.docs.records('d1');
  expect(office.receipts().filter((line) => line.sentOk)).toMatchObject([{ docId: office.docId, sentOk: true }]);
  expect(office.svc.uploads).toBe(1);
});

it.each(['Pending', 'refused'])('preserves the exact tagged provider rejection with a %s journal receipt',
  async (delivery) => {
    const office = await sendFixture();
    const tags = { status: 415, provider: 'test provider', model: 'test model' };
    const rejection = Object.assign(new Error('Exact provider rejection'), tags);
    vi.spyOn(office.svc, 'upload').mockRejectedValue(rejection);
    const notes = vi.fn();
    installErrorNotes(notes);
    const pending = delivery === 'Pending' && pendingReadback(office.shared, '"failedSend"', 'journal.');
    const refusal = delivery === 'refused' && holdSharedStage(path.join(office.root, 'shared'), 'ENOSPC');
    try {
      await expect(office.send()).rejects.toBe(rejection);
      expect(rejection).toMatchObject(tags);
      if (pending) {
        expect(pending.names).toHaveLength(1);
        pending.reveal();
        office.docs.records('d1');
        expect(office.receipts().filter((line) => line.failedSend))
          .toMatchObject([{ docId: office.docId, failedSend: { error: rejection.message } }]);
      } else {
        expect(notes).toHaveBeenCalledWith({
          what: 'Recording the document send', text: expect.stringContaining('ENOSPC'),
        });
      }
    } finally {
      installErrorNotes(undefined);
      if (refusal) refusal.mockRestore();
    }
  });

it('returns and caches an upload even when the journal refuses the receipt', async () => {
  const office = await sendFixture();
  const refusal = holdSharedStage(path.join(office.root, 'shared'), 'ENOSPC');
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    await expect(office.send()).resolves.toEqual({ [office.docId]: 'file_1' });
    expect(office.cached()).toMatchObject({ fileId: 'file_1' });
    expect(notes).toHaveBeenCalledWith({
      what: 'Recording the document send', text: expect.stringContaining('ENOSPC'),
    });
  } finally {
    installErrorNotes(undefined);
    refusal.mockRestore();
  }
});

it.each(['lookup failure', 'StopCut during append'])('keeps an upload after a send-note %s', async (fault) => {
  const stopped = fault === 'StopCut during append';
  const office = await sendFixture();
  const error = stopped ? stopCut(undefined, 'Stopped during send note') : new Error('Journal lookup failed');
  const upload = office.svc.upload.bind(office.svc);
  const notes = vi.fn();
  installErrorNotes(notes);
  vi.spyOn(office.svc, 'upload').mockImplementation(async (file) => {
    const id = await upload(file);
    vi.spyOn(SharedFirstStream.prototype, stopped ? 'discover' : 'refresh')
      .mockImplementationOnce(() => { throw error; });
    return id;
  });
  try {
    await expect(office.send()).resolves.toEqual({ [office.docId]: 'file_1' });
    expect(office.cached()).toMatchObject({ fileId: 'file_1' });
    if (stopped) expect(notes).not.toHaveBeenCalled();
    else expect(notes).toHaveBeenCalledWith({ what: 'Recording the document send', text: error.message });
  } finally {
    installErrorNotes(undefined);
  }
});

it('reuses the same upload twice before the first clearing receipt is confirmed', async () => {
  const office = await sendFixture();
  await office.send();
  plantJournal(office.shared, 'd1', [{
    v: 1, order: 100, pc: 'peer', at: clock(), docId: office.docId,
    failedSend: { error: 'Prior peer rejection', service: control.models.service },
  }]);
  const pending = pendingReadback(office.shared, '"sentOk":true', 'journal.');
  try {
    await expect(office.send()).resolves.toEqual({ [office.docId]: 'file_1' });
    expect(office.docs.records('d1')[0].failedSends).toBeTruthy();
    await expect(office.send()).resolves.toEqual({ [office.docId]: 'file_1' });
    expect(pending.names).toHaveLength(2);
    expect(office.svc.uploads).toBe(1);
  } finally {
    pending.reveal();
  }
  expect(office.docs.records('d1')[0].failedSends).toBeFalsy();
  expect(office.receipts().filter((line) => line.sentOk)).toHaveLength(3);
});
