// @vitest-environment node
// Which workstream each item of a checklist being brought in gets: kept from the list it replaces, placed by an
// exact heading, matched by the model, or sent to Other when the model could not place it.
import { describe, expect, it } from 'vitest';
import { askedItems, planWorkstreams, withWorkstreams } from '../../src/app/checklistWorkstreams';
import { ok } from '../../src/domain/result';

const LIST = ['Legal', 'Real Estate', 'Other'];
const answer = (rows: { at: number; workstream: string }[]) => ok(rows);

describe('asking the model for workstreams', () => {
  it('asks only for items with no kept workstream and no heading that names one', () => {
    const items = [
      { text: 'Leases are signed' },
      { text: 'Title is clear', section: 'Real Estate' },
      { text: 'Board minutes', section: 'Corporate', subsection: 'Legal' },
      { text: 'Audit is clean', section: 'Corporate' },
    ];
    const current = [{ text: 'leases are signed.', workstream: 'Real Estate' }];
    const plan = planWorkstreams(items, current);
    expect([...plan.kept]).toEqual([[0, 'Real Estate']]);
    expect(plan.ask).toEqual([3]);
    expect(askedItems(items, plan)).toEqual([{ text: 'Audit is clean', section: 'Corporate', subsection: undefined }]);
  });

  it('keeps the workstream of an item that was reworded when the file still has its old wording', () => {
    const current = [{ text: 'Confirm the lease', was: 'Lease?', workstream: 'Real Estate' }];
    expect(planWorkstreams([{ text: 'Lease?' }], current).kept.get(0)).toBe('Real Estate');
  });

  it('gives the matched workstream, and Other to an item the model left unplaced', () => {
    const items = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
    const plan = planWorkstreams(items);
    const got = withWorkstreams(items, plan, answer([{ at: 0, workstream: 'Legal' }]), LIST);
    expect(got.map((item) => item.workstream)).toEqual(['Legal', 'Other', 'Other']);
  });

  it('leaves an item blank when the model was not asked or failed, and when the list has no Other', () => {
    const items = [{ text: 'a' }, { text: 'b' }];
    const plan = planWorkstreams(items);
    expect(withWorkstreams(items, plan, null, LIST).map((item) => item.workstream)).toEqual([undefined, undefined]);
    const failed = { ok: false as const, error: { kind: 'failed' as const, message: 'no' } };
    expect(withWorkstreams(items, plan, failed, LIST).map((item) => item.workstream)).toEqual([undefined, undefined]);
    expect(withWorkstreams(items, plan, answer([]), ['Legal']).map((item) => item.workstream))
      .toEqual([undefined, undefined]);
  });

  it('plans 2,400 items across 100 sections without asking about the ones a heading or the list settles', () => {
    const items = Array.from({ length: 2400 }, (_, at) => ({
      text: `Item ${at} is in place`, section: at % 24 === 0 ? 'Legal' : `Section ${at % 100}`,
    }));
    const current = items.slice(0, 600).map((item) => ({ ...item, workstream: 'Real Estate' }));
    const plan = planWorkstreams(items, current);
    expect(plan.kept.size).toBe(600);
    expect(plan.ask).toHaveLength(2400 - 600 - items.slice(600).filter((item) => item.section === 'Legal').length);
  });
});
