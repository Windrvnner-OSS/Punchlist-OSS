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

it('lists the runs of the readable files and names the file that cannot be read', async () => {
  const folder = memoryFolder();
  const encoded = (name: string) => `\n${JSON.stringify({ ...run(name), calls: [] })}\n`;
  folder.files.set('usage.1.jsonl', encoded('old'));
  folder.files.set('usage.2.jsonl', encoded('new'));
  const read = folder.read;
  folder.read = (name: string) => {
    if (name === 'usage.1.jsonl') throw new Error('EBUSY: resource busy');
    return read(name);
  };
  const entries = await usageLog(folder as never).read();
  expect(entries).toEqual([
    { line: 0, raw: '', error: 'Unreadable usage log file usage.1.jsonl: EBUSY: resource busy' },
    expect.objectContaining({ run: 'new' }),
  ]);
});

it('keeps a torn tail left by another process apart from the next run', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first'));
  folder.files.set('usage.1.jsonl', `${folder.files.get('usage.1.jsonl')}{"run":"torn`);
  log.append(run('second'));
  const read = await log.read();
  expect(read.map((e) => ('run' in e ? e.run : 'damaged'))).toEqual(['first', 'damaged', 'second']);
});

it('reports physical damage positions independently in each file', async () => {
  const folder = memoryFolder();
  const runs = Array.from({ length: 400 }, (_, index) => run(`Review ${index}`));
  const encoded = runs.map((entry) => JSON.stringify(entry)).join('\n');
  folder.files.set('usage.1.jsonl', `\n${encoded}\n\n bad JSON \n{"run":`);
  folder.files.set('usage.2.jsonl', `\n \n${JSON.stringify(run('next'))}\n`);
  expect(await usageLog(folder as never).read()).toEqual([
    ...runs,
    { line: 403, raw: ' bad JSON ', error: 'Damaged usage log line (usage.1.jsonl)' },
    { line: 404, raw: '{"run":', error: 'Damaged usage log line (usage.1.jsonl)' },
    { line: 2, raw: ' ', error: 'Damaged usage log line' },
    run('next'),
  ]);
});
