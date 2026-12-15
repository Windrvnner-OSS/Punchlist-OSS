// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { inJobFiles } from '../../src/backend/issuedFiles';
import { storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memoryFolder } from '../adapters/memoryFolder';

const limit = vi.hoisted(() => ({ fileMB: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get fileMB() { return limit.fileMB; } };
  return { ...actual, control: { ...actual.control, limits } };
});
afterEach(() => {
  limit.fileMB = 1;
});

const atLimit = 1_048_576;
const oversized = atLimit + 1;
const refusalOf = (name: string) => `${name} is 1048577 bytes, which exceeds the maximum allowed 1048576 bytes `
  + '(limits.fileMB); it was not sent';
const refusal = refusalOf('Document 1.pdf');
/** the store names a file by its document id first, and the refusal names the file as the store does */
const storedRefusal = refusalOf('doc_000000000000000000000001__Document 1.pdf');

/** A PDF of the given size: the model connectors judge the bytes they are about to send. */
function pdfBytes(size: number) {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode('%PDF-1.7'));
  return bytes;
}

function document(size: number, number = 1) {
  const docId = `doc_${String(number).padStart(24, '0')}`;
  return {
    docId,
    name: `Document ${number}.pdf`,
    source: { from: { dealId: 'd1' }, docId },
    read: () => pdfBytes(size),
    sent: vi.fn(),
  };
}

/** A service that prepares each file as the model connectors do (modelDocuments.ts `storable`) before storing it. */
class PreparingService extends StandInService {
  async upload(file: { name: string; bytes: Uint8Array }) {
    await storable(file);
    return super.upload(file);
  }
}

function storeFolder() {
  const folder = memoryFolder();
  return {
    ...folder,
    write(name: string, contents: string) {
      folder.files.set(name, contents);
    },
  };
}

function setup() {
  const service = new PreparingService();
  return { service, keeper: new StoreKeeper(service, storeFolder()) };
}

it('prepares a file at the limit and refuses one byte over, naming the file, both sizes and the setting', async () => {
  await expect(storable({ name: 'Document 1.pdf', bytes: pdfBytes(atLimit) })).resolves.toBeDefined();
  await expect(storable({ name: 'Document 1.pdf', bytes: pdfBytes(oversized) })).rejects.toMatchObject({
    code: 'oversize',
    message: refusal,
  });
});

it('judges a text file by its bytes too', async () => {
  const text = new TextEncoder().encode('a'.repeat(oversized));
  await expect(storable({ name: 'Notes.txt', bytes: text })).rejects.toMatchObject({ code: 'oversize' });
});

it('reports a refused file without uploading it or recording a send', async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  const onFailure = vi.fn();
  expect(await keeper.ensure([doc], onFailure)).toEqual({});
  const error = expect.objectContaining({ code: 'oversize', message: storedRefusal });
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(doc, error);
  expect(service.uploads).toBe(0);
  expect(doc.sent).not.toHaveBeenCalled();
});

it('continues uploading the other documents after a refusal', async () => {
  const { service, keeper } = setup();
  const small = document(1_000, 2);
  const ids = await keeper.ensure([document(oversized), small], vi.fn());
  expect(Object.keys(ids)).toEqual([small.docId]);
  expect(service.uploads).toBe(1);
});

it('ends a call that has no failure handler with the refusal', async () => {
  const { keeper } = setup();
  const doc = document(oversized);
  await expect(keeper.ensure([doc])).rejects.toThrow(storedRefusal);
  expect(doc.sent).not.toHaveBeenCalled();
});

it('reads the limit again on the next run and uploads once it is raised', async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  await expect(keeper.ensure([doc])).rejects.toThrow(storedRefusal);
  limit.fileMB = 2;
  expect(await keeper.ensure([doc])).toHaveProperty(doc.docId);
  expect(service.uploads).toBe(1);
  expect(doc.sent).toHaveBeenCalledExactlyOnceWith({ ok: true });
});

it('refuses to put a lost file back when it is over the limit now', () => inJobFiles(async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  limit.fileMB = 2;
  const { [doc.docId]: lost } = await keeper.ensure([doc]);
  limit.fileMB = 1;
  service.files.delete(lost);
  keeper.reread = async () => doc;
  await expect(keeper.restore([lost])).rejects.toThrow(storedRefusal);
  expect(service.uploads).toBe(1);
}));
