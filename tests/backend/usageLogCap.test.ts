// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import type { UsageRun } from '../../src/ports/usage';

const cap = vi.hoisted(() => ({ bytes: 100_000 }));
vi.mock('../../src/control', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/control')>();
  const debug = { ...real.control.debug, get usageLogBytes() { return cap.bytes; } };
  return { ...real, control: { ...real.control, debug } };
});
import { usageLog } from '../../src/backend/usageLog';

const line = (kind: string) => ({
  kind, model: 'claude-haiku-5-5', calls: 12, docs: 96, sent: 2_208_000, received: 48_000,
  inputTokens: 624_000, outputTokens: 36_000, cacheReadTokens: 492_000, cacheWriteTokens: 14_400, unreported: 0,
});
const run = (name: string, rows = 3): UsageRun => ({
  run: name, dealId: 'deal-0a1b2c3d4e5f', at: '2026-12-06T16:00:00.000+00:00',
  calls: ['draft', 'describe', 'check', 'search', 'reports', 'list'].slice(0, rows).map(line),
});

function memoryFolder() {
  const files = new Map<string, string>();
  const claimedAt = new Map<string, number>();
  return {
    files,
    claimedAt,
    read: (key: string) => files.get(key) ?? null,
    append: (key: string, text: string) => { files.set(key, (files.get(key) ?? '') + text); },
    move: (from: string, to: string) => { files.set(to, files.get(from) ?? ''); files.delete(from); },
    remove: (key: string) => { files.delete(key); },
    createExclusive: (key: string) => {
      if (files.has(key)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(key, '');
      claimedAt.set(key, Date.now());
    },
    write: (key: string, text: string) => { files.set(key, text); },
    modifiedAt: (key: string) => claimedAt.get(key) ?? 0,
  };
}
const total = (folder: ReturnType<typeof memoryFolder>) =>
  [...folder.files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
const names = async (log: ReturnType<typeof usageLog>) =>
  (await log.read()).map((entry) => ('run' in entry ? entry.run : 'damaged'));

afterEach(() => { cap.bytes = 100_000; });

it('keeps the files within the cap over 2,500 runs and keeps the newest runs in order', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  for (let n = 1; n <= 2_500; n++) {
    log.append(run(`run-${n}`));
    expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
  }
  const kept = await names(log);
  expect(kept.at(-1)).toBe('run-2500');
  expect(kept.length).toBeGreaterThan(50);
  const numbers = kept.map((name) => Number(name.slice(4)));
  expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  expect(kept).not.toContain('run-1');
});

it('writes each call row as a list of its eleven values and reads it back whole', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('listed', 2));
  const written = JSON.parse(folder.files.get('usage.jsonl') ?? '');
  expect(written.calls[0]).toEqual(Object.values(line('draft')));
  expect(await log.read()).toEqual([run('listed', 2)]);
});

it('never loses a run appended while the files are rotated', async () => {
  cap.bytes = 4_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect((await names(log)).at(-1)).toBe('run-40');
});

it('keeps a torn tail visible and apart from the next run', async () => {
  cap.bytes = 4_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first', 1));
  folder.files.set('usage.jsonl', `${folder.files.get('usage.jsonl')}{"run":"torn`);
  log.append(run('second', 1));
  expect(await names(log)).toEqual(['first', 'damaged', 'second']);
});

it('leaves a folder that cannot rotate as a plain growing file without failing', async () => {
  cap.bytes = 1_000;
  const folder = memoryFolder();
  const log = usageLog({ read: folder.read, append: folder.append } as never);
  for (let n = 1; n <= 10; n++) expect(() => log.append(run(`run-${n}`, 1))).not.toThrow();
  expect((await names(log)).at(-1)).toBe('run-10');
});

it('keeps a torn tail apart from the first run of the next file after rotating', async () => {
  const sample = memoryFolder();
  usageLog(sample as never).append(run('first', 1));
  const runBytes = Buffer.byteLength(sample.files.get('usage.jsonl') ?? '');
  const torn = '{"run":"torn';
  // one byte short of what zero + first + torn + second need, so the second run rotates a file that ends torn
  cap.bytes = 3 * runBytes + torn.length - 1;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  folder.files.set('usage.old.jsonl', sample.files.get('usage.jsonl') ?? '');
  folder.files.set('usage.jsonl', `${sample.files.get('usage.jsonl')}${torn}`);
  log.append(run('second', 1));
  expect([...folder.files.keys()].sort()).toEqual(['usage.jsonl', 'usage.old.jsonl']);
  expect(await names(log)).toEqual(['first', 'damaged', 'second']);
});

it('keeps the older file when the current one is empty and a single run is over half the cap', async () => {
  cap.bytes = 1_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('old-run', 1));
  folder.move('usage.jsonl', 'usage.old.jsonl');
  log.append(run('big', 6));
  expect(await names(log)).toEqual(['old-run', 'big']);
});

it('numbers a damaged line within its own file and names the older file', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  const good = JSON.stringify({ run: 'a', at: '2026-12-06T16:00:00.000+00:00', calls: [] });
  folder.files.set('usage.old.jsonl', `${good}\n{"bad\n`);
  folder.files.set('usage.jsonl', '{"bad\n');
  expect(await log.read()).toEqual([
    { run: 'a', at: '2026-12-06T16:00:00.000+00:00', calls: [] },
    { line: 2, raw: '{"bad', error: 'Damaged usage log line (usage.old.jsonl)' },
    { line: 1, raw: '{"bad', error: 'Damaged usage log line' },
  ]);
});

it('keeps the two files within the cap even when runs are larger than half of it', async () => {
  cap.bytes = 1_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first', 6));
  log.append(run('second', 6));
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
  expect(await names(log)).toEqual(['second']);
});

it('keeps both files within the cap when a small run follows a larger older file', async () => {
  cap.bytes = 1_200;
  const folder = memoryFolder();
  folder.files.set('usage.old.jsonl', `${'x'.repeat(899)}\n`);
  folder.files.set('usage.jsonl', `${'y'.repeat(249)}\n`);
  const log = usageLog(folder as never);
  for (let n = 1; n <= 6; n++) {
    log.append(run(`run-${n}`, 1));
    expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
  }
  expect((await names(log)).at(-1)).toBe('run-6');
});

it('keeps at least half the cap of recent history after every run once the log has filled', async () => {
  cap.bytes = 4_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  for (let n = 1; n <= 200; n++) {
    log.append(run(`run-${n}`, 1));
    if (n > 30) expect(total(folder)).toBeGreaterThan(cap.bytes / 2 - 300);
  }
});

it('keeps the older file when a run decides to rotate on a read another process has since rotated', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const other = usageLog(folder as never);
  let n = 0;
  const size = () => Buffer.byteLength(folder.files.get('usage.jsonl') ?? '');
  while (size() < cap.bytes / 2 - 300) other.append(run(`early-${++n}`, 1));
  const stale = folder.files.get('usage.jsonl') ?? '';
  // another process rotates: the stale text is now the older file and the current file is small
  folder.files.set('usage.old.jsonl', stale);
  folder.files.set('usage.jsonl', '');
  other.append(run('fresh', 1));
  let reads = 0;
  const lagging = {
    ...folder,
    read: (key: string) => (key === 'usage.jsonl' && reads++ === 0 ? stale : folder.read(key)),
  };
  usageLog(lagging as never).append(run('late', 1));
  expect(folder.files.get('usage.old.jsonl')).toBe(stale);
  expect((await names(other)).slice(-2)).toEqual(['fresh', 'late']);
});

it('removes a rotation claim left by a crashed process and rotates', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  folder.createExclusive('usage.rotating');
  folder.claimedAt.set('usage.rotating', Date.now() - 60_000);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect(folder.files.has('usage.old.jsonl')).toBe(true);
  expect(folder.files.has('usage.rotating')).toBe(false);
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
});

it('still appends while another process holds the rotation claim', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  folder.createExclusive('usage.rotating');
  const before = (await names(log)).length;
  log.append(run('while-held', 1));
  expect((await names(log)).at(-1)).toBe('while-held');
  expect((await names(log)).length).toBeGreaterThan(before - 20);
  expect(folder.files.has('usage.rotating')).toBe(true);
});

it('rotates on a real folder and leaves no claim behind', async () => {
  const { mkdtempSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { nodeFolder } = await import('../../src/backend/nodeFolder');
  const dir = mkdtempSync(join(tmpdir(), 'usage-claim-'));
  cap.bytes = 3_000;
  const log = usageLog(nodeFolder(dir));
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect(existsSync(join(dir, 'usage.old.jsonl'))).toBe(true);
  expect(existsSync(join(dir, 'usage.rotating'))).toBe(false);
  expect((await names(log)).at(-1)).toBe('run-40');
});

it('does not rotate or release a claim another process has taken over', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const takenOver = {
    ...folder,
    write: (key: string, text: string) => {
      folder.write(key, text);
      if (key === 'usage.rotating') folder.files.set(key, 'another-process');
    },
  };
  const log = usageLog(takenOver as never);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect(folder.files.has('usage.old.jsonl')).toBe(false);
  expect(folder.files.get('usage.rotating')).toBe('another-process');
});
