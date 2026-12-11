import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memRepo } from '../adapters/memRepo';
import { MemoryFailures } from '../adapters/failures';
import { scaleMemoInput } from '../fixtures/memoScale';
import { clock, deal, describing, FA, quoted, setup, tag, val, type Call } from './aiKit';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { control } from '../../src/control';
import { fencedPattern } from './fence';
import { plainCited } from '../../src/domain/citedValue';
import { recordMatches } from './reviewKit';
import { processTimeout } from '../deadlines';

vi.setConfig(processDeadlines('testTimeout'));

const words = 'The agreement records the outstanding approval.';
const highRisks = 104;
const allFindings = 2000;
const groupSize = 20;
const groupCount = allFindings / groupSize;
const findingTitle = (index: number) => `Consent evidence number ${index}`;
const riskTitle = (index: number) => `Approval risk number ${index}`;
const isWriteUp = (call: Call) => call.prompt.includes('Write up this risk on the deal');
const isGroup = (call: Call) => call.prompt.startsWith('These are the open findings on a deal, each with')
  || call.prompt.startsWith('These are risk groups from parts');
const findings = scaleMemoInput.findings.filter(({ status }) => status === 'open');
const sources = [{ doc: FA.name, docId: FA.docId, loc: 'p. 1' }];

function groupReply(call: Call, grouped: boolean, move: boolean) {
  const groups = new Map<string, string[]>();
  for (const [, id, text] of recordMatches(call.prompt)) {
    const number = Number(id.slice(-4));
    const group = move && number === 0 ? 1 : Math.floor(number / groupSize);
    const separate = number < highRisks ? findingTitle(number) : 'Other approvals';
    const title = id.startsWith('risk_') ? text : grouped ? riskTitle(group) : separate;
    const members = groups.get(title) ?? [];
    members.push(id);
    groups.set(title, members);
  }
  return { risks: [...groups].map(([title, findings]) => ({ title, findings })) };
}

function modelReply(echo = false, grouped = false, move = () => false) {
  const seen = new Set<string>();
  return (call: Call) => {
    if (call.prompt.startsWith('Rate each of these open findings')) {
      const ratings = recordMatches(call.prompt).map(([, id]) => {
        const index = Number(id.slice(-4));
        const malformed = index % 20 === 0 && !seen.has(id);
        seen.add(id);
        return malformed ? null : { id, rating: (grouped || index < highRisks) ? 'High' : 'Low' };
      });
      return { ratings };
    }
    if (isGroup(call)) return echo ? { risks: [] } : groupReply(call, grouped, move());
    if (isWriteUp(call)) {
      const fence = fencedPattern('- [\\s\\S]*?').exec(call.prompt)?.[1];
      return {
        paragraphs: [echo ? `[Document ${fence}] ${words} [^1]` : `${words} [^1]`],
        sources: [quoted({ doc: tag(call, FA), page: 1 })],
      };
    }
    return { paragraphs: ['The documents describe the deal and its approvals.'] };
  };
}

async function seed(repo: ReturnType<typeof memRepo>, count = allFindings) {
  await deal(repo);
  const records = Array.from({ length: count }, (_, index) => ({
    ...findings[index % findings.length], dealId: 'd1', sources,
    body: findings[index % findings.length].body.map(plainCited),
    title: `${findingTitle(index)} (${findings[index % findings.length].title})`,
    id: `f_01HZZZZZZZZZZZZZZZZZZZ${String(index).padStart(4, '0')}`,
  }));
  val(await repo.transaction({
    writes: records.map((data) => ({ kind: 'finding', id: data.id, expectedRev: null, data })),
    index: { dealId: 'd1', add: records.map(({ id }) => ({ kind: 'finding', id })) },
  }));
  return records;
}

it('shares 104 fitted write-ups and invalidates only the changed stage inputs at deal scale', async ({
  onTestFinished,
}) => {
  const directory = mkdtempSync(join(tmpdir(), 'punchlist-memo-log-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const shared = nodeFolder(join(directory, 'shared'), [], 'shared');
  const first = setup(modelReply(), { d1: [FA] }, {
    shared, local: nodeFolder(join(directory, 'pc1')), installId: 'pc1',
  });
  const [changed] = await seed(first.repo);
  const original = val(await first.ai.memo('d1'));
  expect(Object.keys(original.ratings)).toHaveLength(allFindings);
  expect(first.calls.filter(isWriteUp)).toHaveLength(highRisks);
  expect(original.risks?.filter((risk) => risk.body?.[0] === `${words} [^1]`)).toHaveLength(highRisks);

  const repo = memRepo(clock, { shared: first.repo.shared });
  const peer = setup(modelReply(), { d1: [FA] }, {
    repo, shared, local: nodeFolder(join(directory, 'pc2')), installId: 'pc2',
  });
  const bytes = shared.list().reduce((total, file) => total + shared.size(file), 0);
  const started = performance.now();
  val(await peer.ai.gaps('d1'));
  const milliseconds = (performance.now() - started).toFixed(1);
  console.info(`Shared memo log: ${bytes} bytes; cold log read via gaps: ${milliseconds} ms`);
  expect(val(await peer.ai.memo('d1'))).toEqual(original);
  expect(peer.calls).toHaveLength(0);

  const data = {
    ...changed, title: 'The revised consent has no signature',
    body: [['A signature is missing.', { cite: 1, before: ' ' }]],
  };
  val(await repo.transaction({ writes: [{ kind: 'finding', id: changed.id, expectedRev: 1, data }] }));
  val(await peer.ai.memo('d1'));
  expect(peer.calls.filter(isGroup)).toHaveLength(first.calls.filter(isGroup).length);
  expect(peer.calls.filter(isWriteUp)).toHaveLength(1);

  const originalWords = describing.riskWords;
  const originalHigh = control.memo.high;
  try {
    describing.riskWords = originalWords + 1;
    peer.calls.length = 0;
    val(await peer.ai.memo('d1'));
    expect(peer.calls.filter(isWriteUp)).toHaveLength(highRisks);
    expect(peer.calls.filter(isGroup)).toHaveLength(0);
    Object.assign(control.memo, { high: 'Would change the terms on which the deal closes.' });
    peer.calls.length = 0;
    val(await peer.ai.memo('d1'));
    expect(peer.calls.filter(isWriteUp)).toHaveLength(highRisks);
    expect(peer.calls.filter(isGroup)).toHaveLength(0);
  } finally {
    describing.riskWords = originalWords;
    Object.assign(control.memo, { high: originalHigh });
  }
}, processTimeout);

it('bounds the shared log and reuses precisely the 98 unchanged write-ups after moving one finding', async ({
  onTestFinished,
}) => {
  const directory = mkdtempSync(join(tmpdir(), 'punchlist-memo-groups-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const shared = nodeFolder(join(directory, 'shared'), [], 'shared');
  const first = setup(modelReply(false, true), { d1: [FA] }, { shared, installId: 'pc1' });
  const [moved] = await seed(first.repo);
  const original = val(await first.ai.memo('d1'));
  expect(original.risks).toHaveLength(groupCount);
  expect(original.risks?.every((risk) => risk.findings.length === groupSize && risk.body?.length)).toBe(true);
  expect(first.calls.filter(isWriteUp)).toHaveLength(groupCount);

  const repo = memRepo(clock, { shared: first.repo.shared });
  let move = false;
  const peer = setup(modelReply(false, true, () => move), { d1: [FA] }, { repo, shared, installId: 'pc2' });
  const bytes = shared.list().reduce((total, file) => total + shared.size(file), 0);
  const started = performance.now();
  val(await peer.ai.gaps('d1')); // First use of the peer's lines() reader.
  const milliseconds = performance.now() - started;
  console.info(`Grouped memo log: ${bytes} bytes; cold lines(): ${milliseconds.toFixed(1)} ms`);
  expect(bytes).toBeLessThan(450_000);
  expect(milliseconds).toBeLessThan(1_000);
  expect(val(await peer.ai.memo('d1'))).toEqual(original);
  expect(peer.calls).toHaveLength(0);

  // Regroup without editing any finding so membership alone determines write-up reuse.
  const titleWords = describing.riskTitleWords;
  onTestFinished(() => { describing.riskTitleWords = titleWords; });
  describing.riskTitleWords++;
  move = true;
  const updated = val(await peer.ai.memo('d1'));
  const recomputed = peer.calls.filter(isWriteUp).map(({ prompt }) =>
    [...prompt.matchAll(/^- (Consent evidence number \d+) \(/gm)]
      .map((match) => match[1]).sort());
  expect(recomputed).toHaveLength(2);
  expect(recomputed).toEqual(expect.arrayContaining([
    Array.from({ length: 19 }, (_, index) => findingTitle(index + 1)).sort(),
    [findingTitle(0), ...Array.from({ length: 20 }, (_, index) => findingTitle(index + 20))].sort(),
  ]));
  const unchanged = (result: typeof original) => result.risks?.filter(({ title }) =>
    title !== riskTitle(0) && title !== riskTitle(1));
  expect(unchanged(updated)).toHaveLength(98);
  expect(unchanged(updated)).toEqual(unchanged(original));
  expect(updated.risks?.find(({ title }) => title === riskTitle(1))?.findings).toContain(moved.id);
}, processTimeout);

it('keeps the finding words when every write-up at scale keeps echoing its own fence code', async () => {
  const fixture = setup(modelReply(true), { d1: [FA] });
  await seed(fixture.repo);
  const result = val(await fixture.ai.memo('d1'));
  expect(result.risks).toHaveLength(allFindings);
  expect(result.risks?.every((risk) => !risk.body)).toBe(true);
  expect(fixture.calls.filter(isWriteUp).some((call) => call.prompt.includes('not a name or a source'))).toBe(true);
});

it('logs the exact original model reply after the document read rebuilds the write-up', async () => {
  const failures = new MemoryFailures();
  const model = modelReply();
  const original = (call: Call) => JSON.stringify({
    paragraphs: [[{ sentence: 'Uncited replacement prose.', cites: [2] }]],
    sources: [quoted({ doc: tag(call, FA), page: 1 })],
    extra: 'Not part of the fitted write-up',
  }, null, 2);
  const fixture = setup((call) => isWriteUp(call) ? original(call) : model(call), { d1: [FA] }, { failures });
  await deal(fixture.repo);
  const id = 'f_01HZZZZZZZZZZZZZZZZZZZ0001';
  const data = { id, dealId: 'd1', status: 'open', title: 'Pending consent', workstream: 'Legal',
    body: [['The approval is pending.', { cite: 1, before: ' ' }]], sources };
  val(await fixture.repo.transaction({
    writes: [{ kind: 'finding', id, expectedRev: null, data }],
    index: { dealId: 'd1', add: [{ kind: 'finding', id }] },
  }));
  expect(val(await fixture.ai.memo('d1')).risks).toEqual([{ title: data.title, findings: [id] }]);
  const calls = fixture.calls.filter(isWriteUp).length;
  expect(val(await fixture.ai.memo('d1')).risks).toEqual([{ title: data.title, findings: [id] }]);
  expect(fixture.calls.filter(isWriteUp)).toHaveLength(2 * calls);
  expect(failures.lines).toEqual(expect.arrayContaining([expect.objectContaining({
    reply: original(fixture.calls.filter(isWriteUp).find(({ model }) => model === 'thorough')!),
    cause: expect.stringContaining('(thorough)'),
  })]));
});

it('keeps a write-up whose only citation is an absence marker', async () => {
  const paragraph = 'The approval is not shown. [^absent]';
  const model = modelReply();
  const fixture = setup((call) => isWriteUp(call) ? { paragraphs: [paragraph], sources: [] } : model(call),
    { d1: [FA] });
  await deal(fixture.repo);
  const id = 'f_01HZZZZZZZZZZZZZZZZZZZ0001';
  const data = { id, dealId: 'd1', status: 'open', title: 'Pending consent', workstream: 'Legal',
    body: [['The approval is pending.', { cite: 1, before: ' ' }]], sources };
  val(await fixture.repo.transaction({
    writes: [{ kind: 'finding', id, expectedRev: null, data }],
    index: { dealId: 'd1', add: [{ kind: 'finding', id }] },
  }));
  expect(val(await fixture.ai.memo('d1')).risks).toEqual([
    { title: data.title, findings: [id], body: [paragraph], sources: [] },
  ]);
});

it('writes a key risk up again when a document of the deal has changed', async () => {
  const cited = { ...FA };
  const run = setup(modelReply(), { d1: [cited] });
  await seed(run.repo, highRisks);
  val(await run.ai.memo('d1'));
  const firstWriteUps = run.calls.filter(isWriteUp).length;
  expect(firstWriteUps).toBeGreaterThan(0);

  run.calls.length = 0;
  val(await run.ai.memo('d1'));
  expect(run.calls.filter(isWriteUp)).toHaveLength(0);

  cited.hash = 'changed-document-hash';
  run.calls.length = 0;
  val(await run.ai.memo('d1'));
  expect(run.calls.filter(isWriteUp)).toHaveLength(firstWriteUps);
  expect(run.calls.filter(isGroup)).toHaveLength(0);
});

it('memo cache distinguishes equal rendered finding text', async () => {
  const run = setup(modelReply(), { d1: [FA] });
  const [data] = await seed(run.repo, 1);
  const literal = ['The margin is 2.25%. [^1]'];
  const pieces = [['The margin is 2.25%.', { cite: 1, before: ' ' }]];
  async function write(body: unknown[], loc: string) {
    const stored = val(await run.repo.get('finding', data.id))!;
    val(await run.repo.transaction({
      writes: [{
        kind: 'finding', id: data.id, expectedRev: stored.rev,
        data: { ...data, body, sources: [{ ...sources[0], loc }] },
      }],
    }));
  }
  await write(literal, 'p. 1');
  val(await run.ai.memo('d1'));
  expect(run.calls.some(isWriteUp)).toBe(true);
  run.calls.length = 0;
  val(await run.ai.memo('d1'));
  expect(run.calls.some(isWriteUp)).toBe(false);

  await write(pieces, 'p. 1');
  run.calls.length = 0;
  val(await run.ai.memo('d1'));
  expect(run.calls.some(isWriteUp)).toBe(true);

  await write(pieces, 'p. 2');
  run.calls.length = 0;
  val(await run.ai.memo('d1'));
  expect(run.calls.some(isWriteUp)).toBe(true);
});
