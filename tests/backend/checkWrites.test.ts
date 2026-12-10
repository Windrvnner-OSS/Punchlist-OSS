import { checkCompletionEffects, type CheckCompletionJobs } from '../../src/backend/checkCompletionEffects';
import { CheckStreams } from '../../src/backend/checkStream';
import type { RLine } from '../../src/backend/rounds';
import fs from 'node:fs';
import path from 'node:path';
import type { AiOptions } from '../../src/backend/ai';
import { fixture } from './sharedFolderAdapterKit';
import { expect, it, vi } from 'vitest';
import { checkLines, deal, doc, itemsIn, Mem, setup, val } from './reviewKit';
import { room as reportRoom, script as reportScript, setupReports } from './reportsFixtures';

const item = { id: 'model', text: 'The model has been audited' };
const open = (shared?: AiOptions['shared'], local: AiOptions['local'] = new Mem(),
  checkInstall?: { id: string; owns: () => boolean }) => setup(
  (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
  { d1: [doc(1, 'Financial Model.pdf')] },
  {
    shared, local, ...(checkInstall ? { checkInstall } : {}),
    checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
  },
);

it('reads a sealed check renamed by the sync client', async () => {
  const shared = new Mem();
  const office = open(shared);
  const home = open(shared);
  await deal(office.repo);
  const result = val(await office.ai.firstPass('d1'));
  expect(result.gaps).toEqual([{ title: item.text }]);
  for (const name of shared.list()) {
    shared.files.set(name + ' (1)', shared.read(name)!);
    shared.files.delete(name);
  }
  expect(val(await home.ai.gaps('d1'))).toEqual(result.gaps);
  await office.ai.close();
  await home.ai.close();
});

it('does not publish a full result when its completion record is refused', async () => {
  const shared = new Mem();
  const local = new Mem();
  const publish = shared.publishExclusiveBytes.bind(shared);
  vi.spyOn(shared, 'publishExclusiveBytes').mockImplementation((name, bytes) => {
    if (Buffer.from(bytes).includes(Buffer.from('"done":{"items"'))) {
      throw Object.assign(new Error('Team folder is full'), { code: 'ENOSPC' });
    }
    publish(name, bytes);
  });
  const { ai, repo } = open(shared, local);
  await deal(repo);
  const result = await ai.firstPass('d1');
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain('Team folder is full');
  expect(checkLines(shared).some((row) => row.full)).toBe(false);
  expect(local.list().some((name) => name.startsWith('pending-save-'))).toBe(true);
  await ai.close();
});

it('replays checks only in the current session when there is no team folder', async () => {
  const local = new Mem();
  const office = open(undefined, local);
  await deal(office.repo);
  val(await office.ai.firstPass('d1'));
  expect(val(await office.ai.gaps('d1'))).toEqual([{ title: item.text }]);
  await office.ai.close();
  const reopened = open(undefined, local);
  expect(val(await reopened.ai.gaps('d1'))).toEqual([]);
  expect(local.list().some((name) => name.includes('pending-save') || name.includes('verified-save'))).toBe(false);
  await reopened.ai.close();
});

it('keeps a full-check result in the same sealed save as the round completion', async () => {
  const shared = new Mem();
  const { ai, repo } = open(shared);
  await deal(repo);
  val(await ai.firstPass('d1'));
  const rows = checkLines(shared);
  const done = rows.find((row) => row.done?.round);
  expect(done?.full).toMatchObject({ mode: 'first', round: done?.done.round });
  expect(rows.filter((row) => row.full)).toHaveLength(1);
  await ai.close();
});

it('replays the full-check summary after a pending completion becomes verifiable', async () => {
  const shared = new Mem();
  const read = shared.readPublishedBytes.bind(shared);
  let waiting = true;
  vi.spyOn(shared, 'readPublishedBytes').mockImplementation((name) => {
    const bytes = read(name);
    if (waiting && bytes?.includes(Buffer.from('"done":{"items"'))) return null;
    return bytes;
  });
  const { ai, repo } = open(shared);
  await deal(repo);
  const result = await ai.firstPass('d1');
  expect(JSON.stringify(result)).toContain('Checking delivery');
  expect(val(await ai.checked!('d1')).at).toBeNull();
  waiting = false;
  expect(val(await ai.checked!('d1')).at).not.toBeNull();
  await ai.close();
});

it('shows a refused check save after reopening and retries its original bytes', async () => {
  const { shared, folder, privateFolder } = fixture();
  const write = fs.writeFileSync;
  let blocked: Buffer | undefined;
  const refused = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, bytes, options) => {
    if (typeof file === 'string' && path.dirname(file) === shared
      && Buffer.isBuffer(bytes) && bytes.includes(Buffer.from('"done":{"items"'))) {
      blocked = Buffer.from(bytes);
      throw Object.assign(new Error('Team folder is full'), { code: 'ENOSPC' });
    }
    write(file, bytes, options);
  });
  const office = open(folder, privateFolder);
  await deal(office.repo);
  expect((await office.ai.firstPass('d1')).ok).toBe(false);
  await office.ai.close();
  refused.mockRestore();
  const reopened = open(folder, privateFolder);
  const status = val(await reopened.ai.checked!('d1'));
  const [draft] = status.delivery?.saves ?? [];
  expect(draft).toMatchObject({ state: 'refused', cause: expect.stringContaining('Team folder is full') });
  expect(blocked).toBeDefined();
  val(await reopened.ai.retryCheckSave!('d1', draft.id));
  expect(val(await reopened.ai.checked!('d1')).delivery?.saves ?? []).toEqual([]);
  expect(folder.list().some((name) => folder.readPublishedBytes(name)?.equals(blocked!))).toBe(true);
  await reopened.ai.close();
});

it('claims a recovered round report job once, only on the saving install', async () => {
  const shared = new Mem();
  const local = new Mem();
  const read = shared.readPublishedBytes.bind(shared);
  const owner = () => ({ id: 'office', owns: () => true });
  let waiting = true;
  vi.spyOn(shared, 'readPublishedBytes').mockImplementation((name) => {
    const bytes = read(name);
    return waiting && bytes?.includes(Buffer.from('"done":{"items"')) ? null : bytes;
  });
  const claims = () => shared.list().filter((name) => name.startsWith('effect.'));
  const office = open(shared, local, owner());
  await deal(office.repo);
  expect((await office.ai.firstPass('d1')).ok).toBe(false);
  await office.ai.close();
  expect(claims()).toHaveLength(0);

  waiting = false;
  const peer = open(shared, new Mem(), { id: 'peer', owns: () => true });
  val(await peer.ai.checked!('d1'));
  await peer.ai.close();
  expect(claims()).toHaveLength(0);

  for (let reopen = 0; reopen < 2; reopen++) {
    const saved = open(shared, local, owner());
    await deal(saved.repo);
    val(await saved.ai.checked!('d1'));
    await saved.ai.settled();
    await saved.ai.close();
    expect(claims()).toHaveLength(1);
  }
});

it('recovers a chosen-item response job with its original finding ids and no report sweep', async () => {
  const shared = new Mem();
  const local = new Mem();
  const read = shared.readPublishedBytes.bind(shared);
  let waiting = true;
  vi.spyOn(shared, 'readPublishedBytes').mockImplementation((name) => {
    const bytes = read(name);
    return waiting && bytes?.includes(Buffer.from('"completionJobs"')) ? null : bytes;
  });
  const folders = { local, shared, binding: 'team', install: { id: 'office', owns: () => true } };
  const runs: Promise<unknown>[] = [];
  const inputs: { dealId: string; findings?: string[] }[] = [];
  const reports = vi.fn();
  const dispatch = checkCompletionEffects({
    installId: 'office', ready: () => true, later: (run) => { runs.push(run()); }, reports,
    responses: async (dealId, findings) => {
      inputs.push({ dealId, findings });
      return { kind: 'applied' };
    },
  });
  const reopen = () => new CheckStreams<RLine & { completionJobs?: CheckCompletionJobs }>(
    folders, 'office', () => '2026-12-09T00:00:00Z', dispatch,
  );
  const findings = ['finding-as-saved'];
  expect(() => reopen().say('d1', { pc: 'office', completionJobs: { responses: findings } }))
    .toThrow('Checking delivery');
  findings[0] = 'not the saved version';
  expect(inputs).toEqual([]);

  waiting = false;
  reopen().lines('d1');
  await Promise.all(runs);
  reopen().lines('d1');
  await Promise.all(runs);
  expect(inputs).toEqual([{ dealId: 'd1', findings: ['finding-as-saved'] }]);
  expect(reports).not.toHaveBeenCalled();
});

it('a first pass cannot bypass a refused sealed report claim', async () => {
  const { shared, folder, privateFolder } = fixture();
  const write = fs.writeFileSync;
  const refuse = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, bytes, options) => {
    if (typeof file === 'string' && path.dirname(file) === shared
      && Buffer.isBuffer(bytes) && bytes.includes(Buffer.from('"kind":"effect"'))) {
      throw Object.assign(new Error('Team folder is full'), { code: 'ENOSPC' });
    }
    write(file, bytes, options);
  });
  const report = reportRoom().find(({ name }) => name === 'Independent Engineer Report.pdf')!;
  const { ai, repo, reportCalls } = setupReports(
    (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
    { d1: [report] },
    {
      shared: folder, local: privateFolder, installId: 'office',
      checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
      reports: reportScript,
    },
  );
  await deal(repo);
  try {
    val(await ai.firstPass('d1'));
    await ai.settled();
    expect(reportCalls).toEqual([]);
  } finally {
    refuse.mockRestore();
  }
  val(await ai.checked!('d1'));
  await ai.settled();
  expect(reportCalls.length).toBeGreaterThan(0);
  await ai.close();
});

it('claims an untouched completion from exact sync-renamed bytes', async () => {
  const shared = new Mem();
  const local = new Mem();
  let owns = false;
  const install = { id: 'office', owns: () => owns };
  const office = open(shared, local, install);
  await deal(office.repo);
  val(await office.ai.firstPass('d1'));
  await office.ai.close();
  const name = shared.list().find((candidate) =>
    shared.readPublishedBytes(candidate)?.includes(Buffer.from('"done":{"items"')))!;
  const bytes = shared.readPublishedBytes(name)!;
  shared.publishExclusiveBytes(name + ' (sync copy)', bytes);
  shared.removeDurable(name);

  owns = true;
  const reopened = open(shared, local, install);
  await deal(reopened.repo);
  val(await reopened.ai.checked!('d1'));
  await reopened.ai.settled();
  expect(shared.list().filter((candidate) => candidate.startsWith('effect.'))).toHaveLength(1);
  await reopened.ai.close();
});

it('does not reread finished effect receipts as completion history grows', async () => {
  const shared = new Mem();
  const local = new Mem();
  const receipts = vi.spyOn(local, 'readPublishedBytes');
  const folders = { local, shared, binding: 'team', install: { id: 'office', owns: () => true } };
  const runs: Promise<unknown>[] = [];
  const reports = vi.fn();
  const dispatch = checkCompletionEffects({
    installId: 'office', ready: () => true, later: (run) => { runs.push(run()); }, reports,
    responses: async () => ({ kind: 'applied' }),
  });
  const stream = new CheckStreams<RLine & { completionJobs?: CheckCompletionJobs }>(
    folders, 'office', () => '2026-12-09T00:00:00Z', dispatch,
  );
  let written = 0;
  for (const rounds of [1, 20]) {
    for (; written < rounds; written++) stream.say('d1', { completionJobs: { reports: true } });
    expect(runs).toHaveLength(rounds);
    await Promise.all(runs);
    expect(stream.lines('d1')).toHaveLength(rounds);
    receipts.mockClear();
    expect(stream.lines('d1')).toHaveLength(rounds);
    expect(receipts.mock.calls.filter(([name]) => name.startsWith('effect-attempt.'))).toHaveLength(0);
    expect(reports).toHaveBeenCalledTimes(rounds);
  }
});
