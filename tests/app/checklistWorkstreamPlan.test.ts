// @vitest-environment node
// Which workstream each item of a checklist being brought in gets: placed by an exact heading, kept from the list it
// replaces, matched by the model, or sent to Other when the model judged it and could not place it.
import { describe, expect, it } from 'vitest';
import { askedItems, planWorkstreams, withWorkstreams } from '../../src/app/checklistWorkstreams';
import { ok } from '../../src/domain/result';

const LIST = ['Legal', 'Real Estate', 'Other'];
const answer = (matches: { at: number; workstream: string }[], missed?: { kind: 'failed'; at: number[] }) =>
  ok({ matches, ...(missed ? { missed } : {}) });

describe('asking the model for workstreams', () => {
  it('places an item by its heading or its earlier match, and asks only about the rest', () => {
    const items = [
      { text: 'Leases are signed' },
      { text: 'Title is clear', section: 'real estate' },
      { text: 'Board minutes', section: 'Corporate', subsection: 'Legal' },
      { text: 'Audit is clean', section: 'Corporate' },
    ];
    const current = [{ text: 'leases are signed.', workstream: 'Real Estate' }];
    const plan = planWorkstreams(items, current);
    expect([...plan.kept]).toEqual([[0, 'Real Estate'], [1, 'Real Estate'], [2, 'Legal']]);
    expect(plan.ask).toEqual([3]);
    expect(askedItems(items, plan)).toEqual([{ text: 'Audit is clean', section: 'Corporate', subsection: undefined }]);
  });

  it('keeps each row\'s own match when one wording is held under two headings', () => {
    const current = [
      { text: 'Provide certificates', section: 'Corporate', workstream: 'Legal' },
      { text: 'Provide certificates', section: 'Project Land', workstream: 'Real Estate' },
    ];
    const items = [
      { text: 'Provide certificates', section: 'Project Land' }, { text: 'Provide certificates', section: 'Corporate' },
      { text: 'Provide certificates', section: 'Treasury' },
    ];
    const plan = planWorkstreams(items, current);
    expect([...plan.kept]).toEqual([[0, 'Real Estate'], [1, 'Legal']]);
    expect(plan.ask).toEqual([2]);
  });

  it('asks about a row whose wording is held twice when only the other row has a match', () => {
    const current = [
      { text: 'Provide certificates', section: 'Corporate', workstream: 'Legal' },
      { text: 'Provide certificates', section: 'Project Land' },
    ];
    const plan = planWorkstreams([{ text: 'Provide certificates', section: 'Project Land' }], current);
    expect([...plan.kept]).toEqual([]);
    expect(plan.ask).toEqual([0]);
  });

  it('prefers a current wording over the earlier wording another item was reworded from', () => {
    const current = [
      { text: 'Provide the lease', workstream: 'Real Estate' },
      { text: 'Provide all leases', was: 'Provide the lease', workstream: 'Legal' },
    ];
    expect(planWorkstreams([{ text: 'Provide the lease' }], current).kept.get(0)).toBe('Real Estate');
  });

  it('keeps the workstream of an item that was reworded when the file still has its old wording', () => {
    const current = [{ text: 'Confirm the lease', was: 'Lease?', workstream: 'Real Estate' }];
    expect(planWorkstreams([{ text: 'Lease?' }], current).kept.get(0)).toBe('Real Estate');
  });

  it('tells apart items reworded from one wording by their headings, and asks about the wording alone', () => {
    const current = [
      { text: 'Certificates', was: 'Provide certificates', section: 'Corporate', workstream: 'Legal' },
      { text: 'Land titles', was: 'Provide certificates', section: 'Project Land', workstream: 'Real Estate' },
    ];
    const items = [
      { text: 'Provide certificates', section: 'Project Land' },
      { text: 'Provide certificates', section: 'Corporate' },
      { text: 'Provide certificates', section: 'Treasury' },
    ];
    const plan = planWorkstreams(items, current);
    expect([0, 1, 2].map((at) => plan.kept.get(at))).toEqual(['Real Estate', 'Legal', undefined]);
    expect(plan.ask).toEqual([2]);
  });

  it('gives the matched workstream, and Other to an item the model judged and could not place', () => {
    const items = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
    const plan = planWorkstreams(items);
    const got = withWorkstreams(items, plan, answer([{ at: 0, workstream: 'Legal' }]), LIST);
    expect(got.map((item) => item.workstream)).toEqual(['Legal', 'Other', 'Other']);
  });

  it('leaves the items a reply missed blank, and fills the rest', () => {
    const items = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
    const plan = planWorkstreams(items);
    const reply = answer([{ at: 0, workstream: 'Legal' }], { kind: 'failed', at: [1] });
    const got = withWorkstreams(items, plan, reply, LIST);
    expect(got.map((item) => item.workstream)).toEqual(['Legal', undefined, 'Other']);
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

  it('plans 2,400 items across 100 sections, asking only about those no heading or earlier match settles', () => {
    const items = Array.from({ length: 2400 }, (_, at) => ({
      text: `Item ${at} is in place`, section: at % 24 === 0 ? 'Legal' : `Section ${at % 100}`,
    }));
    const current = items.slice(0, 600).map((item) => ({ ...item, workstream: 'Real Estate' }));
    const plan = planWorkstreams(items, current);
    const headed = items.filter((item) => item.section === 'Legal').length;
    expect(plan.kept.size).toBe(600 + items.slice(600).filter((item) => item.section === 'Legal').length);
    expect(plan.kept.size + plan.ask.length).toBe(2400);
    expect(headed).toBe(100);
  });
});
