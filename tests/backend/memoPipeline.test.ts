import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { tokensOf } from '../../src/backend/limits';
import { memoContent } from '../../src/domain/memo';
import { memoDocument } from '../../src/domain/memoDoc';
import { memRepo, type MemRepo } from '../adapters/memRepo';
import { by, clock, deal, finding, Mem, setup, val, type Call } from './memoKit';
import { scaleMemoInput } from '../fixtures/memoScale';
import { recordMatches } from './reviewKit';

import { expect, it, vi } from 'vitest';

vi.setConfig(processDeadlines('testTimeout'));

const SCALE_FINDINGS = scaleMemoInput.findings.filter((finding) => finding.status === 'open');

it.each([false, true])('keeps a valid rating beside null (cut-off reply: %s)', async (cut) => {
  const first = '{"ratings":[null,{"id":"f_1","rating":"High"}';
  const rejected = cut ? `${first},{"id":"f_` : `${first}, {"id":8,"rating":"High"}]}`;
  const s = setup(
    (call, attempt) => attempt === 1 ? rejected : by({ f_1: 'Low', f_2: 'Low' })(call),
    undefined, undefined, undefined, undefined, undefined, new Mem(),
  );
  await deal(s.repo);
  await finding(s.repo, "f_1", "First finding");
  await finding(s.repo, "f_2", "Second finding");
  expect(val(await s.ai.memo!('d1')).ratings).toEqual({ f_1: 'High', f_2: 'Low' });
  const errors = [expect.stringContaining('ratings[0]')];
  if (cut) errors.push(expect.stringContaining('stopped before its end'));
  expect(await s.ai.callLog({ step: 'memo' })).toContainEqual(expect.objectContaining({
    replies: [rejected], errors: expect.arrayContaining(errors),
  }));
});

it('keeps three summary paragraphs on the first page, including the unresolved rating disclosure', async () => {
  const paragraphs = [
    'The agreement expires in June.',
    'The approval is still pending.',
    'Open findings have unresolved ratings.',
  ];
  const s = setup(() => ({ ratings: [] }), () => ({ paragraphs }));
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Pending approval');
  const result = val(await s.ai.memo!('d1'));
  expect(result.summary).toEqual(paragraphs);
  const content = memoContent({ ...scaleMemoInput, summary: result.summary });
  const [pageOne] = (memoDocument(content, 'AI').xml ?? '').split('<text:h text:style-name="HBreak"');
  expect(pageOne).toContain(paragraphs[2]);
});

it('sends an overlong summary back and keeps the last usable text when it remains over the target', async () => {
  const paragraphs = [
    'The approval remains pending. '.repeat(600), 'The agreement expires.', 'The rating is unresolved.',
  ];
  const s = setup(() => ({ ratings: [] }), () => ({ paragraphs }),
    undefined, undefined, undefined, undefined, new Mem());
  await deal(s.repo);
  expect(val(await s.ai.memo!('d1')).summary).toEqual(paragraphs);
  expect(s.sums.map((call) => call.model)).toEqual(['standard', 'standard', 'thorough']);
  expect(s.sums[1].prompt).toContain('words');
  expect(s.sums[1].prompt).toContain('You replied:');
  const rejected = (await s.ai.callLog({ step: 'memo' })).filter((row) => 'replies' in row && row.replies.length);
  expect(rejected).toHaveLength(3);
  for (const row of rejected) expect(row).toMatchObject({
    replies: [JSON.stringify({ paragraphs })], errors: expect.arrayContaining([expect.stringContaining('words')]),
  });
});

const everyRating = (rating: string) => (call: Call) => ({
  ratings: recordMatches(call.prompt).map((match) => ({ id: match[1], rating })),
});

async function seedMany(repo: MemRepo, count: number, words = '') {
  await deal(repo);
  const records = Array.from({ length: count }, (_, index) => {
    const sample = SCALE_FINDINGS[index % SCALE_FINDINGS.length];
    const id = `f_01HZZZZZZZZZZZZZZZZZZZ${String(index).padStart(4, '0')}`;
    return { ...sample, id, dealId: 'd1', body: [...sample.body, words] };
  });
  val(await repo.transaction({
    writes: records.map((data) => ({ kind: 'finding', id: data.id, data, expectedRev: null })),
    index: { dealId: 'd1', add: records.map(({ id }) => ({ kind: 'finding', id })) },
  }));
}

it('reuses shared ratings, grouping and summary on a second PC and regroups one changed finding', async () => {
  const group = (call: Call) => ({
    risks: [{ title: 'Pending consents', findings: recordMatches(call.prompt).map(([, id]) => id) }],
  });
  const first = setup(everyRating('Low'), undefined, undefined, undefined, undefined, group);
  await seedMany(first.repo, 2000);
  const initial = val(await first.ai.memo!('d1'));
  const second = setup(everyRating('Low'), undefined, first.shared, first.repo, 'pc2', group);
  expect(val(await second.ai.memo!('d1'))).toEqual(initial);
  expect([...second.rates, ...second.groups, ...second.sums]).toHaveLength(0);
  const id = 'f_01HZZZZZZZZZZZZZZZZZZZ0000';
  await finding(first.repo, id, 'A different approval is now pending', {}, 1);
  val(await second.ai.memo!('d1'));
  expect(second.rates).toHaveLength(1);
  expect(second.groups).toHaveLength(first.groups.length);
  expect(second.sums).toHaveLength(1);
});

it('groups 2,000 findings within the output limit and merges the groups by their handles', async () => {
  const s = setup(everyRating('Low'), () => ({ paragraphs: ['The deal has open findings.'] }),
    new Mem(), memRepo(clock), 'pc1', (call) => {
      const ids = recordMatches(call.prompt).map((match) => match[1]);
      if (ids.length > 100 && ids[0].startsWith('f_')) throw Object.assign(new Error('cut'), { code: 'cutoff' });
      return { risks: [{ title: 'Pending consents', findings: ids }] };
    });
  s.svc.outputLimit = () => 1650;
  await seedMany(s.repo, 2000);
  const result = val(await s.ai.memo!('d1'));
  expect(s.groups.length + s.sums.length).toBeGreaterThan(2);
  expect(result.risks).toHaveLength(1);
  expect(new Set(result.risks![0].findings).size).toBe(2000);
});

it('briefs four hundred long findings in calls under the model input limit', async () => {
  const limit = 2400;
  const s = setup(everyRating('Low'), (call) => {
    if (tokensOf(call.prompt) > limit) throw Object.assign(new Error('Too long'), { code: 'toolong' });
    return { paragraphs: ['The findings describe the outstanding terms.'] };
  });
  s.svc.inputLimit = () => limit;
  await seedMany(s.repo, 400, 'The consent must be filed before completion. '.repeat(30));
  expect(val(await s.ai.dealBrief('d1')).paragraphs).toEqual(['The findings describe the outstanding terms.']);
  expect(s.sums.length).toBeGreaterThan(2);
  expect(s.sums.every((call) => tokensOf(call.prompt) <= limit)).toBe(true);
});

it.each(['document wrapper', 'provider wrapper', 'bare', 'exhausted'])(
  'does not print an issued summary fence code (%s)', async (wrapper) => {
    const ordinary = 'BEGIN DOCUMENT TEXT 5bef72df-6cc1-4f89-a4c1-aeaef68f904b \uF0B7 The consent is pending.';
    const s = setup(everyRating('High'), ({ prompt }, attempt) => {
      const code = /BEGIN DOCUMENT TEXT ([\da-f-]{36})\n/.exec(prompt)?.[1];
      if (attempt > 1 && wrapper !== 'exhausted') return { paragraphs: [ordinary] };
      const echo = wrapper === 'document wrapper' ? `[Document ${code}]`
        : wrapper === 'provider wrapper' ? `filecite\uE200${code}\uE202` : code;
      return { paragraphs: [`The consent is pending. ${echo}`] };
    });
    await deal(s.repo);
    await finding(s.repo, 'f_01HZZZZZZZZZZZZZZZZZZZZ110', 'Consent pending');
    const result = await s.ai.memo!('d1');
    if (wrapper === 'exhausted') {
      expect(result).toMatchObject({ ok: false, error: {
        cause: expect.stringContaining('echoed a document fence code'),
      } });
    } else {
      expect(val(result).summary).toEqual([ordinary]);
      expect(s.sums[1].prompt).toContain('not a name or a source');
    }
  },
);

it('keeps 501 usable risk groups beside one non-text title and logs the rejected entry', async () => {
  const s = setup(everyRating('Low'), undefined, undefined, undefined, undefined, ({ prompt }) => ({
    risks: recordMatches(prompt).map(([, id], index) => ({
      title: index === 250 ? ['Approval still pending', 42] : `Grouped risk ${index}`,
      findings: [id],
    })),
  }), new Mem());
  await seedMany(s.repo, 502);
  const { risks } = val(await s.ai.memo('d1'));
  const rows = await s.ai.callLog();
  expect(rows).toHaveLength(s.rates.length + s.groups.length + s.sums.length);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row).toMatchObject({ step: 'memo', agent: 'memo' });
  expect(rows).toContainEqual(expect.objectContaining({
    item: expect.arrayContaining(['f_01HZZZZZZZZZZZZZZZZZZZ0000']),
  }));
  expect(s.groups).toHaveLength(1);
  expect(rows).toContainEqual(expect.objectContaining({
    replies: [expect.stringContaining('"title":["Approval still pending",42]')],
    errors: expect.arrayContaining([expect.stringContaining('risks[250].title')]),
  }));
  expect(risks?.filter(({ title }) => title.startsWith('Grouped risk '))).toHaveLength(501);
  expect(s.failures.lines).toContainEqual(expect.objectContaining({
    what: 'summary groups',
    cause: expect.stringContaining('risks[250].title: Text list member 2 is not a string'),
    reply: expect.stringContaining('"title":["Approval still pending",42]'),
  }));
});

it('does not save wholly malformed grouping as a successful empty grouping', async () => {
  let attempts = 0;
  const fixture = setup(everyRating('Low'), undefined, new Mem(), memRepo(clock), 'pc1', () => ({
    risks: ++attempts === 1 ? [null, 4]
      : [{ title: 'Consent still pending', findings: ['f_1', 'f_2'] }],
  }));
  await deal(fixture.repo);
  await finding(fixture.repo, 'f_1', 'Missing consent');
  await finding(fixture.repo, 'f_2', 'Pending signature');
  expect(val(await fixture.ai.memo('d1')).risks).toHaveLength(2);
  expect(val(await fixture.ai.memo('d1')).risks).toEqual([
    { title: 'Consent still pending', findings: ['f_1', 'f_2'] },
  ]);
});

it.each([true, false])('re-asks incomplete grouping before storing a complete reply (bad member: %s)', async (bad) => {
  let complete = false;
  const grouped = [
    { title: 'Consent pending', findings: ['f_1', 'f_2'] },
    { title: 'Approval missing', findings: ['f_3', 'f_4'] },
  ];
  const fixture = setup(by({ f_1: 'Low', f_2: 'Low', f_3: 'Low', f_4: 'Low' }),
    undefined, undefined, undefined, undefined, () => ({
      risks: complete ? grouped : [grouped[0], { title: 'Approval missing', findings: bad ? ['f_3', 4] : ['f_3'] }],
    }));
  await deal(fixture.repo);
  for (const id of ['f_1', 'f_2', 'f_3', 'f_4']) await finding(fixture.repo, id, id);
  expect(val(await fixture.ai.memo('d1')).risks).toEqual(expect.arrayContaining([
    grouped[0], { title: 'Approval missing', findings: ['f_3'] },
  ]));
  complete = true;
  expect(val(await fixture.ai.memo('d1')).risks).toEqual(expect.arrayContaining(grouped));
  expect(fixture.groups).toHaveLength(2);
  val(await fixture.ai.memo('d1'));
  expect(fixture.groups).toHaveLength(2);
});

it('does not store grouping when all findings were placed but a member was rejected', async () => {
  const fixture = setup(by({ f_1: 'Low', f_2: 'Low' }), undefined, undefined, undefined, undefined, () => ({
    risks: [
      { title: 'Consent pending', findings: ['f_1', 'f_2'] },
      { title: 'Malformed', findings: [4] },
    ],
  }));
  await deal(fixture.repo);
  for (const id of ['f_1', 'f_2']) await finding(fixture.repo, id, id);
  val(await fixture.ai.memo('d1'));
  val(await fixture.ai.memo('d1'));
  expect(fixture.groups).toHaveLength(2);
});

it('sends back a merged title that repeats a handle shown in the merge prompt', async () => {
  let mergeAttempts = 0;
  const s = setup(everyRating('Low'), undefined, undefined, undefined, undefined, ({ prompt }) => {
    const ids = recordMatches(prompt).map(([, id]) => id);
    const merging = ids[0].startsWith('risk_');
    const title = merging && ++mergeAttempts === 1 ? `Pending consents (${ids[0]})` : 'Pending consents';
    return { risks: [{ title, findings: ids }] };
  });
  s.svc.outputLimit = () => 1650;
  await seedMany(s.repo, 200);
  const result = val(await s.ai.memo('d1'));
  expect(mergeAttempts).toBe(2);
  expect(result.risks).toEqual([{ title: 'Pending consents', findings: expect.any(Array) }]);
  expect(result.risks?.[0].findings).toHaveLength(200);
});

it('can still escalate a summary when repeated fence echoes exhaust the standard model', async () => {
  const paragraph = 'The consent is pending.';
  const s = setup(everyRating('High'), ({ model, prompt }) => {
    const code = /BEGIN DOCUMENT TEXT ([\da-f-]{36})\n/.exec(prompt)?.[1];
    return { paragraphs: [model === 'thorough' ? paragraph : `${paragraph} [Document ${code}]`] };
  });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Consent pending');
  expect(val(await s.ai.memo('d1')).summary).toEqual([paragraph]);
  expect(s.sums.at(-1)?.model).toBe('thorough');
});

it('model brief and memo still strip markers and keep legal brackets', async () => {
  const fixture = setup(everyRating('Low'), () => ({ paragraphs: ['Clause [4]. [^1] [^absent]'] }));
  await deal(fixture.repo);
  await finding(fixture.repo, 'f_1', 'Consent pending');
  expect.soft(val(await fixture.ai.dealBrief('d1')).paragraphs).toEqual(['Clause [4].']);
  expect.soft(val(await fixture.ai.memo('d1')).summary).toEqual(['Clause [4].']);
});
