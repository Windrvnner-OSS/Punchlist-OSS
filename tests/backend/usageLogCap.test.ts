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
  const exists = (key: string) => files.has(key);
  return {
    files,
    list: () => [...files.keys()],
    size: (key: string) => (exists(key) ? Buffer.byteLength(files.get(key) ?? '') : -1),
    read: (key: string) => files.get(key) ?? null,
    append: (key: string, text: string) => { files.set(key, (files.get(key) ?? '') + text); },
    createExclusive: (key: string) => {
      if (exists(key)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(key, '');
    },
    remove: (key: string) => { files.delete(key); },
  };
}
type Folder = ReturnType<typeof memoryFolder>;
const total = (folder: Folder) => [...folder.files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
const names = async (log: ReturnType<typeof usageLog>) =>
  (await log.read()).map((entry) => ('run' in entry ? entry.run : 'damaged'));
const sizeOfRun = (rows: number) => {
  const probe = memoryFolder();
  usageLog(probe as never).append(run('run-000', rows));
  return total(probe);
};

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
  const written = JSON.parse([...folder.files.values()][0].trim());
  expect(written.calls[0]).toEqual(Object.values(line('draft')));
  expect(await log.read()).toEqual([run('listed', 2)]);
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

it('keeps the files within the cap when runs are larger than half of it', async () => {
  cap.bytes = sizeOfRun(6) * 3 / 2;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first', 6));
  log.append(run('second', 6));
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
  expect(await names(log)).toEqual(['second']);
});

it('keeps the newer files whole when a decision is made on a listing another process has since changed', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const other = usageLog(folder as never);
  let n = 0;
  while (total(folder) < cap.bytes / 2 - 150) other.append(run(`early-${++n}`, 1));
  const staleListing = folder.list();
  other.append(run('o-1', 1)); // another process rotates
  other.append(run('o-2', 1));
  let listed = 0;
  const lagging = { ...folder, list: () => (listed++ === 0 ? staleListing : folder.list()) };
  usageLog(lagging as never).append(run('late', 1));
  expect((await names(other)).slice(-3)).toEqual(['o-1', 'o-2', 'late']);
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
});

it('keeps a run another process adds to a file while a run rotates', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  let n = 0;
  while (total(folder) < cap.bytes / 2 - 150) log.append(run(`early-${++n}`, 1));
  const racing = {
    ...folder,
    createExclusive: (key: string) => {
      folder.createExclusive(key);
      usageLog(folder as never).append(run('racer', 1)); // lands after the rotation began
    },
  };
  usageLog(racing as never).append(run('rotating', 1));
  const kept = await names(log);
  expect(kept).toContain('racer');
  expect(kept.at(-1)).toBe('rotating');
});

it('still adds the run when a file cannot be created or deleted', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  const stuck = { ...folder, createExclusive: busy, remove: busy };
  const log = usageLog(stuck as never);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect((await names(log)).at(-1)).toBe('run-40');
  const half = { ...folder, remove: busy };
  const rotating = usageLog(half as never);
  for (let n = 41; n <= 80; n++) rotating.append(run(`run-${n}`, 1));
  expect((await names(rotating)).at(-1)).toBe('run-80');
});

it('keeps a torn line written just before a run apart from that run', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  log.append(run('first', 1));
  const tearing = {
    ...folder,
    append: (key: string, text: string) => { folder.append(key, '{"run":"torn'); folder.append(key, text); },
  };
  usageLog(tearing as never).append(run('fresh', 1));
  expect(await names(log)).toEqual(['first', 'damaged', 'fresh']);
});

it('keeps one growing file in a folder that cannot create exclusively or delete', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const plain = { list: folder.list, size: folder.size, read: folder.read, append: folder.append };
  const log = usageLog(plain as never);
  for (let n = 1; n <= 40; n++) log.append(run(`run-${n}`, 1));
  expect(folder.files.size).toBe(1);
  expect((await names(log)).length).toBe(40);
});

it('numbers a damaged line within its own file and names the file when several are read', async () => {
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  const good = JSON.stringify({ run: 'a', at: '2026-12-06T16:00:00.000+00:00', calls: [] });
  folder.files.set('usage.1.jsonl', `${good}\n{"bad\n`);
  folder.files.set('usage.2.jsonl', '{"bad\n');
  expect(await log.read()).toEqual([
    { run: 'a', at: '2026-12-06T16:00:00.000+00:00', calls: [] },
    { line: 2, raw: '{"bad', error: 'Damaged usage log line (usage.1.jsonl)' },
    { line: 1, raw: '{"bad', error: 'Damaged usage log line' },
  ]);
});

it('rotates on a real folder', async () => {
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { nodeFolder } = await import('../../src/backend/nodeFolder');
  const dir = mkdtempSync(join(tmpdir(), 'usage-generations-'));
  cap.bytes = 3_000;
  const log = usageLog(nodeFolder(dir));
  for (let n = 1; n <= 80; n++) log.append(run(`run-${n}`, 1));
  const sizes = readdirSync(dir).map((name) => nodeFolder(dir).size(name));
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(cap.bytes);
  expect((await names(log)).at(-1)).toBe('run-80');
});

it('keeps the saved runs when the run that rotates cannot be added', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  let n = 0;
  while (folder.list().length < 2 || total(folder) < cap.bytes * 0.75) log.append(run(`early-${++n}`, 1));
  while (folder.size(folder.list().sort().at(-1) ?? '') < cap.bytes / 2 - 150) log.append(run(`early-${++n}`, 1));
  const before = await names(log);
  const failing = {
    ...folder,
    append: (key: string, text: string) => {
      if (folder.size(key) === 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      folder.append(key, text);
    },
  };
  expect(() => usageLog(failing as never).append(run('lost', 1))).toThrow();
  expect(await names(log)).toEqual(before);
});

it('counts the two newest files against the cap when a deleted file left a gap in the numbers', async () => {
  cap.bytes = 1_200;
  const folder = memoryFolder();
  folder.files.set('usage.1.jsonl', `${'x'.repeat(799)}\n`);
  folder.files.set('usage.4.jsonl', `${'y'.repeat(249)}\n`);
  usageLog(folder as never).append(run('next', 1));
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
});

it('reads the whole log when a rotation deletes files between listing and reading them', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  for (let n = 1; n <= 12; n++) log.append(run(`run-${n}`, 1));
  const listing = folder.list();
  let listed = 0;
  const reading = {
    ...folder,
    list: () => (listed++ === 0 ? listing : folder.list()),
    read: (key: string) => {
      if (listed === 1) for (let n = 13; n <= 40; n++) usageLog(folder as never).append(run(`run-${n}`, 1));
      return folder.read(key);
    },
  };
  expect((await names(usageLog(reading as never))).at(-1)).toBe('run-40');
});

it('stays within the cap when a run that rotated could not be added and is added again', async () => {
  cap.bytes = 3_000;
  const folder = memoryFolder();
  const log = usageLog(folder as never);
  let n = 0;
  while (folder.list().length < 2 || total(folder) < cap.bytes * 0.9) log.append(run(`early-${++n}`, 1));
  let failures = 1;
  const failing = {
    ...folder,
    append: (key: string, text: string) => {
      if (failures-- > 0 && folder.size(key) === 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      folder.append(key, text);
    },
  };
  const retrying = usageLog(failing as never);
  for (let attempt = 0; attempt < 3; attempt++) {
    try { retrying.append(run(`again-${attempt}`, 1)); } catch { /* the caller keeps its own copy and tries later */ }
    expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
  }
});
