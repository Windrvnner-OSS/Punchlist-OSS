// @vitest-environment node
import { expect, it } from 'vitest';
import { usageLog } from '../../src/backend/usageLog';
import type { UsageRun } from '../../src/ports/usage';

const run = (name: string): UsageRun => ({ run: name, at: '2026-11-10T09:00:00.000Z', calls: [] });

function memoryFolder() {
  const files = new Map<string, string>();
  return {
    files,
    list: () => [...files.keys()],
    size: (key: string) => (files.has(key) ? Buffer.byteLength(files.get(key) ?? '') : -1),
    read: (key: string) => files.get(key),
    append: (key: string, text: string) => { files.set(key, (files.get(key) ?? '') + text); },
  };
}

it('keeps a torn tail left by another process apart from the next run', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first'));
  folder.files.set('usage.1.jsonl', `${folder.files.get('usage.1.jsonl')}{"run":"torn`);
  log.append(run('second'));
  const read = await log.read();
  expect(read.map((e) => ('run' in e ? e.run : 'damaged'))).toEqual(['first', 'damaged', 'second']);
});
