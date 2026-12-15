import { describe, expect, it } from 'vitest';
import { coverageCandidates, coveringFinding, namedReportFinding } from '../../src/backend/findingCoverage';

type Row = { envelope: { data: Record<string, unknown> } };
const finding = (id: string, more: Record<string, unknown> = {}): Row => ({
  envelope: { data: { id, title: `Title ${id}`, body: [], status: 'open', report: 'doc1', ...more } },
});
const gone = (id: string) => ({ envelope: { data: { kind: 'finding', snapshot: { id } } } });

describe('coverageCandidates', () => {
  it('offers open advisor-report findings, one an item took included, and nothing else', () => {
    const rows = [
      finding('a'), finding('closed', { status: 'closed' }), finding('taken', { itemId: 'i1' }),
      finding('checklist', { report: undefined, itemId: 'i2' }), finding('deleted'),
    ];
    const ids = coverageCandidates(rows, [gone('deleted')]).map((c) => c.id);
    expect(ids).toEqual(['a', 'taken']);
  });

  it('does not offer a finding in two versions: it waits for a person and cannot be taken', () => {
    const row = { ...finding('c'), conflict: [{}] };
    expect(coverageCandidates([row], [])).toEqual([]);
  });

  it('shows the words of a finding stored with cited paragraphs', () => {
    const row = finding('c', { body: [['The transaction requires lender consent.', { cite: 1, before: ' ' }]] });
    expect(coverageCandidates([row], [])[0].text).toBe('The transaction requires lender consent.');
  });

  it('shows each finding with its words, without source markers', () => {
    const row = finding('w', { body: ['It rests on a report. [^1]', 'Not in the room.'] });
    expect(coverageCandidates([row], [])[0].text).toBe('It rests on a report. Not in the room.');
  });
});

type Said = { p?: unknown; workstream?: unknown; same?: unknown };
const deps = (ask: (prompt: string) => unknown, candidates: { id: string; title: string }[]) => ({
  candidates, fast: 'm', budget: 1_000_000, limit: 2_000_000, workstreams: ['Legal'],
  askSort: async (input: { prompt: string }, unusable: (t: string) => boolean | string) => {
    const reply = ask(input.prompt) as { points: Said[] };
    expect(unusable(JSON.stringify(reply))).toBeFalsy();
    return reply.points;
  },
});

describe('coveringFinding', () => {
  const point = { title: 'Constitutional documents are not addressed', text: 'No shareholders agreement' };

  it('returns the id the model names among the findings it was shown', async () => {
    const candidates = [{ id: 'f_1', title: 'X' }, { id: 'f_2', title: 'Y' }];
    const reply = () => ({ points: [{ p: 1, workstream: 'Legal', same: 'f_2' }] });
    const found = await coveringFinding(deps(reply, candidates), point);
    expect(found).toBe('f_2');
  });

  it('returns nothing when the model says none', async () => {
    const d = deps(() => ({ points: [{ p: 1, workstream: 'Legal', same: '' }] }), [{ id: 'f_1', title: 'X' }]);
    expect(await coveringFinding(d, point)).toBeUndefined();
  });

  it('asks nothing when there are no candidates', async () => {
    let calls = 0;
    const d = deps(() => { calls++; return { points: [] }; }, []);
    expect(await coveringFinding(d, point)).toBeUndefined();
    expect(calls).toBe(0);
  });

  it('refuses an id it was not shown (asked again by the shared reply check)', async () => {
    const d = { ...deps(() => ({}), [{ id: 'f_1', title: 'X' }]),
      askSort: async (_i: unknown, unusable: (t: string) => boolean | string) => {
        const bad = JSON.stringify({ points: [{ p: 1, same: 'f_999' }] });
        expect(unusable(bad)).toBeTruthy();
        return [{ p: 1, workstream: 'Legal', same: 'f_999' }];
      } };
    expect(await coveringFinding(d, point)).toBeUndefined();
  });

  it('shows the whole pool of 2,000 findings across calls and finds the covered one', async () => {
    const candidates = Array.from({ length: 2000 }, (_, k) => ({ id: `f_${k}`, title: `T${k}` }));
    const shown = new Set<string>();
    const d = { ...deps(() => ({}), candidates), budget: 4000, limit: 40_000,
      askSort: async (input: { prompt: string }) => {
        for (const m of input.prompt.matchAll(/f_\d+/g)) shown.add(m[0]);
        return [{ p: 1, workstream: 'Legal', same: input.prompt.includes('f_1999') ? 'f_1999' : '' }];
      } };
    expect(await coveringFinding(d, point)).toBe('f_1999');
    expect(shown.size).toBe(2000);
  });

  it('keeps the prompt wording general: no digits or month names beyond ids', async () => {
    let prompt = '';
    const d = deps((p) => { prompt = p; return { points: [{ p: 1, same: '' }] }; }, [{ id: 'f_1', title: 'X' }]);
    await coveringFinding(d, point);
    expect(prompt).toContain('checklist item');
    expect(prompt).not.toMatch(/issues list/i);
    expect(prompt).not.toContain('"title"');
  });
});

describe('namedReportFinding', () => {
  const rows = [finding('rep'), finding('shut', { status: 'closed' }), finding('own', { report: undefined })];
  it('is the open report finding a row already names', () => {
    expect(namedReportFinding(rows, { result: 'finding', finding: 'rep' })).toBe('rep');
  });
  it('is nothing for a closed one, a checklist one, a row that names none, or another result', () => {
    expect(namedReportFinding(rows, { result: 'finding', finding: 'shut' })).toBeUndefined();
    expect(namedReportFinding(rows, { result: 'finding', finding: 'own' })).toBeUndefined();
    expect(namedReportFinding(rows, { result: 'finding' })).toBeUndefined();
    expect(namedReportFinding(rows, { result: 'ok', finding: 'rep' })).toBeUndefined();
    expect(namedReportFinding(rows, undefined)).toBeUndefined();
  });
});
