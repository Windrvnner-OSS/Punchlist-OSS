// @vitest-environment node
// #52, #53, #54: a closed finding is reassessed by a check, never reopened, and a new problem found on its item is
// raised as a new finding that names the closed one (linking design, section 6).
import { describe, it, expect } from 'vitest';
import { expectOk } from '../expectOk';
import { docsHash, findingIdFor } from '../../src/backend/rounds';
import { memRepo } from '../adapters/memRepo';
import {
  setup, clock, doc, val, deal, finding, itemsIn, Mem, OK, checkLines, agentReads, type Call,
} from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'margin'] });
const list = () => ({ broad: [{ id: 'c1', text: 'Margin agrees between the documents' }], product: [], sector: [] });
const closedAsk = (c: Call) => c.prompt.includes('a person has closed it');
const stored = async (repo: any, id: string) => val<any>(await repo.get('finding', id)).envelope.data;
const raising = (c: Call) => ({ items: itemsIn(c).map((it) => (it.text.includes('Margin')
  ? { id: it.tag, result: 'finding', title: 'Margin differs', workstream: 'Legal', body: ['It differs. [^1]'],
    sources: [{ doc: FA.docId, page: 1 }] }
  : { id: it.tag, ...OK(c) })) });
const flagC1 = (it: { text: string }) => (it.text.includes('Margin') ? 'finding' as const : undefined);
const close = async (repo: any, id: string) => {
  const found = val<any>(await repo.get('finding', id));
  val(await repo.transaction({ writes: [{ kind: 'finding', id,
    data: { ...found.envelope.data, status: 'closed' }, expectedRev: found.rev }] }));
};

describe('#52 Check again once every finding is closed', () => {
  it('a deep Check again on a deal whose only finding is closed reassesses it', async () => {
    const s = setup(raising, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: list,
      flags: flagC1, agent: agentReads({ d1: [FA] }, flagC1), verify: () => ({ stands: false }) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const rows = val(await s.ai.checklist('d1'));
    expect(rows[0].result).toBe('finding'); // precondition: the first pass raised a finding for the item
    await close(s.repo, rows[0].findingId!);
    const result = await s.ai.checkAll({ dealId: 'd1', deep: true });
    expectOk(result);
    expect(s.verifyCalls.filter(closedAsk).length).toBeGreaterThan(0);
    expect(await stored(s.repo, rows[0].findingId!)).toMatchObject({ status: 'closed', updated: true });
  });

  it('a deal with only a manually created closed finding and no checklist is still checked on request', async () => {
    const s = setup((c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] },
      { shared: new Mem(), installId: 'pc', verify: () => ({ stands: false }) });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Margin differs', {
      status: 'closed', sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }],
    });
    const result = await s.ai.checkAll({ dealId: 'd1', deep: true });
    expectOk(result);
    expect(s.verifyCalls.filter(closedAsk).length).toBe(1);
  });
});

describe('#53 a resumed check does not re-link a closed finding to a new problem', () => {
  it('control: with no earlier finding the same first pass raises one open finding', async () => {
    const s = setup(raising, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: list,
      flags: flagC1, agent: agentReads({ d1: [FA] }, flagC1) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    const all = val<any[]>(await s.repo.list('finding', 'd1')).map((l) => l.envelope.data);
    expect(all.filter((f) => f.status === 'open')).toHaveLength(1);
  });

  it('keeps the closed finding closed and raises a new open finding that refers to it', async () => {
    const s = setup(raising, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: list,
      flags: flagC1, agent: agentReads({ d1: [FA] }, flagC1) });
    await deal(s.repo);
    // The persisted intermediate state: the round's finding written (and closed by a person), no check line yet.
    const old = findingIdFor('d1', docsHash([FA.docId]), 'c1');
    await finding(s.repo, old, 'Margin differs', { itemId: 'c1', status: 'closed' });
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    const all = val<any[]>(await s.repo.list('finding', 'd1')).map((l) => l.envelope.data);
    const open = all.filter((f) => f.status === 'open');
    expect(all.find((f) => f.id === old).status).toBe('closed');
    expect(open).toHaveLength(1);
    expect(open[0].earlier ?? open[0].earlierId ?? JSON.stringify(open[0])).toContain(old);
  });
});

describe('#54 a deferred reassessment warning on a closed finding in two versions', () => {
  it('is applied once the versions are resolved with Closed kept, not paid unapplied', async () => {
    const repo = memRepo(clock);
    const shared = new Mem();
    const s = setup((c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] },
      { shared, installId: 'pc', checklist: list, repo,
      verify: (c) => ({ stands: !closedAsk(c) }) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const base = { status: 'closed', sources: [{ doc: FA.name, loc: 'p. 2', docId: FA.docId }] };
    await finding(s.repo, 'f_c', 'Margin differs', base);
    // a concurrent note edit on another PC puts the closed finding in two versions
    const data = (await stored(s.repo, 'f_c'));
    repo.peer.edit('finding', 'f_c', { ...data, note: 'peer note' }, {
      by: 'sroe', from: 'PC B', at: clock(),
    });
    await repo.sync();
    expect(((await repo.get('finding', 'f_c')) as any).value.conflict?.length).toBeGreaterThan(0);
    // a deep check reports that the documents show the problem again: the mark is owed, the finding is in two versions
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    const lines = () => checkLines(shared) as any[];
    expect(lines().filter((l) => l.owed)).toHaveLength(1); // precondition: the warning is owed, not lost
    // a person resolves the versions and keeps Closed
    const cur: any = ((await repo.get('finding', 'f_c')) as any).value;
    val(await repo.transaction({ writes: [{
      kind: 'finding', id: 'f_c', data: cur.envelope.data,
      expectedRev: cur.rev, resolves: cur.conflict.map((v: any) => v.id),
    }] }));
    await s.ai.responses?.('d1');
    val(await s.ai.firstPass('d1')); // debt processing runs with every pass
    await s.ai.settled();
    const after = await stored(s.repo, 'f_c');
    expect(lines().filter((l) => l.paid), 'a paid line means the debt was settled').toHaveLength(1);
    expect(after).toMatchObject({ status: 'closed', updated: true });
  });
});
