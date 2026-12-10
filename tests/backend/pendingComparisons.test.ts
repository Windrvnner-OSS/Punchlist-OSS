// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { deferred } from '../fixtures/deferred';
import { type Call, deal, doc, FA, quoted, setup, tag, val } from './aiKit';

const at = '2026-01-01T00:00:00Z';
const triesPerRead = 1 + control.limits.aiRetries;
const isRelation = (call: Call) => call.prompt.startsWith('Judge document relations.');

function reportPrompts(fixture: ReturnType<typeof setup>) {
  const sorted: string[] = [];
  fixture.svc.reports = ({ prompt }) => {
    sorted.push(prompt);
    return JSON.stringify({ reports: [], unsure: [] });
  };
  return sorted;
}

function covenantAnswer(call: Call, subject: ReturnType<typeof doc>) {
  return {
    status: 'found', text: 'The covenant is 1.10x. [1]', sources: [quoted({ doc: tag(call, subject), page: 1 })],
  };
}

function covenantDraft(fixture: ReturnType<typeof setup>) {
  return fixture.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the covenant?' }).then(val);
}

async function expectCovenantFrom(fixture: ReturnType<typeof setup>, subject: ReturnType<typeof doc>) {
  const draft = await covenantDraft(fixture);
  expect(draft.status).toBe('found');
  expect(draft).toMatchObject({ sources: [{ docId: subject.docId }] });
}

it('keeps a pending PDF from answering Q&A on its own until a successful ordinary relation lands', async () => {
  const subject = doc(12, 'Covenant.pdf', { summary: 'Covenant threshold' });
  const fixture = setup((call) => covenantAnswer(call, subject), { d1: [subject] }, { describes: true });
  try {
    expect((await covenantDraft(fixture)).status).toBe('none');
    subject.relations = { same: [], reason: 'Independent' };
    await expectCovenantFrom(fixture, subject);
  } finally {
    await fixture.ai.close();
  }
});

it('describes a pending PDF and retries its exhausted relation on a following run', async () => {
  const subject = doc(12, 'Covenant.pdf');
  const recs = { d1: [subject, { ...FA, relations: { same: [], reason: 'Independent' } }] };
  const fixture = setup((call) => isRelation(call) ? '' : { items: [] },
    recs, { describes: true, relate: true });
  try {
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(recs.d1[0].summary).toBe('This is Covenant.pdf.');
    expect(recs.d1[0].relationAttempt?.tries).toBe(1);
    expect(fixture.calls.filter(isRelation)).toHaveLength(triesPerRead);
    expect(recs.d1[0].relations).toBeUndefined();

    const record = recs.d1[0];
    record.relationAttempt = { tries: control.limits.describeTries, at };
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.described('d1');
    expect(recs.d1[0].relationAttempt?.tries).toBe(control.limits.describeTries + 1);
    expect(fixture.calls.filter(isRelation)).toHaveLength(2 * triesPerRead);
    expect(recs.d1[0].relations).toBeUndefined();
  } finally {
    await fixture.ai.close();
  }
});

it('discovers an unread advisor report without checklist items or findings', async () => {
  const subject = doc(12, 'Engineering review.pdf');
  const recs = { d1: [subject] };
  const fixture = setup(() => ({ same: [], comparison: null, reason: 'Independent report' }),
    recs, { describes: true, relate: true, describe: () => ({ summary: 'Independent engineering advisor report' }) });
  const sorted = reportPrompts(fixture);
  try {
    await deal(fixture.repo);
    expect(val(await fixture.repo.list('item', 'd1'))).toEqual([]);
    expect(val(await fixture.repo.list('finding', 'd1'))).toEqual([]);
    for (let sweep = 0; sweep < 3; sweep++) {
      val(await fixture.ai.firstPass('d1'));
      await fixture.ai.settled();
    }
    expect(recs.d1[0].summary).toBe('Independent engineering advisor report');
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
  }
});

it('retries a deferred report description after its rest and sweeps without another trigger', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(at));
  const subject = doc(12, 'Engineering review.pdf');
  const recs = { d1: [subject] };
  const fixture = setup(() => ({ same: [], comparison: null, reason: 'Independent report' }), recs, {
    describes: true,
    relate: true,
    describe: (_call, attempt) => ({ summary: attempt === 1 ? '' : 'Independent engineering advisor report' }),
    clock: () => new Date().toISOString(),
  });
  const sorted = reportPrompts(fixture);
  try {
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.settled();
    expect(recs.d1[0].undescribed?.tries).toBe(1);
    await vi.advanceTimersByTimeAsync(control.timings.describeRest - 1);
    expect(fixture.describeCalls).toHaveLength(1);
    expect(sorted).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(recs.d1[0].summary).toBe('Independent engineering advisor report');
    expect(fixture.describeCalls).toHaveLength(2);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it.each(['success', 'exhaustion'])('retries a deferred report relation through %s without another trigger', async (
  outcome,
) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(at));
  const subject = doc(12, 'Engineering review.pdf', { summary: 'Independent engineering advisor report' });
  const recs = { d1: [subject] };
  const fixture = setup(() => {
    if (outcome === 'exhaustion' || !recs.d1[0].relationAttempt) {
      throw Object.assign(new Error('Provider rejected the request'), { status: 400 });
    }
    return { same: [], comparison: null, reason: 'Independent report' };
  }, recs, { describes: true, relate: true, clock: () => new Date().toISOString() });
  const sorted = reportPrompts(fixture);
  try {
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.settled();
    expect(recs.d1[0].relationAttempt?.tries).toBe(1);
    expect(fixture.calls.filter(isRelation)).toHaveLength(1);

    const attempts = outcome === 'exhaustion' ? control.limits.describeTries : 2;
    for (let attempt = 1; attempt < attempts; attempt++) {
      await vi.advanceTimersByTimeAsync(control.timings.describeRest * 5 ** (attempt - 1) - 1);
      expect(fixture.calls.filter(isRelation)).toHaveLength(attempt);
      expect(sorted).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await fixture.ai.settled();
      expect(fixture.calls.filter(isRelation)).toHaveLength(attempt + 1);
    }
    expect(recs.d1[0].relationAttempt?.tries).toBe(outcome === 'exhaustion' ? attempts : undefined);
    expect(recs.d1[0].relations?.reason).toBe(outcome === 'success' ? 'Independent report' : undefined);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
    await vi.advanceTimersByTimeAsync(control.timings.describeRest * 5 ** (attempts - 1));
    await fixture.ai.settled();
    expect(fixture.calls.filter(isRelation)).toHaveLength(attempts);
    expect(fixture.describeCalls).toHaveLength(0);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('honors a deferred report relation deadline saved by another host', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(at));
  const subject = doc(12, 'Engineering review.pdf', {
    summary: 'Independent engineering advisor report',
    undescribed: { tries: control.limits.describeTries, at },
    relationAttempt: { tries: 2, at },
  });
  const recs = { d1: [subject] };
  const fixture = setup(() => ({ same: [], comparison: null, reason: 'Independent report' }), recs, {
    describes: true, relate: true, clock: () => new Date().toISOString(),
  });
  const sorted = reportPrompts(fixture);
  try {
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.settled();
    await vi.advanceTimersByTimeAsync(control.timings.describeRest * 5 - 1);
    expect(fixture.calls.filter(isRelation)).toHaveLength(0);
    expect(sorted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(recs.d1[0].relations?.reason).toBe('Independent report');
    expect(recs.d1[0].relationAttempt).toBeUndefined();
    expect(fixture.describeCalls).toHaveLength(0);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('does not start a relation round just for a resting description', async () => {
  const resting = doc(12, 'Engineering review.pdf', { undescribed: { tries: 1, at } });
  const other = doc(13, 'Covenant.pdf', {
    summary: 'Covenant threshold', relationAttempt: { tries: 1, at: '2025-12-31T00:00:00Z' },
  });
  const fixture = setup(() => ({ same: [], comparison: null, reason: 'Independent' }), { d1: [resting, other] }, {
    describes: true, relate: true, clock: () => at,
  });
  try {
    fixture.ai.describeSoon('d1', [resting.docId]);
    await fixture.ai.described('d1');
    expect(fixture.describeCalls).toEqual([]);
    expect(fixture.calls.filter(isRelation)).toEqual([]);
  } finally {
    await fixture.ai.close();
  }
});

it('lets a PDF support a draft on its own and reschedules reports after relation exhaustion', async () => {
  const subject = doc(12, 'Engineering review.pdf', { summary: 'Engineering review' });
  const recs = { d1: [subject] };
  const sorted: string[] = [];
  let now = Date.parse(at);
  const fixture = setup((call) => isRelation(call) ? '' : covenantAnswer(call, subject),
    recs, { describes: true, relate: true, clock: () => new Date(now).toISOString() });
  fixture.svc.reports = ({ prompt }) => {
    sorted.push(prompt);
    return JSON.stringify({ reports: [], unsure: [] });
  };
  const resume = deferred<void>();
  try {
    await deal(fixture.repo);
    for (let attempt = 0; attempt < control.limits.describeTries; attempt++) {
      fixture.ai.describeSoon('d1', [subject.docId]);
      await fixture.ai.described('d1');
      expect(recs.d1[0].relationAttempt?.tries).toBe(attempt + 1);
      if (attempt + 1 < control.limits.describeTries) {
        expect((await covenantDraft(fixture)).status).toBe('none');
      }
      now += control.timings.describeRest * 5 ** attempt;
    }
    await fixture.ai.settled();
    expect(fixture.calls.filter(isRelation)).toHaveLength(control.limits.describeTries * triesPerRead);
    expect(recs.d1[0].relations).toBeUndefined();
    // The draft may queue a later retry. Hold it so only the exhausted state can qualify this citation.
    const reply = fixture.svc.script;
    fixture.svc.script = async (call) => {
      if (call.prompt.startsWith('Judge document relations.')) await resume.promise;
      return reply(call);
    };
    await expectCovenantFrom(fixture, subject);
    expect(recs.d1[0].relationAttempt?.tries).toBe(control.limits.describeTries);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    resume.resolve();
    await fixture.ai.close();
  }
});

it('lets a PDF support a draft on its own and reschedules reports after description exhaustion', async () => {
  const subject = doc(12, 'Engineering review.pdf');
  const recs = { d1: [subject] };
  let now = Date.parse(at);
  const fixture = setup((call) => covenantAnswer(call, subject), recs, {
    describes: 'here', describe: () => '', clock: () => new Date(now).toISOString(),
  });
  const sorted = reportPrompts(fixture);
  try {
    await deal(fixture.repo);
    expect((await covenantDraft(fixture)).status).toBe('none');
    for (let attempt = 0; attempt < control.limits.describeTries; attempt++) {
      fixture.ai.describeSoon('d1', [subject.docId]);
      await fixture.ai.described('d1');
      now += control.timings.describeRest * 5 ** attempt;
    }
    await fixture.ai.settled();
    expect(fixture.describeCalls).toHaveLength(control.limits.describeTries * triesPerRead);
    expect(recs.d1[0].summary).toBeUndefined();
    expect(recs.d1[0].relationAttempt).toBeUndefined();
    await expectCovenantFrom(fixture, subject);
    expect(sorted.some((prompt) => prompt.includes(subject.docId))).toBe(true);
  } finally {
    await fixture.ai.close();
  }
});

it('lets a PDF support a draft on its own when descriptions are not configured', async () => {
  const subject = doc(12, 'Covenant.pdf');
  const fixture = setup((call) => covenantAnswer(call, subject), { d1: [subject] });
  try {
    await expectCovenantFrom(fixture, subject);
    expect(fixture.describeCalls).toHaveLength(0);
    expect(fixture.calls.filter(isRelation)).toHaveLength(0);
  } finally {
    await fixture.ai.close();
  }
});
