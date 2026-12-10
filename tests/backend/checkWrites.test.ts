import { item, open, refuseCompletion } from './checkWritesKit';
import { pendingReadback } from './pendingReadback';
import { checkCompletionEffects, type CheckCompletionJobs } from '../../src/backend/checkCompletionEffects';
import { readSealedSave, sealedPayload } from '../../src/backend/sealedSave';
import { CheckStreams } from '../../src/backend/checkStream';
import type { RLine } from '../../src/backend/rounds';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './sharedFolderAdapterKit';
import { expect, it, vi } from 'vitest';
import { checkLines, deal, doc, finding, itemsIn, Mem, setup, val } from './reviewKit';
import { room as reportRoom, script as reportScript, setupReports } from './reportsFixtures';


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
  const { folder: shared, privateFolder: local, shared: directory } = fixture();
  const refusal = refuseCompletion(directory);
  const { ai, repo } = open(shared, local);
  await deal(repo);
  const result = await ai.firstPass('d1').finally(() => refusal.mockRestore());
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
  const retry = vi.spyOn(ai, 'retryCheckSave');
  const result = ai.firstPass('d1');
  try {
    await vi.waitFor(async () => {
      const status = val(await ai.checked!('d1'));
      expect(status.delivery?.saves).toMatchObject([{ state: 'checking' }]);
      expect(status.at).toBeNull();
    });
    const id = val(await ai.checked!('d1')).delivery!.saves[0].id;
    expect(await ai.retryCheckSave!('d1', id)).toMatchObject({
      ok: true, value: { status: 'pending', delivery: { saves: [{ id, state: 'checking' }] } },
    });
    expect(retry).toHaveBeenCalledExactlyOnceWith('d1', id);
  } finally {
    waiting = false;
  }
  val(await result);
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
  const run = office.ai.firstPass('d1');
  const peer = open(shared, new Mem(), { id: 'peer', owns: () => true });
  try {
    await vi.waitFor(async () => {
      const status = val(await office.ai.checked!('d1'));
      expect(status.delivery?.saves).toMatchObject([{ state: 'checking' }]);
    });
    expect(claims()).toHaveLength(0);
    val(await peer.ai.checked!('d1'));
    expect(claims()).toHaveLength(0);
  } finally {
    waiting = false;
    await peer.ai.close();
  }
  val(await run);
  await office.ai.settled();
  await office.ai.close();
  expect(claims()).toHaveLength(1);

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
  expect(reopen().say('d1', { pc: 'office', completionJobs: { responses: findings } }))
    .toMatchObject({ status: 'pending' });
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

it.each([
  { label: 'join', row: '"member":', modelBefore: false },
  { label: 'claim', row: '"claim":', modelBefore: false },
  { label: 'release', row: '"release":', modelBefore: true },
  { label: 'item settle', row: '"item":"model"', modelBefore: true },
  { label: 'round completion', row: '"done":{"items"', modelBefore: true },
])('waits for $label before advancing the round', async ({ row, modelBefore }) => {
  const shared = new Mem();
  const gate = pendingReadback(shared, row);
  const { ai, repo, calls, agentCalls } = open(shared);
  const retry = vi.spyOn(ai, 'retryCheckSave');
  const writes = vi.spyOn(CheckStreams.prototype, 'say');
  await deal(repo);
  let finished = false;
  const work = ai.firstPass('d1').finally(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(gate.names).toHaveLength(1));
    const checked = val(await ai.checked!('d1'));
    expect(checked.at).toBeNull();
    expect(checked.delivery?.saves).toMatchObject([{ state: 'checking' }]);
    expect(finished).toBe(false);
    expect(calls.length + agentCalls.length > 0).toBe(modelBefore);
  } finally {
    gate.reveal();
    await work;
    await ai.close();
  }
  expect(val(await work).gaps).toEqual([{ title: item.text }]);
  const save = readSealedSave(shared.readPublishedBytes(gate.names[0])!);
  const original = JSON.parse(sealedPayload(save).toString());
  expect(checkLines(shared)).toContainEqual(original);
  const retained = writes.mock.results.filter(({ value }) => value?.status === 'pending' && value.id === save.saveId);
  expect(retained).toHaveLength(1);
  expect(gate.names).toHaveLength(1);
  expect(retry).not.toHaveBeenCalled();
});

it('waits for the saved verdict before finishing a deep check', async () => {
  const shared = new Mem();
  const gate = pendingReadback(shared, '"verified":');
  const { ai, repo, verifyCalls } = open(shared);
  const retry = vi.spyOn(ai, 'retryCheckSave');
  await deal(repo);
  val(await ai.firstPass('d1'));
  const source = doc(1, 'Financial Model.pdf');
  await finding(repo, 'f_01HZZZZZZZZZZZZZZZZZZZZ110', 'Audit exception', {
    sources: [{ docId: source.docId, doc: source.name, loc: 'p. 1' }],
  });
  const writes = vi.spyOn(CheckStreams.prototype, 'say');
  const work = ai.checkAll({ dealId: 'd1', deep: true });
  let held = false;
  try {
    await vi.waitFor(() => expect(gate.names).toHaveLength(1));
    const verdict = writes.mock.calls.findIndex(([, row]) => row.verified);
    expect(verdict).toBeGreaterThanOrEqual(0);
    expect(writes.mock.calls.slice(verdict + 1).some(([, row]) => 'release' in row)).toBe(false);
    expect(verifyCalls).toHaveLength(1);
    expect(val(await ai.checked!('d1')).delivery?.saves).toMatchObject([{ state: 'checking' }]);
    held = true;
  } finally {
    gate.reveal();
    if (held) await work;
    await ai.close();
  }
  val(await work);
  expect(verifyCalls).toHaveLength(1);
  expect(checkLines(shared).filter(({ verified }) => verified)).toHaveLength(1);
  expect(retry).not.toHaveBeenCalled();
});

it('close waits for its original left record after stopping the watcher', async () => {
  const shared = new Mem();
  const leftGate = pendingReadback(shared, '"left":');
  const { ai, repo, svc } = open(shared);
  let resolve!: () => void;
  const answer = new Promise<void>((done) => { resolve = done; });
  let asked = false;
  const script = svc.script;
  svc.script = async (call) => {
    if (call.prompt.includes(item.text) && !asked) {
      asked = true;
      await answer;
    }
    return script(call);
  };
  const retry = vi.spyOn(ai, 'retryCheckSave');
  await deal(repo);
  const check = ai.firstPass('d1');
  let close: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(asked).toBe(true));
    close = ai.close();
    await vi.waitFor(() => expect(leftGate.names).toHaveLength(1));
    const tick = new Promise<boolean>((done) => setTimeout(() => done(false), 20));
    expect(await Promise.race([close.then(() => true), tick])).toBe(false);
  } finally {
    resolve();
    leftGate.reveal();
    await close;
    await check;
  }
  expect(checkLines(shared).filter(({ left }) => left)).toHaveLength(1);
  expect(retry).not.toHaveBeenCalled();
});

it('the round watcher does not say a second completion while the first waits for proof', async () => {
  const shared = new Mem();
  const gate = pendingReadback(shared, '"done":{"items"');
  const { ai, repo } = setup(
    (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
    { d1: [doc(1, 'Financial Model.pdf')] },
    {
      shared, timing: { watch: 10 },
      checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
    },
  );
  const say = vi.spyOn(CheckStreams.prototype, 'say');
  const retry = vi.spyOn(ai, 'retryCheckSave');
  await deal(repo);
  const run = ai.firstPass('d1');
  try {
    await vi.waitFor(() => expect(gate.names.length).toBeGreaterThan(0));
    await new Promise<void>((done) => setTimeout(done, 50));
    expect(gate.names).toHaveLength(1);
  } finally {
    gate.reveal();
    await run;
    await ai.close();
  }
  val(await run);
  expect(say.mock.calls.filter(([, row]) => row.done)).toHaveLength(1);
  expect(retry).not.toHaveBeenCalled();
});

it('waits for the private commit receipt even when the shared bytes are already exact', async () => {
  const shared = new Mem();
  const local = new Mem();
  const publish = local.writeDurable.bind(local);
  let blocked = true;
  let rejected = 0;
  const fail = vi.spyOn(local, 'writeDurable').mockImplementation((name, bytes) => {
    if (blocked && name.startsWith('committed-pending-save-')) {
      rejected++;
      throw new Error('Private commit receipt is not writable');
    }
    publish(name, bytes);
  });
  const { ai, repo, all } = open(shared, local);
  await deal(repo);
  let finished = false;
  const work = ai.firstPass('d1').finally(() => { finished = true; });
  try {
    await vi.waitFor(() => expect(rejected).toBeGreaterThan(1));
    expect(val(await ai.checked!('d1')).delivery?.saves).toMatchObject([{ state: 'checking' }]);
    expect(checkLines(shared).map((row) => Object.keys(row))).toContainEqual(expect.arrayContaining(['opening']));
    expect(checkLines(shared)).toHaveLength(1);
    expect(all).toHaveLength(0);
    expect(finished).toBe(false);
  } finally {
    blocked = false;
    fail.mockRestore();
    await work;
    await ai.close();
  }
  val(await work);
});
