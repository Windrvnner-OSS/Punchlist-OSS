import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { publishedName } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { fixture, save } from './sharedFolderAdapterKit';

export function measuredFolder(folder: ReturnType<typeof fixture>['folder']) {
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

export function populate(shared: string, count: number, start = 0) {
  for (let index = start; index < start + count; index++) {
    const sealed = save(index);
    fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
  }
}

const existingCount = 2_000;
const saveCount = 2_500;
export function measureScaleSaves(mode: 'successive' | 'batch') {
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
}
