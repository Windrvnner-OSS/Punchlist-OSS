// @vitest-environment node
// An advisor report read that does not finish keeps its issues and is read again (#1212, docs/decisions.md, Findings).
import { describe, it, expect, vi } from 'vitest';
import { deferred } from '../fixtures/deferred';
import { control } from '../../src/control';
import { sweep, stateOf, type Issue, type Known } from '../../src/backend/reports';
import { knownFindings, raiseFinding, citeFinding } from '../../src/backend/reportsKit';
import type { Finding } from '../../src/domain/model';
import { room, readReply, kit, raisedTitles } from './reportsFixtures';
import { setup, deal, val, recordsIn } from './reviewKit';
import { finding } from './findingFixture';
import { asRecord } from '../../src/backend/documentData';

type Held = Map<string, Known & { issue?: Issue }>;
type Asked = { kind: string; prompt: string; name: string };

describe('an advisor report read that does not finish (#1212)', () => {
  const name = 'Independent Engineer Report.pdf';
  const docs = () => room().filter((d) => d.name === name);
  const doc = () => docs()[0].docId;
  const titles = (n: number) => Array.from({ length: n }, (_, i) => `Engineering issue number ${i + 1}`);
  const cutWith = (issues: unknown[], rest: Record<string, unknown> = {}) =>
    Object.assign(new Error('cut'), { code: 'cutoff', partial: { advisor: 'the advisor', issues, ...rest } });
  const row = (title: string, text = title) => ({
    title, workstream: 'Technical',
    body: [[{ sentence: text, cites: [1] }]],
    sources: [{ doc: doc(), page: 3, quote: text }],
  });
  /** the reply once the model is asked: `first` the first time, then `then` for each later read */
  const replies = (first: () => unknown, then: (prompt: string) => unknown) => {
    let asked = 0;
    return ({ kind, prompt }: Asked) => (kind === 'report' ? (asked++ ? then(prompt) : first()) : undefined);
  };

  it.each([[undefined], [null], ['none'], [{}], ['Issue one; issue two'], [{ a: 1 }]])(
    'an issues value that is not a list (%j) is not a finished read', async (issues) => {
      const answer = ({ kind }: Asked) => (kind === 'report' ? { advisor: 'a', issues } : undefined);
      const { k, log } = kit(docs(), { answer });
      await sweep(k);
      expect(stateOf(log).read.size).toBe(0);
      expect(stateOf(log).tries('read', doc())).toBe(1);
    },
  );

  it('an empty issues list is a finished read', async () => {
    const answer = ({ kind }: Asked) => (kind === 'report' ? { advisor: 'a', issues: [] } : undefined);
    const { k, log } = kit(docs(), { answer });
    await sweep(k);
    expect(stateOf(log).read.get(doc())?.issues).toEqual([]);
  });

  it('a reply cut off in its last issue keeps the issues before it, and the next read finds them covered', async () => {
    const all = titles(7);
    const { k, findings, calls, log } = kit(docs(), {
      answer: replies(
        () => cutWith([...all.slice(0, 6).map((t) => row(t)), { title: all[6].slice(0, 12) }]),
        (prompt) => readReply(prompt, name, all),
      ),
    });
    await sweep(k);
    expect(raisedTitles(findings)).toEqual(all.slice(0, 6));
    await sweep(k);
    expect(raisedTitles(findings)).toEqual(all);
    expect(calls.filter((c) => c.kind === 'report').length).toBe(2);
    expect(stateOf(log).read.get(doc())?.issues.length).toBe(7);
  });

  it('a prefix that names a finding it was not shown raises nothing, and a cut before the issues makes no progress',
    async () => {
      const bad = kit(docs(), {
        answer: ({ kind }) => (kind === 'report'
          ? cutWith([{ covered: 'not an id', sources: [] }, { title: 'B' }]) : undefined),
      });
      await sweep(bad.k);
      expect(raisedTitles(bad.findings)).toEqual([]);
      const early = kit(docs(), { answer: ({ kind }) => (kind === 'report' ? cutWith([]) : undefined) });
      await sweep(early.k);
      expect(raisedTitles(early.findings)).toEqual([]);
      expect(stateOf(early.log).tries('read', doc())).toBe(1);
    });

  it('a read that did not finish asks for another sweep while it has tries left, and not on its last', async () => {
    const cut = ({ kind }: Asked) => (kind === 'report' ? cutWith([{ title: 'A' }, { title: 'B' }]) : undefined);
    const { k } = kit(docs(), { answer: cut });
    let again = 0;
    k.again = () => {
      again++;
    };
    for (let sweeps = 0; sweeps < control.limits.describeTries; sweeps++) await sweep(k);
    expect(again).toBe(control.limits.describeTries - 1);
  });

  it('a 600-issue report that is always cut after 200 issues is read within the tries', async () => {
    const all = titles(600);
    const answer = ({ kind, prompt, name: file }: Asked) => {
      if (kind !== 'report') return undefined;
      const reply = readReply(prompt, file, all);
      const fresh = reply.issues.filter((r) => 'title' in r);
      if (fresh.length <= 200) return reply;
      const cut = reply.issues.indexOf(fresh[200]);
      return cutWith([...reply.issues.slice(0, cut), { title: 'the issue the cut fell in' }]);
    };
    const { k, findings, log } = kit(docs(), { answer });
    for (let sweeps = 0; sweeps < control.limits.describeTries; sweeps++) await sweep(k);
    expect(raisedTitles(findings).length).toBe(600);
    expect(stateOf(log).read.get(doc())?.issues.length).toBe(600);
  });

  it('seven issues of one title keep seven findings when a cut after six is resumed', async () => {
    const title = 'Inverter warranty is short';
    const wording = (n: number) => `wording ${n}`;
    const six = [1, 2, 3, 4, 5, 6].map((n) => row(title, wording(n)));
    const { k, findings } = kit(docs(), {
      answer: replies(
        () => cutWith([...six, { title: 'cut here' }]),
        (prompt) => {
          const given = recordsIn(prompt).filter((r) => r.text === 'Inverter warranty is short').map((r) => r.tag);
          const covered = given.map((id) => ({ covered: id, sources: [] }));
          return { advisor: 'a', issues: [...covered, row(title, wording(7))] };
        },
      ),
    });
    await sweep(k);
    await sweep(k);
    const bodies = [...findings.values()].map((f) => f.issue?.body[0]);
    expect(bodies.sort()).toEqual([1, 2, 3, 4, 5, 6, 7].map((id) => `${wording(id)} [^1]`));
  });

  it('two issues with one title in one reply, in different case and spacing, are two findings', async () => {
    const issues = [row('Inverter warranty is short', 'one'), row('inverter  Warranty is short', 'two')];
    const answer = ({ kind }: Asked) => (kind === 'report' ? { advisor: 'a', issues } : undefined);
    const { k, findings } = kit(docs(), { answer });
    await sweep(k);
    expect([...findings.values()].map((f) => f.issue?.body[0]).sort()).toEqual(['one [^1]', 'two [^1]']);
  });

  it('a known issue the model gives again as a new row becomes a second finding, never a lost one', async () => {
    const title = 'Inverter warranty is short';
    const found: Held = new Map([['f_known', { id: 'f_known', title }]]);
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: [row(title, 'the same issue again')] } : undefined);
    const { k, findings } = kit(docs(), { findings: found, answer });
    await sweep(k);
    expect(findings.size).toBe(2);
  });

  it('a finding this report raised before a cut is its own, one another report raised is not', async () => {
    const found: Held = new Map([
      ['f_mine', { id: 'f_mine', title: 'Mine', report: doc() }],
      ['f_other', { id: 'f_other', title: 'Other', report: 'doc_somewhere_else' }],
    ]);
    const answer = ({ kind }: Asked) => (kind === 'report'
      ? { advisor: 'a', issues: ['f_mine', 'f_other'].map((id) => ({ covered: id, sources: [] })) } : undefined);
    const { k, log } = kit(docs(), { findings: found, answer });
    await sweep(k);
    expect(stateOf(log).read.get(doc())?.issues).toEqual([
      { title: 'Mine', finding: 'f_mine' },
      { title: 'Other', covered: 'f_other' },
    ]);
  });

  it('a finding a person deleted after a cut is listed to the model on the resume and is not raised again',
    async () => {
      const all = titles(3);
      const found: Held = new Map();
      const { k, findings, calls } = kit(docs(), {
        findings: found,
        answer: replies(
          () => cutWith([...all.slice(0, 2).map((t) => row(t)), { title: 'cut here' }]),
          (prompt) => {
            const issue = /^Engineering issue number \d( \(deleted\))?$/;
            const ids = recordsIn(prompt).filter((r) => issue.test(r.text)).map((r) => r.tag);
            return { advisor: 'a', issues: [...ids.map((id) => ({ covered: id, sources: [] })), row(all[2])] };
          },
        ),
      });
      await sweep(k);
      const [gone] = [...findings.keys()];
      found.set(gone, { ...found.get(gone)!, deleted: true });
      await sweep(k);
      const resumed = calls.filter((c) => c.kind === 'report')[1].prompt;
      expect(resumed).toContain(asRecord(gone, `${all[0]} (deleted)`));
      expect(raisedTitles(findings)).toEqual(all);
      expect(findings.size).toBe(3);
    });
  it('through a real repository: a finding stores its report, and one a person deleted is listed and not raised again',
    async () => {
      const { repo } = setup(() => ({}), {});
      await deal(repo);
      const all = titles(3);
      const writes = { repo, clock: () => '2025-01-01T00:00:00Z' };
      let n = 0;
      const { k, calls } = kit(docs(), {
        answer: replies(
          () => cutWith([...all.slice(0, 2).map((t) => row(t)), { title: 'cut here' }]),
          (prompt) => {
            const known = recordsIn(prompt).filter((r) => r.tag.startsWith('f_')).map((r) => ({ covered: r.tag,
              sources: [] }));
            return { advisor: 'a', issues: [...known, row(all[2])] };
          },
        ),
      });
      k.dealId = 'd1';
      k.newId = () => `f_01HZZZZZZZZZZZZZZZZ${String(n++).padStart(7, '0')}`;
      k.findings = () => knownFindings(repo, 'd1');
      k.raise = (id, issue) => raiseFinding(writes, 'd1', id, issue);
      k.cite = (id, add) => citeFinding(writes, id, add);
      await sweep(k);
      const stored = val(await repo.list('finding', 'd1'));
      expect(stored.map(({ envelope }) => envelope.data)).toMatchObject([
        { report: doc(), workstream: 'Technical', aiWorkstream: true },
        { report: doc(), workstream: 'Technical', aiWorkstream: true },
      ]);
      const [gone] = stored;
      const data = gone.envelope.data as Finding;
      val(await repo.transaction({
        writes: [{ kind: 'tombstone', id: data.id, expectedRev: null,
          data: { kind: 'finding', dealId: 'd1', id: data.id, title: data.title, snapshot: data,
            at: '2025-01-02T00:00:00Z', actor: 'person' } }],
        deletes: [{ kind: 'finding', id: data.id, expectedRev: gone.rev }],
        index: { dealId: 'd1', remove: [{ kind: 'finding', id: data.id }], add: [{ kind: 'tombstone', id: data.id }] },
      }));
      await sweep(k);
      expect(calls.filter((c) => c.kind === 'report')[1].prompt).toContain(asRecord(data.id,
        `${data.title} (deleted)`));
      const left = val(await repo.list('finding', 'd1')).map((l) => (l.envelope.data as Finding).title);
      expect(left.sort()).toEqual([all[1], all[2]]);
    });

  it('a read that outlasts the claim keeps renewing it until the read ends', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (reply: unknown) => void;
      const slow = new Promise((resolve) => {
        answer = resolve;
      });
      const { k } = kit(docs(), { answer: ({ kind }) => (kind === 'report' ? slow : undefined) });
      const claimed: string[] = [];
      const claim = k.claim;
      k.claim = async (keys) => {
        claimed.push(...keys);
        return claim(keys);
      };
      const swept = sweep(k);
      await vi.advanceTimersByTimeAsync(control.timings.describeLapse * 2);
      const mine = () => claimed.filter((key) => key === `reports:read:${doc()}`).length;
      const meanwhile = mine();
      const renewals = Math.floor(control.timings.describeLapse / control.timings.describeRenew);
      expect(meanwhile).toBeGreaterThanOrEqual(2 * renewals);
      answer({ advisor: 'a', issues: [] });
      await swept;
      await vi.advanceTimersByTimeAsync(control.timings.describeLapse * 2);
      expect(mine()).toBe(meanwhile);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a renewal still landing when a read ends cannot hold or clear the claim of the next read', async () => {
    vi.useFakeTimers();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const firstRead = deferred<void>();
    const secondRead = deferred<void>();
    const renewal = deferred<void>();
    const finishRenewal = deferred<void>();
    let asked = 0;
    const answer = ({ kind }: Asked) => {
      if (kind !== 'report') return undefined;
      asked++;
      const entering = asked === 1 ? firstRead : secondRead;
      entering.resolve();
      return (asked === 1 ? first : second).promise;
    };
    const { k } = kit(docs(), { answer });
    const holding = new Set<string>();
    const claims: string[][] = [];
    const releases: string[][] = [];
    const key = `reports:read:${doc()}`;
    k.claim = async (keys) => {
      claims.push([...keys]);
      if (claims.filter((names) => names.includes(key)).length === 2 && keys.includes(key)) {
        renewal.resolve();
        await finishRenewal.promise;
      }
      for (const name of keys) holding.add(name);
      return keys;
    };
    k.release = async (keys) => {
      releases.push([...keys]);
      for (const name of keys) holding.delete(name);
    };
    const swept = sweep(k);
    const next = swept.then(() => sweep(k));
    const completed = Promise.allSettled([swept, next]);
    try {
      await firstRead.promise;
      await vi.advanceTimersByTimeAsync(control.timings.describeRenew);
      await renewal.promise;
      first.reject(cutWith([]));
      expect([...holding]).toContain(key);
      finishRenewal.resolve();
      await secondRead.promise;
      expect(claims.filter((names) => names.includes(key))).toEqual([[key], [key], [key]]);
      expect(releases.filter((names) => names.includes(key))).toEqual([[key]]);
      expect(holding.has(key)).toBe(true);
      second.resolve({ advisor: 'a', issues: [] });
      expect(await next).toEqual({ read: 1, raised: 0 });
      expect(releases.filter((names) => names.includes(key))).toEqual([[key], [key]]);
      expect(holding.size).toBe(0);
    } finally {
      first.resolve({ advisor: 'a', issues: [] });
      finishRenewal.resolve();
      second.resolve({ advisor: 'a', issues: [] });
      await completed;
      vi.useRealTimers();
    }
  });
});

it('keeps the repository failure as the cause when findings cannot be listed', async () => {
  const { repo } = setup(() => ({}), {});
  const refusal = { kind: 'failed', message: 'Could not list findings', cause: 'EIO: read failed' } as const;
  vi.spyOn(repo, 'list').mockResolvedValueOnce({ ok: false, error: refusal });
  await expect(knownFindings(repo, 'd1')).rejects.toMatchObject({ cause: refusal });
});

it('gives an open finding no report raised its words, as a checklist check\'s is, and a closed one none', async () => {
  const { repo } = setup(() => ({}), {});
  await finding(repo, 'f_item', 'Item finding', { body: ['The room lacks the requested agreement. [^1]'] });
  await finding(repo, 'f_done', 'Done finding', { status: 'closed', body: ['Settled elsewhere.'] });
  const known = await knownFindings(repo, 'd1');
  expect(known.find((f) => f.id === 'f_item')?.text).toBe('The room lacks the requested agreement.');
  expect(known.find((f) => f.id === 'f_done')?.text).toBeUndefined();
});
