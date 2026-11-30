// @vitest-environment node
// An advisor report read that does not finish keeps its issues and is read again (#1212, docs/decisions.md, Findings).
import { describe, it, expect } from 'vitest';
import { sweep, stateOf, type Issue, type Known } from '../../src/backend/reports';
import { reportFindingId } from '../../src/backend/reportsKit';
import { room, readReply, kit, raisedTitles } from './reportsFixtures';

describe('an advisor report read that does not finish (#1212)', () => {
  const name = 'Independent Engineer Report.pdf';
  const docs = () => room().filter((d) => d.name === name);
  const titles = (n: number) => Array.from({ length: n }, (_, i) => `Engineering issue number ${i + 1}`);
  const cutWith = (issues: unknown[], rest: Record<string, unknown> = {}) =>
    Object.assign(new Error('cut'), { code: 'cutoff', partial: { advisor: 'the advisor', issues, ...rest } });
  type Asked = { kind: string; prompt: string; name: string };
  /** the stand-in model's reply, cut once its rows (a listed finding comes back as a short one) pass `budget` */
  const bySize = (all: string[], budget: number) => ({ kind, prompt, name: file }: Asked) => {
    if (kind !== 'report') return undefined;
    const reply = readReply(prompt, file, all);
    const rows: unknown[] = [];
    let size = 0;
    for (const row of reply.issues) {
      size += JSON.stringify(row).length;
      if (size > budget) return cutWith([...rows, { title: 'the row the cut fell in' }]);
      rows.push(row);
    }
    return reply;
  };

  it('a reply with no issues list is not a finished read; an empty list is', async () => {
    const thin = kit(docs(), { answer: ({ kind }) => (kind === 'report' ? { report: true } : undefined) });
    await sweep(thin.k);
    expect(stateOf(thin.log).read.size).toBe(0);
    expect(stateOf(thin.log).tries('read', docs()[0].docId)).toBe(1);
    const none = kit(docs(), { answer: ({ kind }) => (kind === 'report' ? { advisor: 'a', issues: [] } : undefined) });
    await sweep(none.k);
    expect(stateOf(none.log).read.get(docs()[0].docId)?.issues).toEqual([]);
  });

  it.each([[null], ['none'], [{}], ['Issue one; issue two'], [{ a: 1 }]])(
    'an issues value that is not a list (%j) is a thin reply, not a finished read', async (issues) => {
      const answer = ({ kind }: Asked) => (kind === 'report' ? { advisor: 'a', issues } : undefined);
      const { k, log } = kit(docs(), { answer });
      await sweep(k);
      expect(stateOf(log).read.size).toBe(0);
      expect(stateOf(log).tries('read', docs()[0].docId)).toBe(1);
    },
  );

  it('a reply cut off in its last issue keeps the issues before it, and the next read finds them covered', async () => {
    const all = titles(7);
    let cut = true;
    const { k, findings, calls, log } = kit(docs(), {
      answer: ({ kind, prompt, name: file }) => {
        if (kind !== 'report') return undefined;
        const reply = readReply(prompt, file, all);
        if (!cut) return reply;
        cut = false;
        return cutWith([...reply.issues.slice(0, 6), { title: all[6].slice(0, 12) }]);
      },
    });
    await sweep(k);
    expect(raisedTitles(findings)).toEqual(all.slice(0, 6));
    await sweep(k);
    expect(raisedTitles(findings)).toEqual(all);
    expect(calls.filter((c) => c.kind === 'report').length).toBe(2);
    expect(stateOf(log).read.get(docs()[0].docId)?.issues.length).toBe(7);
  });

  it('a prefix that names a finding it was not shown raises nothing, and a cut before the issues makes no progress',
    async () => {
      const bad = kit(docs(), {
        answer: ({ kind }) => (kind === 'report'
          ? cutWith([{ title: 'A', covered: 'not an id', sources: [] }, { title: 'B' }]) : undefined),
      });
      await sweep(bad.k);
      expect(raisedTitles(bad.findings)).toEqual([]);
      const early = kit(docs(), { answer: ({ kind }) => (kind === 'report' ? cutWith([]) : undefined) });
      await sweep(early.k);
      expect(raisedTitles(early.findings)).toEqual([]);
      expect(stateOf(early.log).tries('read', docs()[0].docId)).toBe(1);
    });

  it('two issues with one title keep their own findings when the read resumes after a cut', async () => {
    const same = ['Inverter warranty is short', 'Inverter warranty is short'];
    const id = (n: number) => `f_${docs()[0].docId}_${same[0]}_${n}`;
    const row = (text: string) => ({
      title: same[0], workstream: 'Technical', body: [text], sources: [{ doc: docs()[0].docId, page: 3, quote: text }],
    });
    let first = true;
    const { k, findings } = kit(docs(), {
      answer: ({ kind }) => {
        if (kind !== 'report') return undefined;
        if (first) {
          first = false;
          return cutWith([row('first wording'), { title: 'cut here' }]);
        }
        return { advisor: 'a', issues: [{ covered: id(1), sources: [] }, row('second wording')] };
      },
    });
    await sweep(k);
    await sweep(k);
    expect([...findings.keys()].sort()).toEqual([id(1), id(2)]);
  });

  it('a read that did not finish asks for another sweep while it has tries left, and not on its last', async () => {
    const cut = ({ kind }: Asked) => (kind === 'report' ? cutWith([{ title: 'A' }, { title: 'B' }]) : undefined);
    const { k } = kit(docs(), { answer: cut });
    let again = 0;
    k.again = () => {
      again++;
    };
    for (let sweeps = 0; sweeps < 3; sweeps++) await sweep(k);
    expect(again).toBe(2);
  });

  it('a resumed read that omits the covered finding still gives a distinct same-title issue its own finding',
    async () => {
      const title = 'Inverter warranty is short';
      const row = (text: string) => ({
        title, workstream: 'Technical', body: [text], sources: [{ doc: docs()[0].docId, page: 3, quote: text }],
      });
      let first = true;
      const { k, findings } = kit(docs(), {
        answer: ({ kind }) => {
          if (kind !== 'report') return undefined;
          if (first) {
            first = false;
            return cutWith([row('first wording'), { title: 'cut here' }]);
          }
          return { advisor: 'a', issues: [row('a different issue')] };
        },
      });
      await sweep(k);
      await sweep(k);
      const bodies = [...findings.values()].map((f) => f.issue?.body[0]).sort();
      expect(bodies).toEqual(['a different issue', 'first wording']);
    });

  it('seven issues of one title keep seven findings when a cut after six is resumed', async () => {
    const title = 'Inverter warranty is short';
    const id = (n: number) => `f_${docs()[0].docId}_${title}_${n}`;
    const row = (n: number) => ({
      title, workstream: 'Technical', body: [`wording ${n}`],
      sources: [{ doc: docs()[0].docId, page: 3, quote: `q${n}` }],
    });
    const six = [1, 2, 3, 4, 5, 6].map(row);
    let first = true;
    const { k, findings } = kit(docs(), {
      answer: ({ kind }) => {
        if (kind !== 'report') return undefined;
        if (first) {
          first = false;
          return cutWith([...six, { title: 'cut here' }]);
        }
        const covered = [1, 2, 3, 4, 5, 6].map((n) => ({ covered: id(n), sources: [] }));
        return { advisor: 'a', issues: [...covered, row(7)] };
      },
    });
    await sweep(k);
    await sweep(k);
    expect([...findings.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6, 7].map(id).sort());
    expect(findings.get(id(7))?.issue?.body[0]).toBe('wording 7');
  });

  it('a known issue the model gives again as a new row becomes a second finding, never a lost one', async () => {
    const title = 'Inverter warranty is short';
    const first = `f_${docs()[0].docId}_${title}_1`;
    const found = new Map<string, Known & { issue?: Issue }>([[first, { id: first, title }]]);
    const row = {
      title, workstream: 'Technical', body: ['the same issue again'],
      sources: [{ doc: docs()[0].docId, page: 3, quote: 'again' }],
    };
    const answer = ({ kind }: Asked) => (kind === 'report' ? { advisor: 'a', issues: [row] } : undefined);
    const { k, findings } = kit(docs(), { findings: found, answer });
    await sweep(k);
    expect([...findings.keys()].sort()).toEqual([first, `f_${docs()[0].docId}_${title}_2`]);
  });

  it('a covered finding at ordinal 4 is its own when 1, 2 and 4 are the only ones known', async () => {
    const title = 'Inverter warranty is short';
    const id = (n: number) => `f_${docs()[0].docId}_${title}_${n}`;
    const found = new Map<string, Known & { issue?: Issue }>(
      [1, 2, 4].map((n) => [id(n), { id: id(n), title }] as const),
    );
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: [{ covered: id(4), sources: [] }] } : undefined);
    const { k, log } = kit(docs(), { findings: found, answer });
    await sweep(k);
    expect(stateOf(log).read.get(docs()[0].docId)?.issues).toEqual([{ title, finding: id(4) }]);
  });

  it('titles that differ only in case or spacing share their ordinals when the own findings are found', async () => {
    const titles = ['Inverter warranty is short', 'inverter warranty is short', 'Inverter  Warranty is short'];
    const id = (title: string, n: number) => reportFindingId('d1', docs()[0].docId, title, n);
    const found = new Map<string, Known & { issue?: Issue }>(
      [[titles[0], 1], [titles[1], 2], [titles[2], 4]].map(([title, n]) => {
        const at = id(title as string, n as number);
        return [at, { id: at, title: title as string }] as const;
      }),
    );
    const last = id(titles[2], 4);
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: [{ covered: last, sources: [] }] } : undefined);
    const { k, log } = kit(docs(), { findings: found, answer });
    k.idFor = (doc, title, n) => reportFindingId('d1', doc, title, n);
    await sweep(k);
    expect(stateOf(log).read.get(docs()[0].docId)?.issues).toEqual([{ title: titles[2], finding: last }]);
  });

  it('a finding renamed by a person does not hide the report\'s next finding of the old title', async () => {
    const title = 'Inverter warranty is short';
    const id = (n: number) => reportFindingId('d1', docs()[0].docId, title, n);
    const found = new Map<string, Known & { issue?: Issue }>([
      [id(1), { id: id(1), title: 'Inverter warranty shorter than the debt tenor' }],
      [id(2), { id: id(2), title }],
    ]);
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: [{ covered: id(2), sources: [] }] } : undefined);
    const { k, log } = kit(docs(), { findings: found, answer });
    k.idFor = (doc, name, n) => reportFindingId('d1', doc, name, n);
    await sweep(k);
    expect(stateOf(log).read.get(docs()[0].docId)?.issues).toEqual([{ title, finding: id(2) }]);
  });

  it('probing for a report\'s own ordinals stops at the findings on the deal plus those of its title', async () => {
    const title = 'Inverter warranty is short';
    const own = `f_${docs()[0].docId}_${title}_1`;
    const found = new Map<string, Known & { issue?: Issue }>([
      [own, { id: own, title }],
      ['f_foreign', { id: 'f_foreign', title }],
    ]);
    for (let i = 0; i < 50; i++) found.set(`f_other_${i}`, { id: `f_other_${i}`, title: `Other ${i}` });
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: [{ covered: 'f_foreign', sources: [] }] } : undefined);
    const { k, log } = kit(docs(), { findings: found, answer });
    const idFor = k.idFor;
    let hashed = 0;
    k.idFor = (...args) => {
      hashed++;
      return idFor(...args);
    };
    await sweep(k);
    expect(stateOf(log).read.get(docs()[0].docId)?.issues).toEqual([{ title, covered: 'f_foreign' }]);
    expect(hashed).toBeLessThanOrEqual(found.size + 2);   // the 52 findings, and the 2 of this title
  });

  it('600 new issues on a deal with 2,000 findings hash a handful of ids each, not one per finding', async () => {
    const known = new Map<string, Known & { issue?: Issue }>(
      Array.from({ length: 2000 }, (_, i) => [`f_other_${i}`, { id: `f_other_${i}`, title: `Other issue ${i}` }]),
    );
    const { k, findings } = kit(docs(), { findings: known, answer: bySize(titles(600), Infinity) });
    const idFor = k.idFor;
    let hashed = 0;
    k.idFor = (...args) => {
      hashed++;
      return idFor(...args);
    };
    await sweep(k);
    expect(raisedTitles(findings).length).toBe(600);
    expect(hashed).toBeLessThanOrEqual(600 * 2);
  });

  it('600 issues cut by output size are read within the three tries, and one needing a 4th call is left incomplete',
    async () => {
      const all = titles(600);
      const fits = kit(docs(), { answer: bySize(all, 112_000) });
      for (let sweeps = 0; sweeps < 3; sweeps++) await sweep(fits.k);
      expect(raisedTitles(fits.findings).length).toBe(600);
      expect(stateOf(fits.log).read.size).toBe(1);
      const short = kit(docs(), { answer: bySize(all, 108_000) });
      for (let sweeps = 0; sweeps < 5; sweeps++) await sweep(short.k);
      expect(stateOf(short.log).read.size).toBe(0);
      expect(stateOf(short.log).tries('read', docs()[0].docId)).toBe(3);
      expect(short.calls.filter((c) => c.kind === 'report').length).toBe(3);
      expect(raisedTitles(short.findings).length).toBeGreaterThan(0);
      expect(raisedTitles(short.findings).length).toBeLessThan(600);
    });
});
