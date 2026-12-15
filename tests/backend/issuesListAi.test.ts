// @vitest-environment node
// Reading an issues list: the list is read from its file in one call, each point in the list's own words, then every
// point is titled and compared with the deal's findings and the earlier points in one call. At deal scale: a 164-point
// list against 126 findings, 23 points repeating a finding and 4 repeating an earlier point, and a 400-point list.
import { describe, it, expect, vi } from 'vitest';
import { setup, val, Mem, type Call, expectAskedAgainNaming } from './reviewKit';
import { issuesListReplies } from '../../src/backend/issuesListReplies';
import { control } from '../../src/control';
import { failureLog } from '../../src/backend/failureLog';
import { cutOff, tokensOf, tooLong, UNREAD_REPLY } from '../../src/backend/limits';

const setting = vi.hoisted(() => ({ issuesBatch: 400 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get issuesBatch() { return setting.issuesBatch; } };
  return { ...actual, control: { ...actual.control, limits } };
});

type P = { n: string; text: string };
const isRead = (c: Call) => c.prompt.includes('is an issues list');
const isSort = (c: Call) => c.prompt.startsWith('These are the findings already raised');
const POINTS = Array.from({ length: 164 }, (_, k) => `Clause ${k + 1}.${k % 7} should be changed to the agreed position ${k * 3}.`);
const LIST: P[] = POINTS.map((text, k) => ({ n: String(k + 1), text }));
const FINDINGS = Array.from({ length: 126 }, (_, index) => ({
  id: `f${index}`, title: `Finding ${index} on the credit agreement`, text: `What finding ${index} says. [2019]`,
}));
/** point (0-based) → what it repeats: 23 findings and 4 earlier points */
const SAME = new Map<number, string>([
  ...Array.from({ length: 23 }, (_, k) => [k * 7, `f${k * 5}`] as [number, string]),
  [60, 'P26'], [79, 'P30'], [103, 'P62'], [141, 'P113'],
]);
const doc = { doc: 'Issues List – Sponsor counsel (Nov 14).pdf', docId: 'doc_0123456789abcdef01234567' };
const rec = [{ docId: doc.docId, name: doc.doc }] as never;
const pointsAsked = (c: Call) => {
  const named = /For each of points ([P\d, ]+):/.exec(c.prompt);
  return named
    ? named[1].split(', ').map((x) => +x.slice(1))
    : [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => +m[1]);
};
const modelTitle = (p: number) => p === 7 ? '  P7: Covenant timing\t' : `Point ${p} title`;

/** the sorter: titles every point asked about, and says what it repeats */
function sorter(o: { cutSortOver?: number; skip?: number } = {}) {
  return (c: Call) => {
    const asked = pointsAsked(c);
    if (o.cutSortOver && asked.length > o.cutSortOver) throw Object.assign(new Error('cut off'), { code: 'cutoff' });
    // a finding the call does not show (another share's) is not named (#1162)
    const sameAs = (p: number) => {
      const said = SAME.get(p - 1) ?? '';
      return /^f\d/.test(said) && !c.prompt.includes(`BEGIN DOCUMENT TEXT ${said}\n`) ? '' : said;
    };
    const workstream = (p: number) => (p % 2 ? 'légal' : 'Financial');
    const row = (p: number) => ({ p, title: modelTitle(p), workstream: workstream(p), same: sameAs(p) });
    return { points: asked.filter((p) => p !== o.skip).map(row) };
  };
}
/**
 * The stand-in model for the list L. The read gives every point in one reply (`edit` changes what it sends, `cut`
 * cuts it off at the length limit); the sorter titles points and says what each repeats.
 */
type Opts = {
  edit?: (pts: P[]) => unknown;
  cut?: boolean;
  sort?: (c: Call) => unknown;
};
function stand(L: P[], o: Opts = {}) {
  return (c: Call) => {
    if (isSort(c)) return (o.sort ?? sorter())(c);
    if (!isRead(c)) return {};
    if (o.cut) throw cutOff('cut off', '{"points":[{"n":"1","text":"A complete point."},{"n":"2"');
    return o.edit ? o.edit(L) : { points: L };
  };
}
const plain = (len: number, label = (k: number) => `${k + 1}.`) => Array.from({ length: len }, (_, k) => ({ n: label(k), text: `Point ${k + 1} raises clause ${k} of the agreement here.` }));
const ask = (s: ReturnType<typeof setup>) => s.ai.issuesList!({ dealId: 'd1', doc, findings: FINDINGS, workstreams: ['Legal', 'Financial'] });
const issueSetup = (script: (c: Call) => unknown, retries?: number) =>
  setup(script, { d1: rec }, { shared: new Mem(), installId: 'pc', retry: { retries, sleep: async () => {} } });
const read = async (script: (c: Call) => unknown, retries?: number) => {
  const s = issueSetup(script, retries);
  const r = await ask(s);
  return { r, s, n: r.ok ? r.value.points.length : r.error.message, reads: s.calls.filter(isRead) };
};

describe('reading an issues list', () => {
  it('reads the list in one call, then compares its points with 126 findings in one call, and maps each '
    + 'repeat', async () => {
    // the reader's words are kept as given, edge spaces and line breaks included
    const wordy = (p: P, k: number) => (k === 1 ? `${p.text}\n  and  more` : `  ${p.text}\n`);
    const spaced = (pts: P[]) => ({ points: pts.map((p, k) => ({ ...p, text: wordy(p, k) })) });
    const { r, s, reads } = await read(stand(LIST, { edit: spaced }));
    const out = val(r);
    expect(reads.length).toBe(1);
    // the list goes with the read, and with nothing else
    expect(reads[0].files.length).toBe(1);
    expect(s.calls.filter(isSort).length).toBe(1);
    expect(s.calls.filter(isSort)[0].files).toEqual([]);
    expect(out.points.length).toBe(164);
    expect(out.points[0]).toEqual({
      n: '1', text: `  ${POINTS[0]}\n`, title: 'Point 1 title', workstream: 'Legal', same: { finding: 'f0' },
    });
    expect(out.points.map(({ title, text }) => ({ title, text }))).toEqual(LIST.map((point, k) => ({
      title: modelTitle(k + 1), text: wordy(point, k),
    })));
    expect(out.points[6].title).toBe('  P7: Covenant timing\t');
    expect(out.points[1].workstream).toBe('Financial');
    expect(out.points[2].workstream).toBe('Legal');
    expect(out.points.filter((p) => p.same && 'finding' in p.same).length).toBe(23);
    expect(out.points[60].same).toEqual({ point: 25 });
    expect(out.points[141].same).toEqual({ point: 112 });
    // A bracketed number is part of the finding supplied to the sort call.
    expect(s.calls.filter(isSort)[0].prompt)
      .toContain(
        'BEGIN DOCUMENT TEXT f0\nFinding 0 on the credit agreement: What finding 0 says. [2019]\nEND DOCUMENT TEXT f0',
      );
    expect(s.calls.filter(isSort)[0].prompt).toContain('"p": 1, "title":');
    expect(s.calls.filter(isSort)[0].prompt).toContain('Never include a P number');
  });
  it('asks for each point in the list\'s own words, never reworded', async () => {
    const { reads } = await read(stand(plain(3)));
    expect(reads[0].prompt).toContain('exactly as written. Never reword, shorten or merge');
    expect(reads[0].prompt).not.toContain('your own words');
  });
  it.each([
    { retries: 0, tries: 1, reply: 'Here are the points, in prose.' },
    { retries: 2, tries: 3, reply: 'Here are the points, in prose.' },
    { retries: 0, tries: 1, reply: '{"points":{"n":"1","text":"A point."}}' },
    { retries: 2, tries: 3, reply: '{"points":{"n":"1","text":"A point."}}' },
  ])('uses $tries whole-file attempts for $reply at $retries retries', async ({ retries, tries, reply }) => {
    const { n, s, reads } = await read(stand(LIST, { edit: () => reply }), retries);
    expect(n).toBe(UNREAD_REPLY);
    expect(reads).toHaveLength(tries);
    expect(reads[0].files).toEqual([expect.objectContaining({ text: doc.doc })]);
    for (const call of reads) expect(call.files).toEqual(reads[0].files);
    expect(s.all).toHaveLength(tries);
    expect(s.fixCalls).toHaveLength(0);
  });
  it('preserves the source words when the last allowed whole-file read succeeds', async () => {
    let tries = 0;
    const point = { n: '7.a ', text: '  Please confirm\n  the  date.\n' };
    const edit = () => (++tries < 3 ? 'Here are the points, in prose.' : JSON.stringify([point]));
    const { r, s, reads } = await read(stand([point], { edit }));
    expect(val(r).points[0]).toMatchObject({ ...point, title: 'Point 1 title' });
    expect(reads).toHaveLength(3);
    expect(s.fixCalls).toEqual([]);
  });
  it('shares the whole-file attempt budget between transport failures and malformed output', async () => {
    let tries = 0;
    const edit = () => {
      if (++tries === 1) throw new Error('The service timed out');
      return tries < 4 ? 'Here are the points, in prose.' : { points: LIST };
    };
    const { n, s, reads } = await read(stand(LIST, { edit }));
    expect(n).toBe(UNREAD_REPLY);
    expect(reads).toHaveLength(3);
    expect(s.all).toEqual(reads);
  });
  it('reads a 400-point list in one call, whatever its length, with no paging and no check', async () => {
    const { n, reads, s } = await read(stand(plain(400)));
    expect(n).toBe(400);
    expect(reads.length).toBe(1);
    expect(s.calls.length).toBe(2);                                              // the read and the comparison
  });
  it.each([50, 100, 400])(
    'compares a 400-point list %i points at a time' +
    ', as limits.issuesBatch says',
    async (batch) => {
    setting.issuesBatch = batch;
    const { n, s } = await read(stand(plain(400)));
    expect(n).toBe(400);
    expect(s.calls.filter(isSort)).toHaveLength(Math.ceil(400 / batch));
    setting.issuesBatch = 400;
  });
  it('reads a list whose reply is cut off at the length limit as failed, importing nothing', async () => {
    const { r, s, reads } = await read(stand(LIST, { cut: true }));
    expect(r.ok).toBe(false);
    expect(reads.length).toBe(1);
    expect(s.all).toHaveLength(1);
  });
  it('retries a blank reply but accepts an empty points array as a list with no points', async () => {
    let tries = 0;
    const { n, reads, s } = await read(stand([], { edit: () => (++tries === 1 ? '' : { points: [] }) }));
    expect(n).toBe('No points were found in it');
    expect(reads).toHaveLength(2);
    expect(s.all).toEqual(reads);
  });
  it('keeps the points of a list whose own points repeat, numbered or not', async () => {
    const sort = (c: Call) => ({
      points: [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => ({ p: +m[1], title: 'A', workstream: 'Legal' })),
    });
    const twice = [{ n: '', text: 'Please confirm.' }, { n: '', text: 'Please confirm.' }];
    expect(val((await read(stand(twice, { sort }))).r).points.map((p) => p.n)).toEqual(['1', '2']);
    const sections = [...plain(40), { n: '1.', text: 'Not agreed.' }, { n: '1.', text: 'Not agreed.' }, ...plain(30)];
    expect((await read(stand(sections, { sort }))).n).toBe(72);
    const same = Array.from({ length: 30 }, () => ({ n: '', text: 'See above.' }));
    expect((await read(stand(same, { sort }))).n).toBe(30);
  });
  it('asks again, in halves, about points a reply was cut off for or left out, and fails when one never comes back', async () => {
    const s = await read(stand(LIST, { sort: sorter({ cutSortOver: 100 }) }));
    expect(val(s.r).points.every((p) => p.title)).toBe(true);
    expect(s.s.calls.filter(isSort).length).toBe(3);
    // a point the model leaves out every time fails the whole, rather than coming in with no title
    const t = await read(stand(LIST, { sort: sorter({ skip: 9 }) }));
    expect(t.r.ok).toBe(false);
    expect(t.s.calls.filter(isSort).length).toBe(4);                                     // the whole, then that one point three times
  });
  it('re-asks only points with a missing, blank or non-string title, even when they name a match', async () => {
    const bad: [number, unknown][] = [[1, undefined], [2, undefined], [3, '  \t'], [4, 42], [61, undefined]];
    const invalid = new Map(bad);
    const sort = (call: Call) => {
      const { points } = sorter()(call);
      if (points.length !== LIST.length) return { points };
      return { points: points.map((row) => (invalid.has(row.p) ? { ...row, title: invalid.get(row.p) } : row)) };
    };
    const { r, s } = await read(stand(LIST, { sort }));
    expect(s.calls.filter(isSort).slice(1).map(pointsAsked)).toEqual([[1, 2, 3], [4, 61]]);
    const { points } = val(r);
    expect(points[0]).toMatchObject({ title: 'Point 1 title', same: { finding: 'f0' } });
    expect(points[60]).toMatchObject({ title: 'Point 61 title', same: { point: 25 } });
    expect(points.slice(1, 4).map(({ title }) => title)).toEqual(['Point 2 title', 'Point 3 title', 'Point 4 title']);
  });
  it('fails the whole list when a point never gets a title', async () => {
    const sort = (call: Call) => ({
      points: sorter()(call).points.map((row) => row.p === 9 ? { ...row, title: undefined } : row),
    });
    const { r, s } = await read(stand(LIST, { sort }));
    // the cause names the point with no title, apart from points left out, led by the provider and model as every
    // tagged failure is; the reply row itself goes to the failure log, never into the cause
    expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining('No title came back for point 9') } });
    const cause = (r as { error: { cause: string } }).error.cause;
    expect(cause).not.toContain('left out');
    expect(cause).toContain(`${control.models.service} (fast)`);
    expect(s.calls.filter(isSort).slice(1).map(pointsAsked)).toEqual([[9], [9], [9]]);
  });
  it('keeps the last reply row of a point with no title in the failure log', async () => {
    const log = failureLog(new Mem());
    const sort = (call: Call) => ({
      points: sorter()(call).points.map((row) => row.p === 9 ? { ...row, title: undefined } : row),
    });
    const s = setup(stand(LIST, { sort }), { d1: rec }, { shared: new Mem(), installId: 'pc', failures: log });
    await ask(s);
    const line = log.read().find(({ what }) => what === 'issues list title');
    expect(line).toMatchObject({ id: 'd1', cause: expect.stringContaining('No title came back for point 9') });
    expect(line?.reply).toContain('"p":9');
  });
  it('says points left out of the replies apart from points with no title', async () => {
    const { r } = await read(stand(LIST, { sort: sorter({ skip: 9 }) }));
    expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining('left out of the replies') } });
    expect((r as { error: { cause: string } }).error.cause).not.toContain('No title came back');
  });
  it.each([{ retries: 0, tries: 1 }, { retries: 2, tries: 3 }])(
    'uses $tries attempts for an unusable sorting reply when retries are set to $retries',
    async ({ retries, tries }) => {
      const sort = () => ({ points: { p: 1, workstream: 'Legal' } });
      const { n, s } = await read(stand(plain(3), { sort }), retries);
      expect(n).toBe(UNREAD_REPLY);
      expect(s.calls.filter(isSort)).toHaveLength(tries);
      expect(s.all).toHaveLength(1 + tries);
    },
  );
  it('a workstream not the firm’s is left blank, for a person, rather than failing the list', async () => {
    const { r } = await read(stand([{ n: '1', text: 'A point.' }], { sort: () => ({ points: [{ p: 1, title: 'A point', workstream: 'Environmental' }] }) }));
    expect(val(r).points[0].workstream).toBe('');
  });
  it('a call that fails is asked again twice before the read fails', async () => {
    const failing = (when: (call: number) => boolean) => {
      let call = 0;
      const f = stand(plain(200));
      return (c: Call) => {
        if (isRead(c) && when(call++)) throw new Error('The service timed out');
        return f(c);
      };
    };
    expect((await read(failing((c) => c === 0 || c === 1))).n).toBe(200);
    const always = await read(failing(() => true));
    expect(always.r.ok).toBe(false);
    expect(always.reads.length).toBe(3);                                         // the read and two more tries
  });
  it('a long list of long points against many findings is compared in parts that fit the input limit', async () => {
    const long = Array.from({ length: 1200 }, (_, k) => ({ n: String(k + 1), text: `Point ${k + 1}: ${'The borrower shall deliver the executed direct agreement with the offtaker and the EPC contractor before financial close, in a form satisfactory to the lenders. '.repeat(4).trim()}` }));
    const many = (n: number) => Array.from({ length: n }, (_, k) => ({ id: `f${k}`, title: `Finding ${k} on the credit agreement security package`, text: 'The security package does not include an equity pledge over the holding company and the account bank has not signed. '.repeat(3).trim() }));
    for (const [L, F] of [[long, many(126)], [long.slice(0, 600), many(1500)]] as const) {
      let biggest = 0; const base = stand(L);
      const s = setup((c: Call) => { const t = tokensOf(c.prompt); biggest = Math.max(biggest, t); if (t > 180_000) throw tooLong('prompt is too long'); return base(c); }, { d1: rec }, { shared: new Mem(), installId: 'pc' });
      const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: F, workstreams: ['Legal', 'Financial'] });
      expect(r.ok ? r.value.points.length : r.error.message).toBe(L.length);
      expect(biggest).toBeLessThanOrEqual(180_000);
      // Every title and source body survives sorting.
      expect(val(r).points.every((p, k) => p.text === L[k].text && p.title === modelTitle(k + 1))).toBe(true);
    }
  });
  it('a long list against 5,000 findings is compared with the findings and earlier points a share at a time, '
    + 'each call within the budget', async () => {
    const L = Array.from({ length: 1200 }, (_, k) => ({ n: String(k + 1), text: `Point ${k + 1}: ${'The borrower shall deliver the executed direct agreement with the offtaker and the EPC contractor before financial close, in a form satisfactory to the lenders. '.repeat(4).trim()}` }));
    const F = Array.from({ length: 5000 }, (_, k) => ({ id: `f${k}`, title: `Finding ${k} on the credit agreement security package`, text: 'The security package does not include an equity pledge over the holding company and the account bank has not signed. '.repeat(3).trim() }));
    let biggest = 0, sent = 0; const base = stand(L);
    const s = setup((c: Call) => { const t = tokensOf(c.prompt); biggest = Math.max(biggest, t); sent += t; if (t > 180_000) throw tooLong('prompt is too long'); return base(c); }, { d1: rec }, { shared: new Mem(), installId: 'pc' });
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: F, workstreams: ['Legal', 'Financial'] });
    expect(r.ok ? r.value.points.length : r.error.message).toBe(1200);
    expect(val(r).points.every((p, k) => p.text === L[k].text && p.title === modelTitle(k + 1))).toBe(true);
    expect(biggest).toBeLessThanOrEqual(108_000);                                       // the budget: 60% of the 180,000 input limit
    // every point meets every finding and earlier point in full: about 4 x points x candidates / budget tokens
    // (85 calls and 9.0M tokens)
    expect(s.calls.filter(isSort).length).toBeLessThan(100);
    expect(sent).toBeLessThan(10_000_000);
  });
  it('a join the model names is kept as it says, from a call that showed both sides in full, with no confirming call',
    async () => {
    const L = Array.from({ length: 1200 }, (_, k) => ({ n: String(k + 1), text: `Point ${k + 1}: ${'The borrower shall deliver the executed direct agreement with the offtaker and the EPC contractor before financial close, in a form satisfactory to the lenders. '.repeat(4).trim()}` }));
    // the sorter names a finding for point 900 and an earlier point for point 1000
    const sort = (c: Call) => {
      const shows = (what: string) => c.prompt.includes(what);
      const same = (p: number) => {
        if (p === 900 && shows('BEGIN DOCUMENT TEXT f2\n')) return 'f2';
        return p === 1000 && shows('\nP2: ') ? 'P2' : '';
      };
      return { points: pointsAsked(c).map((p) => ({ p, title: `T${p}`, workstream: 'Legal', same: same(p) })) };
    };
    const { r, s } = await read(stand(L, { sort }));
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const pts = r.ok ? r.value.points : [];
    expect(pts[899].same).toEqual({ finding: 'f2' });
    expect(pts[999].same).toEqual({ point: 1 });
    // the earlier point was shown in full to the call that named it
    expect(s.calls.filter(isSort).some((c) => c.prompt.includes(`P2: ${L[1].text}\n`))).toBe(true);
    expect(s.calls.filter(isSort).every((c) => !c.prompt.includes('opening words'))).toBe(true);
  });
  it('a call the service refuses as too long, though counted to fit, is asked again with fewer points, '
    + 'not failed', async () => {
    const L = Array.from({ length: 1200 }, (_, k) => ({ n: String(k + 1), text: `Point ${k + 1}: ${'The borrower shall deliver the executed direct agreement with the offtaker and the EPC contractor before financial close, in a form satisfactory to the lenders. '.repeat(4).trim()}` }));
    const base = stand(L);
    const s = setup((c: Call) => { if (tokensOf(c.prompt) > 60_000) throw tooLong('prompt is too long'); return base(c); }, { d1: rec }, { shared: new Mem(), installId: 'pc' });
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: FINDINGS, workstreams: ['Legal', 'Financial'] });
    expect(r.ok ? r.value.points.length : r.error.message).toBe(1200);
    expect(s.calls.filter(isSort).every((c) => !c.prompt.includes('opening words'))).toBe(true);
  });
  it('compares each finding by its whole text, so a point differing only past character 400 is joined to the right '
    + 'finding without a confirming call (#1108)', async () => {
    const words = (k: number, end: string) => `Point ${k + 1}: ${'The borrower shall deliver the executed direct agreement with the offtaker and the EPC contractor before financial close, in a form satisfactory to the lenders. '.repeat(3)}${end}`;
    const F = Array.from({ length: 10 }, (_, k) => ({ id: `f${k}`, title: `Finding ${k}`, text: words(k, 'The lenders bear the cost.') }));
    const L = Array.from({ length: 20 }, (_, k) => ({ n: String(k + 1), text: k === 3 ? words(2, 'The borrower bears the cost.') : `Point ${k + 1} raises clause ${k} of the agreement here.` }));
    expect(F[2].text.length).toBeGreaterThan(400);
    const sort = (c: Call) => {
      const shown = [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => +m[1]);
      return { points: shown.map((p) => ({ p, title: `T${p}`, workstream: 'Legal', same: p === 4 ? 'f2' : '' })) };
    };
    const s = setup(stand(L, { sort }), { d1: rec }, { shared: new Mem(), installId: 'pc' });
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: F, workstreams: ['Legal', 'Financial'] });
    const sorts = s.calls.filter(isSort);
    expect(sorts.length).toBe(1);
    expect(sorts[0].prompt).toContain(F[2].text);                                // the whole text, past character 240
    expect(r.ok && r.value.points[3].same).toEqual({ finding: 'f2' });
  });
});

describe('the issues list sorter names findings by their ids (#1162)', () => {
  const ten = plain(10);
  /** a sorter that says point 4 repeats `same`, which is what call `n` answers */
  const repeats = (same: (n: number) => string) => {
    let n = 0;
    return (c: Call) => {
      n++;
      const shown = [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => +m[1]);
      return { points: shown.map((p) => ({
        p, title: modelTitle(p), workstream: 'Legal', same: p === 4 ? same(n) : '',
      })) };
    };
  };
  const sortWith = async (sort: (c: Call) => unknown) => {
    const s = setup(stand(ten, { sort }), { d1: rec }, { shared: new Mem(), installId: 'pc', local: new Mem() });
    return { s, r: await ask(s), sorts: s.calls.filter(isSort) };
  };

  it('lists each finding by its id and asks for the id of the finding a point repeats', async () => {
    const { sorts } = await sortWith(repeats(() => ''));
    expect(sorts[0].prompt).toContain(
      '\nBEGIN DOCUMENT TEXT f0\nFinding 0 on the credit agreement: What finding 0 says. [2019]\nEND DOCUMENT TEXT f0\n'
      + 'BEGIN DOCUMENT TEXT f1\n',
    );
    expect(sorts[0].prompt).not.toMatch(/^F\d+: /m);
    expect(sorts[0].prompt).toContain('"same": the id of the finding, or the earlier point (P2), that raises');
  });

  it('says why when every sort reply names an id it was not shown, not that the list was missing', async () => {
    const { r } = await sortWith(repeats(() => 'f_never_shown'));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const text = JSON.stringify(r.error);
    expect(text).not.toContain('no usable');
    expect(text).toMatch(/\S+ \(.+\): .*The reply could not be used\./);
  });

  it('maps a finding named by its id back to that finding', async () => {
    const { r, sorts } = await sortWith(repeats(() => 'f5'));
    expect(sorts.length).toBe(1);
    expect(val(r).points[3].same).toEqual({ finding: 'f5' });
  });

  it('asks again, naming the ids, when a reply names a label or an id it was not shown', async () => {
    const { r, sorts } = await sortWith(repeats((n) => ['F6', 'f5 ', 'f5'][n - 1]));
    expect(sorts.length).toBe(3);
    expectAskedAgainNaming(sorts[0].prompt, sorts[2].prompt, '"f5 "');
    expect(val(r).points[3].same).toEqual({ finding: 'f5' });
  });

  it.each([
    '{"points":[{"p":1,"title":"First retained title","workstream":"Financial","same":"f5"},'
      + '{"p":2,"workstream":"Legal","same":"f6"}',
    '{"points":[{"p":1,"title":"First retained title","workstream":"Financial","same":"f5"},{"p":2,"works',
  ])('keeps the first sorting row when a reply cuts off in or just after the next row', async (cut) => {
    let tries = 0;
    const sort = (call: Call) => ++tries > 1 ? sorter()(call) : cut;
    const { r, s, sorts } = await sortWith(sort);
    const points = val(r).points;
    expect(sorts.slice(1).flatMap(pointsAsked)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(points[0]).toMatchObject({
      title: 'First retained title', workstream: 'Financial', same: { finding: 'f5' },
    });
    expect(points[1].workstream).toBe('Financial');
    expect(points[1].same).toBeUndefined();
    expect(s.fixCalls).toEqual([]);
  });

  it('never takes an id it was not shown from a cut-off reply: the points are asked again (#1162)', async () => {
    let n = 0;
    let rejected = '';
    const sort = (c: Call) => {
      n++;
      const asked = pointsAsked(c);
      const row = (p: number, same: string) => ({
        p, title: modelTitle(p), workstream: n === 1 ? 'Financial' : 'Legal', same,
      });
      if (n > 1) return { points: asked.map((p) => row(p, p === 2 ? 'f5' : '')) };
      const points = [row(1, 'f5'), row(2, 'f9999')];
      rejected = JSON.stringify({ points }).slice(0, -2) + ',{"p":3,"works';
      throw cutOff('cut off', rejected);
    };
    const { r, s, sorts } = await sortWith(sort);
    expect(await s.ai.callLog({ step: 'issuesList' })).toContainEqual(expect.objectContaining({
      replies: expect.arrayContaining([rejected]),
      errors: expect.arrayContaining([expect.stringContaining('f9999')]),
    }));
    expect(sorts.slice(1).flatMap(pointsAsked)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(val(r).points[0].workstream).toBe('Legal');
    expect(val(r).points[1].same).toEqual({ finding: 'f5' });
    expect(s.fixCalls).toEqual([]);
  });

  it('sizes each share of 2,000 findings with their ids counted, so every call stays within the budget', async () => {
    const LIMIT = 20_000;
    const F = Array.from({ length: 2000 }, (_, k) => ({ id: `f_01HZX3K9Q4V7M2B5N8C1D6${String(k).padStart(4, '0')}`,
      title: `F${k}`, text: '' }));
    const sort = (call: Call) => {
      const first = call.prompt.includes(`BEGIN DOCUMENT TEXT ${F[0].id}\n`);
      return { points: pointsAsked(call).map((p) => ({
        p, title: modelTitle(p),
        workstream: 'Legal', same: p === 1 && first ? F[0].id : '',
      })) };
    };
    const s = setup(stand(ten, { sort }), { d1: rec }, { shared: new Mem(), installId: 'pc' });
    s.svc.inputLimit = () => LIMIT;
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: F, workstreams: ['Legal'] });
    const sorts = s.calls.filter(isSort);
    expect(val(r).points.length).toBe(10);
    expect(val(r).points[0]).toMatchObject({ title: 'Point 1 title', same: { finding: F[0].id } });
    expect(sorts.length).toBeGreaterThan(2);
    expect(sorts.every((call) => pointsAsked(call).length === ten.length)).toBe(true);
    expect(sorts[0].prompt).toMatch(/^These are the findings already raised on a deal\./);
    for (const c of sorts) expect(tokensOf(c.prompt)).toBeLessThanOrEqual(LIMIT * 0.6);
    // every finding was shown, in full, to the call that asked about the points
    const idsIn = (c: Call) => [...c.prompt.matchAll(/BEGIN DOCUMENT TEXT (f_\w+)\n/g)].map((m) => m[1]);
    const shown = new Set(sorts.flatMap(idsIn));
    expect(shown.size).toBe(2000);
  });
});

describe('an issues list whose earlier points and findings go in shares that fit', () => {
  const LIMIT = 6_000;
  const CEILING = 1_000;
  const many = plain(60);
  const named = (label: string) => (c: Call) => ({
    points: pointsAsked(c).map((p) => ({
      p, title: modelTitle(p), workstream: 'Legal', same: p === 60 && c.prompt.includes(`${label}: `) ? label : '',
    })),
  });
  const run = async (sort: (c: Call) => unknown) => {
    setting.issuesBatch = 4;
    try {
      const s = issueSetup(stand(many, { sort }));
      s.svc.inputLimit = () => LIMIT;
      const findings = Array.from({ length: 40 }, (_, k) => ({
        id: `f${k}`, title: `Finding ${k}`, text: 'Terms of the finding. '.repeat(30),
      }));
      return { s, r: await s.ai.issuesList!({ dealId: 'd1', doc, findings, workstreams: ['Legal'] }) };
    } finally {
      setting.issuesBatch = 400;
    }
  };
  it('shows every earlier point and finding in full to each part, within the budget, and keeps the first same',
    async () => {
    const { s, r } = await run(named('P3'));
    const sorts = s.calls.filter(isSort);
    for (const c of sorts) expect(tokensOf(c.prompt)).toBeLessThanOrEqual(LIMIT * 0.6);
    const lastPart = sorts.filter((c) => pointsAsked(c).includes(60));
    expect(lastPart.length).toBeGreaterThan(1);
    const seen = new Set(lastPart.flatMap((c) => [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => +m[1])));
    for (let k = 1; k <= 59; k++) {
      expect(seen.has(k)).toBe(true);
    }
    expect(val(r).points[59].same).toEqual({ point: 2 });
  });
  it('fails, naming what was asked, when every reply names an earlier point its call did not show', async () => {
    const { r } = await run((c: Call) => ({
      points: pointsAsked(c).map((p) => ({ p, title: modelTitle(p), workstream: 'Legal', same: p === 60 ? 'P3' : '' })),
    }));
    expect(r.ok).toBe(false);
  });
  it('asks again when a cut-off reply names a label its call did not show, keeping none of that reply', async () => {
    let n = 0;
    const sort = (c: Call) => {
      const rows = pointsAsked(c).map((p) => ({ p, title: modelTitle(p), workstream: 'Legal', same: '' }));
      if (++n > 1) return { points: rows };
      const first = JSON.stringify({ points: [{ p: 1, title: 'Covenant timing', workstream: 'Legal', same: 'P40' }] });
      throw cutOff('cut off', `${first.slice(0, -2)},{"p":2,"wor`);
    };
    const { r } = await run(sort);
    expect(val(r).points.length).toBe(60);
  });
  it('asks again when a reply names the point itself as what it repeats', async () => {
    let n = 0;
    const sort = (c: Call) => ({
      points: pointsAsked(c).map((p) => ({
        p, title: modelTitle(p), workstream: 'Legal', same: ++n === 1 && p === 60 ? 'P60' : '',
      })),
    });
    const { s, r } = await run(sort);
    expect(val(r).points.length).toBe(60);
    expect(s.calls.filter(isSort).length).toBeGreaterThan(1);
  });
  it('takes a label written P03 as the third point', async () => {
    const sort = (c: Call) => ({ points: pointsAsked(c).map((p) => ({
      p, title: modelTitle(p), workstream: 'Legal', same: p === 60 && c.prompt.includes('\nP3: ') ? 'P03' : '',
    })) });
    const { r } = await run(sort);
    expect(val(r).points[59].same).toEqual({ point: 2 });
  });
  it('keeps the service\'s own refusal when one point is too long for any call', async () => {
    const s = issueSetup((c: Call) => {
      if (isSort(c)) throw tooLong('SERVICE-TEXT: input too long');
      return stand(plain(3))(c);
    });
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: [], workstreams: ['Legal'] });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain('SERVICE-TEXT');
  });
  it('halves points that alone do not fit when there are no findings', async () => {
    const s = issueSetup(stand(plain(40)));
    s.svc.inputLimit = () => 600;
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: [], workstreams: ['Legal'] });
    expect(val(r).points.length).toBe(40);
    expect(s.calls.filter(isSort).length).toBeGreaterThan(1);
  });
  it('tries a share of one candidate before it gives up on a point the service refuses with several', async () => {
    const big = [{ n: '1', text: `Point one. ${'The borrower shall deliver the executed agreement. '.repeat(30)}` }];
    const findings = Array.from({ length: 4 }, (_, k) => ({
      id: `f${k}`, title: `Finding ${k}`, text: 'The security package is incomplete. '.repeat(9),
    }));
    const base = stand(big);
    let biggest = 0;
    const s = issueSetup((c: Call) => {
      if (!isSort(c)) return base(c);
      const tokens = tokensOf(c.prompt);
      if (tokens > CEILING) throw tooLong('prompt is too long');
      biggest = Math.max(biggest, tokens);
      return base(c);
    });
    s.svc.inputLimit = () => 1800;
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings, workstreams: ['Legal'] });
    expect(val(r).points.length).toBe(1);
    expect(biggest).toBeLessThanOrEqual(CEILING);
  });
  it('fails when one finding is too long for any call', async () => {
    setting.issuesBatch = 4;
    try {
      const s = issueSetup(stand(plain(3)));
      s.svc.inputLimit = () => LIMIT;
      const findings = [{ id: 'f0', title: 'Huge', text: 'A very long finding. '.repeat(3000) }];
      const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings, workstreams: ['Legal'] });
      expect(r.ok).toBe(false);
    } finally {
      setting.issuesBatch = 400;
    }
  });
  it('asks a part with no findings and no earlier points in one call', async () => {
    const s = issueSetup(stand(plain(3)));
    const r = await s.ai.issuesList!({ dealId: 'd1', doc, findings: [], workstreams: ['Legal'] });
    expect(val(r).points.length).toBe(3);
    expect(s.calls.filter(isSort).length).toBe(1);
  });
});

it.each([
  ['  crédit RISK  ', 'Credit Risk'],
  ['Credit  Risk', ''],
  ['ひかり Capital', ''],
])('matches an issues-list workstream by the name rule (%j)', async (workstream, expected) => {
  const reply = stand([{ n: '1', text: 'Review the commercial risks.' }], {
    sort: () => ({ points: [{ p: 1, title: 'Review the commercial risks', workstream }] }),
  });
  const s = setup(reply, { d1: rec }, { shared: new Mem(), installId: 'pc' });
  const workstreams = ['Credit Risk', 'ヒカリ Capital'];
  const result = await s.ai.issuesList!({ dealId: 'd1', doc, findings: [], workstreams });
  expect(val(result).points[0].workstream).toBe(expected);
});

it('records the original cutoff when sorting returns no complete point', async () => {
  const partial = '{"points":[{"p":1,"works';
  const cutoff = cutOff('provider stopped supplying sorting tokens', partial);
  const kept = vi.fn();
  const replies = issuesListReplies(async () => { throw cutoff; }, kept);
  expect(await replies.askIssueSort({ model: 'test-model', prompt: '', files: [] }, () => false)).toEqual([]);
  expect(kept).toHaveBeenCalledExactlyOnceWith(
    partial, expect.stringContaining('provider stopped supplying sorting tokens'), 'test-model',
  );
});

it('does not record a rejection when sorting accepts the complete prefix of a cutoff', async () => {
  const cutoff = cutOff('provider stopped supplying sorting tokens', '{"points":[{"p":1},{"p":2,"works');
  const kept = vi.fn();
  const replies = issuesListReplies(async () => { throw cutoff; }, kept);
  expect(await replies.askIssueSort({ model: 'test-model', prompt: '', files: [] }, () => false)).toEqual([{ p: 1 }]);
  expect(kept).not.toHaveBeenCalled();
});
