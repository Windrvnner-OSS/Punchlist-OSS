// @vitest-environment node
// Where deleting a finding goes back to: the page left for a finding page, kept by the app with no window (#1408).
import { describe, it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { PageBeforeFinding } from '../../src/app/findingBack';
import { pageHash } from '../../src/app/state';
import { memRepo, disk } from '../adapters/memRepo';

const dealId = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const otherDeal = 'd_01HZZZZZZZZZZZZZZZZZZZZZZY';
const findingA = `f_01HZZZZZZZZZZZZZZZZZZZZZZA`;
const findingB = `f_01HZZZZZZZZZZZZZZZZZZZZZZB`;
const at = (hash: string) => `https://app.example/index.html#${hash}`;
const clock = { now: () => '2026-11-19T10:00:00.000Z' };
const fsStub = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };
let sequence = 0;
const ids = { next: (kind: string) => `${kind}_01HZZZZZZZZZZZZZZZZ${String(sequence++).padStart(7, '0')}` };

// the rule as it stood in src/ui/nav.ts: raw hashes seen by a hashchange listener
function oldRule() {
  let beforeFinding = '';
  return {
    changed(oldHash: string) { if (!oldHash.startsWith('finding-')) beforeFinding = oldHash; },
    after: (id: string) => (beforeFinding === pageHash('checklist', id) ? beforeFinding : pageHash('findings', id)),
  };
}

describe('the page before a finding', () => {
  it('is the Findings page when nothing was recorded', () => {
    expect(new PageBeforeFinding().after(dealId)).toBe(pageHash('findings', dealId));
  });

  it('is the Checklist when a finding was opened from it, and stepping between findings keeps it', () => {
    const back = new PageBeforeFinding();
    back.leftAddress(at(pageHash('checklist', dealId)));
    back.leftAddress(at(`finding-${dealId}-${findingA}`));
    back.leftAddress(at(`finding-${dealId}-${findingB}`));
    expect(back.after(dealId)).toBe(pageHash('checklist', dealId));
  });

  it('is the Findings page when the Checklist was of another deal, or the finding was opened elsewhere', () => {
    const back = new PageBeforeFinding();
    back.leftAddress(at(pageHash('checklist', otherDeal)));
    expect(back.after(dealId)).toBe(pageHash('findings', dealId));
    back.leftAddress(at(pageHash('qa', dealId)));
    expect(back.after(dealId)).toBe(pageHash('findings', dealId));
  });

  it('a Store with no window records route changes and answers the back target', async () => {
    const options = { latency: [0, 0] as [number, number] };
    const repo = memRepo(clock.now, disk());
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    }, []);
    expect(store.afterDeletingFinding(dealId)).toBe(pageHash('findings', dealId));
    store.leftAddress(at(pageHash('checklist', dealId)));
    expect(store.afterDeletingFinding(dealId)).toBe(pageHash('checklist', dealId));
  });

  it('agrees with the old listener over 2,000 random hash changes', () => {
    const pages = ['overview', 'deal', 'checklist', 'qa'];
    const hashes = [
      ...[dealId, otherDeal].flatMap((d) => pages.map((p) => `${p}-${d}`)),
      `finding-${dealId}-${findingA}`, `finding-${dealId}-${findingB}`, `finding-${otherDeal}-${findingA}`,
      `q-${dealId}-q_01HZZZZZZZZZZZZZZZZZZZZZZZ`, 'chat', `chat-${dealId}`, `chat-${dealId}-c1234`,
      'deals', 'nonsense', 'finding-garbage', 'checklist-garbage', '',
    ];
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed % n;
    };
    const old = oldRule();
    const next = new PageBeforeFinding();
    let current = '';
    for (let step = 0; step < 2000; step++) {
      const target = hashes[random(hashes.length)];
      old.changed(current);
      next.leftAddress(at(current));
      current = target;
      for (const id of [dealId, otherDeal]) expect(next.after(id), `step ${step} after ${current}`).toBe(old.after(id));
    }
  });
});
