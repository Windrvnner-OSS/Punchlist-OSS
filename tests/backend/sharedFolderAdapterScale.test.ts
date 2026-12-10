import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { publishedName, readSealedSave, sealSave } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { documentJournal } from '../../src/backend/documentJournal';
import { fixture, save } from './sharedFolderAdapterKit';
import { flushedWritesTimeout, waitedTestTimeout } from '../deadlines';

function measuredFolder(folder: ReturnType<typeof fixture>['folder']) {
  let reads = 0;
  let bytes = 0;
  let hints = 0;
  let listings = 0;
  let started = performance.now();
  return {
    ...folder,
    list() {
      listings++;
      return folder.list();
    },
    publishedHint(name: string) {
      hints++;
      return folder.publishedHint(name);
    },
    readPublishedBytes(name: string) {
      const data = folder.readPublishedBytes(name);
      reads++;
      bytes += data?.length ?? 0;
      return data;
    },
    report(label: string) {
      const result = { ms: performance.now() - started, reads, bytes, hints, listings };
      console.info(label, result);
      reads = 0;
      bytes = 0;
      hints = 0;
      listings = 0;
      started = performance.now();
      return result;
    },
  };
}

function populate(shared: string, count: number) {
  for (let index = 0; index < count; index++) {
    const sealed = save(index);
    fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
  }
}

it.each([2_000, 20_000])('measures real-disk cold and repeat replay of %i entries', { timeout: waitedTestTimeout },
  (count) => {
    const { folder, pending, shared } = fixture();
    populate(shared, count);
    const measured = measuredFolder(folder);
    const adapter = new SharedFolderAdapter(measured, pending);
    for (const name of measured.list()) readSealedSave(measured.readPublishedBytes(name)!);
    const baseline = measured.report('full verification baseline');
    expect(adapter.poll().records).toHaveLength(count);
    const cold = measured.report('cold replay');
    expect(cold.reads).toBe(baseline.reads);
    expect(cold.bytes).toBe(baseline.bytes);
    expect(cold).toMatchObject({ hints: 0, listings: 1 });
    expect(adapter.poll().records).toHaveLength(count);
    expect(measured.report('repeat poll')).toMatchObject({ reads: Math.ceil(count / 16), hints: 0, listings: 1 });
  },
);

const existingCount = 2_000;
const saveCount = 2_500;
for (const mode of ['successive', 'batch'] as const) {
  it(`measures 2,500 real-disk ${mode} saves`, { timeout: flushedWritesTimeout(saveCount, mode) }, () => {
    const { folder, pending, shared } = fixture();
    populate(shared, existingCount);
    const measured = measuredFolder(folder);
    const adapter = new SharedFolderAdapter(measured, pending);
    adapter.poll();
    measured.report('existing history');
    let savedBytes = 0;
    for (let index = existingCount; index < existingCount + saveCount; index++) {
      const sealed = save(index);
      savedBytes += sealed.bytes.length;
      if (mode === 'batch') folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
      else expect(adapter.save(sealed).status).toBe('committed');
    }
    expect(measured.report(mode)).toMatchObject({
      reads: mode === 'batch' ? 0 : saveCount,
      bytes: mode === 'batch' ? 0 : savedBytes,
      hints: 0,
      listings: 0,
    });
    expect(adapter.poll().records).toHaveLength(existingCount + saveCount);
    measured.report('after saves');
  });
}

it('compares a 2,000-document pass with the existing journal on equivalent observations',
  { timeout: waitedTestTimeout }, () => {
    const { folder, pending, privateFolder, shared } = fixture();
    const measured = measuredFolder(folder);
    const scope = 'me_0123456789abcdef';
    const at = '2024-01-01T00:00:00.000Z';
    const lines = Array.from({ length: 2_000 }, (_, order) => ({
      v: 1, pc: 'peer', at, docId: `document-${order}`, folder: 'room', rel: `file-${order}.pdf`, order,
    }));
    folder.write(`docs-peer-${scope}.jsonl`, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    for (const line of lines) {
      const sealed = sealSave('journal', scope, line.docId, [line.order], Buffer.from(JSON.stringify(line)));
      fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
    }
    let reads = 0;
    let bytes = 0;
    const baseline = documentJournal({
      shared: {
        ...folder,
        read: (name) => {
          reads++;
          const text = folder.read(name);
          bytes += Buffer.byteLength(text ?? '');
          return text;
        },
      },
      local: privateFolder, installId: 'local', clock: () => at,
    });
    const started = performance.now();
    const docs = baseline.read(scope).docs;
    console.info('existing document journal', { ms: performance.now() - started, reads, bytes });
    expect(docs.size).toBe(2_000);
    measured.report('document fixture setup');
    const result = new SharedFolderAdapter(measured, pending).poll();
    expect(new Set(result.records.map((entry) => entry.saveId))).toEqual(new Set(docs.keys()));
    expect(measured.report('sealed document boundary').reads).toBe(2_000);
  },
);
