// @vitest-environment node
import { expect, it } from 'vitest';
import { control } from '../../src/control';
import { deal, doc, FA, quoted, setup, tag, val } from './aiKit';

const at = '2026-01-01T00:00:00Z';

it('keeps a pending PDF from answering Q&A on its own until a successful ordinary relation lands', async () => {
  const subject = doc(12, 'Covenant.pdf', { summary: 'Covenant threshold' });
  const fixture = setup((call) => ({
    status: 'found', text: 'The covenant is 1.10x. [1]', sources: [quoted({ doc: tag(call, subject), page: 1 })],
  }), { d1: [subject] }, { describes: true });
  const draft = () => fixture.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the covenant?' });
  try {
    expect(val(await draft()).status).toBe('none');
    subject.relations = { same: [], reason: 'Independent' };
    expect(val(await draft()).status).toBe('found');
  } finally {
    await fixture.ai.close();
  }
});

it('describes a pending PDF and retries its exhausted relation on a following run', async () => {
  const subject = doc(12, 'Covenant.pdf');
  const recs = { d1: [subject, { ...FA, relations: { same: [], reason: 'Independent' } }] };
  const fixture = setup((call) => call.prompt.startsWith('Judge document relations.') ? '' : { items: [] },
    recs, { describes: true, relate: true });
  try {
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(recs.d1[0].summary).toBe('This is Covenant.pdf.');
    expect(recs.d1[0].relationAttempt?.tries).toBe(1);
    expect(recs.d1[0].relations).toBeUndefined();

    const record = recs.d1[0];
    record.relationAttempt = { tries: control.limits.describeTries, at };
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.described('d1');
    expect(recs.d1[0].relationAttempt?.tries).toBe(control.limits.describeTries + 1);
    expect(recs.d1[0].relations).toBeUndefined();
  } finally {
    await fixture.ai.close();
  }
});

it('reschedules the report sweep when the last failed relation attempt unblocks a PDF', async () => {
  const subject = doc(12, 'Engineering review.pdf', {
    summary: 'Engineering review', relationAttempt: { tries: control.limits.describeTries - 1, at },
  });
  const recs = { d1: [subject, { ...FA, relations: { same: [], reason: 'Independent' } }] };
  const tried: string[] = [];
  const sorted: string[] = [];
  const fixture = setup((call) => {
    if (!call.prompt.startsWith('Judge document relations.')) return { items: [] };
    tried.push(call.prompt);
    return '';
  }, recs, { describes: true, relate: true, clock: () => '2026-12-01T00:00:00Z' });
  fixture.svc.reports = ({ prompt }) => {
    sorted.push(prompt);
    return JSON.stringify({ reports: [], unsure: [] });
  };
  try {
    await deal(fixture.repo);
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    await fixture.ai.settled();
    expect(tried.length).toBeGreaterThan(0);
    expect(recs.d1[0].relationAttempt?.tries).toBe(control.limits.describeTries);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
  }
});

it('reschedules the report sweep after local description exhaustion without a relation attempt', async () => {
  const subject = doc(12, 'Engineering review.pdf');
  const recs = { d1: [subject] };
  let now = Date.parse(at);
  const fixture = setup(() => ({ items: [] }), recs, {
    describes: 'here', describe: () => '', clock: () => new Date(now).toISOString(),
  });
  const sorted: string[] = [];
  fixture.svc.reports = ({ prompt }) => {
    sorted.push(prompt);
    return JSON.stringify({ reports: [], unsure: [] });
  };
  try {
    await deal(fixture.repo);
    for (let attempt = 0; attempt < control.limits.describeTries; attempt++) {
      fixture.ai.describeSoon('d1', [subject.docId]);
      await fixture.ai.described('d1');
      now += control.timings.describeRest * 5 ** attempt;
    }
    await fixture.ai.settled();
    expect(fixture.describeCalls.length).toBeGreaterThan(0);
    expect(recs.d1[0].summary).toBeUndefined();
    expect(recs.d1[0].relationAttempt).toBeUndefined();
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
  }
});
