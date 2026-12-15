// @vitest-environment node
import { make } from '../app/conversationsKit';
import { runCalls } from '../fixtures/runCalls';
import { withStopSignal } from '../../src/backend/signInToken';
import { endedByStop } from '../../src/backend/stopped';
// The check agent at the size of a real deal: the repo's 2,400-item checklist against a data room of about 1,000
// documents in deep folders, some in several drafts, with 100+ planted conflicts and five subjects with no document.
// The stand-in agent finds each item's subject by name and the stand-in standard model judges what it cites.
import { beforeAll, describe, it, expect } from 'vitest';
import { noted, installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { deferred } from '../fixtures/deferred';
import {
  setup, doc, val, deal, Mem, LISTED_ID, runState, type Call, recordMatches, isAgentAsk, qid, question,
} from './reviewKit';
import { dealList } from './dealList';
import { auditScale } from '../fixtures/auditScale';
import { fencedPattern } from './fence';
import type { Finding } from '../../src/domain/model';
import { ATTACHED, roomPath } from '../../src/backend/roomPath';

const { items: texts } = dealList();
const SUBJECT = /the (.+?)(?: has| is| may| runs| needs| was| does| survives| counterparty| co| matches| permit|$)/i;
const subjectOf = (text: string) => SUBJECT.exec(text)?.[1] ?? '';
const MISSING = [
  'decommissioning plan', 'ALTA survey', 'water rights', 'NERC registration', 'major maintenance reserve',
];
const subjects = [...new Set(texts.map(subjectOf))].filter(Boolean);
const present = subjects.filter((s) => !MISSING.some((m) => s.includes(m)));
const nameOf = (subject: string) => `${subject}.pdf`;
const attachedNames = new Set(['power purchase agreement', 'easement', 'legal opinion'].map(nameOf));
/** a subject's document, by its whole path in the data room: a document is read by id or path, never by name */
const pathOf = (subject: string) => {
  const rec = room.find((r) => r.name === nameOf(subject))!;
  return rec.folder === ATTACHED ? `Attachments/${rec.name}` : roomPath(rec);
};
/** a document per subject four folders down, a second draft for every fourth, and filler documents around them */
const room = present.flatMap((s, i) => {
  const folder = `Deal/${String(i % 12).padStart(2, '0')} Section/Group ${i % 7}/${s}`;
  const drafts = i % 4 ? [] : [`${s} v2.pdf`];
  return [nameOf(s), ...drafts].map((name) => ({ name, folder }));
}).concat(Array.from({ length: 930 }, (_, i) => ({ name: `Filler ${i}.pdf`, folder: `Deal/Filler/Box ${i % 40}` })))
  .map((d, i) => doc(i + 1, d.name, {
    ...(attachedNames.has(d.name)
      ? { folder: ATTACHED, rel: `d1/scale-install/file-${i}.pdf` }
      : { rel: `${d.folder}/${d.name}` }),
    words: d.name.toLowerCase().split(/\W+/).filter(Boolean),
  }));
const items = texts.map((text, i) => ({ id: `c${i + 1}`, text }));
const hasDoc = (text: string) => present.includes(subjectOf(text));
/** every 15th item that has a document is planted as a conflict */
const planted = new Set(items.filter((it, i) => hasDoc(it.text) && i % 15 === 5).map((it) => it.id));

/**
 * finds each item's subject by name, reads what it found, and cites it; a planted item is called a finding, for the
 * standard model to settle, an item with no document is a gap
 */
function agent() {
  // runs of one check go together, so each keeps its batch by its conversation
  const batchOf = runState((c: Call) => /This is turn 1 of/.test(c.prompt)
    ? recordMatches(c.prompt).map((m) => ({ id: m[1], text: m[2] })) : undefined);
  return (c: Call) => {
    const turn = +/This is turn (\d+) of/.exec(c.prompt)![1];
    const batch = batchOf(c)!;
    if (turn <= batch.length) {
      const subject = subjectOf(batch[turn - 1].text);
      if (turn === 1 && hasDoc(batch[0].text) && pathOf(subject).startsWith('Attachments/')) {
        return { tool: 'open_folder', folder: 'Attachments' };
      }
      return { tool: 'find', query: subject };
    }
    const wanted = [...new Set(batch.filter((it) => hasDoc(it.text)).map((it) => pathOf(subjectOf(it.text))))];
    if (turn === batch.length + 1 && wanted.length) return { tool: 'read', docs: wanted };
    const listed = new RegExp(`^(${LISTED_ID}): (?:.*/)?([^/\\n]*?)(?: \\(\\d+ pages\\))?$`, 'gm');
    const opened = new Map([...c.prompt.matchAll(listed)]
      .map((m) => [m[2], m[1]]));
    return { items: batch.map((it) => {
      const id = opened.get(nameOf(subjectOf(it.text)));
      const result = planted.has(it.id) ? 'finding' : 'ok';
      return id ? { id: it.id, result, where: [{ doc: id, page: 1, quote: 'As the item requires.' }] }
        : { id: it.id, result: 'gap', need: subjectOf(it.text) };
    }) };
  };
}

/** the standard model: a planted item is a conflict on the document it was given, the rest are satisfied */
const standard = (c: Call) => ({ items: recordMatches(c.prompt).map((m) => {
  const subject = subjectOf(m[2]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const doc = new RegExp(`^(${LISTED_ID}): (?:.*/)?${subject}\\.pdf`, 'm')
    .exec(c.prompt)?.[1];
  const path = pathOf(subjectOf(m[2]));
  const where = [{ doc: path.startsWith('Attachments/') ? path : doc, page: 2, quote: 'As the item requires.' }];
  return planted.has(m[1])
    ? {
      id: m[1], result: 'finding', title: `${m[2]} differs`, workstream: 'Legal', body: [`It differs in ${path}. [^1]`],
      sources: where,
    }
    : { id: m[1], result: 'ok', where };
}) });

const runsPerStage = 50;
// The 600 initial four-item batches and the follow-up searches advance through the same first pass.
const stages = 13;

function firstPassScale() {
  const checkpoints = Array.from({ length: stages - 1 }, () => deferred<void>());
  const s = setup(standard, { d1: room }, {
    shared: new Mem(), local: new Mem(), installId: 'pc', agent: agent(),
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  const answer = s.svc.script;
  let started = 0;
  s.svc.script = (input) => {
    // Observe the same batch boundaries without pausing the timed first pass.
    if (isAgentAsk(input) && /This is turn 1 of/.test(input.prompt)) {
      const position = started++;
      if (position > 0 && position % runsPerStage === 0) checkpoints[position / runsPerStage - 1]?.resolve();
    }
    return answer(input);
  };
  const result = (async () => {
    await deal(s.repo);
    const start = performance.now();
    val(await s.ai.firstPass('d1'));
    return { s, elapsed: performance.now() - start };
  })();
  // Report a failed or prematurely completed run at the checkpoint that was waiting for it.
  void result.catch((error) => noted(error, 'settling the first-pass checkpoint observer'));
  const reach = async (stage: number) => {
    const reached = await Promise.race([checkpoints[stage - 1].promise.then(() => true), result.then(() => false)]);
    expect(reached, `First pass ended before checkpoint ${stage}`).toBe(true);
  };
  return { result, reach };
}

describe('2,400 items, 1,000 documents: one outcome per item', { concurrent: false, shuffle: false }, () => {
  let run: ReturnType<typeof firstPassScale>;
  beforeAll(() => { run = firstPassScale(); });
  for (let stage = 1; stage <= stages; stage++) {
    it(`checks batch group ${stage} of ${stages} in the same first pass`, async () => {
      if (stage === stages) await run.result;
      else await run.reach(stage);
    });
  }

  it('finds calls for a checklist item inside a multi-item check batch', async () => {
    const { s } = await run.result;
    const { store } = make({ ai: s.ai });
    const item = items[1].id;
    const entries = await runCalls(store, ['--item', item]);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]).toMatchObject({
      step: 'firstPass', item: expect.arrayContaining([items[0].id, item]), agent: 'check',
    });
  });

  it('keeps all outcomes, conflicts, missing subjects and attachment sources in under 180 seconds', async () => {
    const { s, elapsed } = await run.result;
    await checkScaleOutcomes(s);
    expect(elapsed).toBeLessThan(180_000);
  });
});

async function checkScaleOutcomes(s: ReturnType<typeof setup>) {
  const rows = val(await s.ai.checklist('d1'));
  const prompts = s.agentCalls.map((call) => call.prompt).join('\n');
  const attachments = room.filter((r) => r.folder === ATTACHED);
  for (const rec of attachments) {
    expect(prompts.includes(`${rec.docId}: Attachments/${rec.name}`), rec.name).toBe(true);
  }
  const listing = fencedPattern('  Attachments/[^\\n]*(?:\\n  [^\\n]*)*');
  expect(prompts).toMatch(new RegExp(`Folder “Attachments”\\.\\nFiles:\\n${listing.source}`));
  expect(/@attachments|d1\/scale-install/.test(prompts)).toBe(false);
  expect(rows).toHaveLength(items.length);
  expect(new Set(rows.map((r) => r.id)).size).toBe(items.length);
  expect(new Map(rows.map(({ id, text }) => [id, text]))).toEqual(new Map(items.map(({ id, text }) => [id, text])));
  expect(planted.size).toBeGreaterThan(100);
  for (const r of rows) {
    if (!hasDoc(r.text)) {
      expect(r.result).toBe('gap');
      expect(r.searched?.length).toBeGreaterThan(0);
      continue;
    }
    expect(r.result).toBe(planted.has(r.id) ? 'finding' : 'satisfied');
    if (r.result === 'satisfied') expect(r.sources?.length).toBeGreaterThan(0);
  }
  expect(rows.filter((r) => r.result === 'finding')).toHaveLength(planted.size);
  await expectAttachmentFindings(s.repo, attachments);
}

async function expectAttachmentFindings(repo: ReturnType<typeof setup>['repo'], attachments: typeof room) {
  const findings = val(await repo.list('finding', 'd1')).map((row) => row.envelope.data as Finding);
  const byTitle = new Map(findings.map((finding) => [finding.title, finding]));
  const expected = items.filter((item) => planted.has(item.id)
    && attachments.some((rec) => rec.name === nameOf(subjectOf(item.text))));
  expect(expected.length).toBeGreaterThan(0);
  for (const item of expected) {
    const rec = attachments.find((doc) => doc.name === nameOf(subjectOf(item.text)))!;
    const finding = byTitle.get(`${item.text} differs`);
    expect(finding?.body).toEqual([[`It differs in Attachments/${rec.name}.`, { cite: 1, before: ' ' }]]);
    expect(finding?.sources.map((source) => source.docId)).toEqual([rec.docId]);
  }
}


it('drains issues-list workers and keeps the first failure by completion order', async () => {
  const file = doc(1, 'Issues.pdf');
  const points = auditScale((index) => ({ n: String(index + 1), text: texts[index] }));
  const workers = new Map<number, ReturnType<typeof deferred<string>>>();
  const started = deferred<void>();
  const notes: ErrorNote[] = [];
  const s = setup(() => ({ points }), { d1: [file] }, { retry: { retries: 0 } });
  const answer = s.svc.script;
  s.svc.script = (call) => {
    if (!call.prompt.startsWith('These are the findings already raised')) return answer(call);
    const first = /For each of points P(\d+)/.exec(call.prompt)?.[1] ?? '1';
    const worker = deferred<string>();
    workers.set(Number(first), worker);
    if (workers.size === 4) started.resolve();
    return worker.promise;
  };
  installErrorNotes((note) => notes.push(note));
  try {
    const run = s.ai.issuesList!({
      dealId: 'd1', doc: { doc: file.name, docId: file.docId }, findings: [], workstreams: [],
    });
    let ended = false;
    void run.then(() => { ended = true; });
    await started.promise;
    workers.get(1201)!.reject(new Error('first to fail'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const endedBeforeDrain = ended;
    workers.get(801)!.reject(new Error('later worker failed'));
    for (const first of [1, 401]) {
      const sorted = points.slice(first - 1, first + 399).map(({ n }) => ({ p: Number(n), title: `Covenant ${n}` }));
      workers.get(first)!.resolve(JSON.stringify({ points: sorted }));
    }
    const result = await run;
    expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining('first to fail') } });
    expect(endedBeforeDrain).toBe(false);
    expect(notes.map((note) => note.text)).toEqual([expect.stringMatching(/\(fast\): later worker failed$/)]);
    expect(workers.size).toBe(4);
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps the search summary and the refusal when an earlier response search fails', async () => {
  const s = setup(() => ({}), {}, {
    earlier: () => ({ text: 'None.' }),
    retry: { retries: 0 },
  });
  await deal(s.repo);
  await question(s.repo, qid(1), 1, 'Is the permit current?', 'Yes.', { status: 'answered' });
  const result = await s.ai.draft!({ dealId: 'd1', questionId: qid(2), questionText: 'Is the permit current?' });
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: 'failed',
      message: 'Earlier responses could not be searched',
      cause: expect.stringMatching(/No usable search reply .*It answered before searching the Q&A log\./),
    },
  });
});

it('reports a stop between issues-list parts at deal scale', async () => {
  const file = doc(1, 'Issues.pdf');
  const points = auditScale((index) => ({ n: String(index + 1), text: texts[index] }));
  const stop = new AbortController();
  const s = setup(() => ({ points }), { d1: [file] });
  const response = s.svc.script;
  s.svc.script = (call) => {
    if (!call.prompt.startsWith('These are the findings already raised')) return response(call);
    const first = Number(/For each of points P(\d+)/.exec(call.prompt)?.[1] ?? 1);
    stop.abort(new Error('Stopped between sort batches'));
    const sorted = points.slice(first - 1, first + 399).map(({ n }) => ({ p: Number(n), title: `Covenant ${n}` }));
    return JSON.stringify({ points: sorted });
  };
  const result = await withStopSignal(stop.signal, () => s.ai.issuesList!({
    dealId: 'd1', doc: { doc: file.name, docId: file.docId }, findings: [], workstreams: [],
  }));
  expect(endedByStop(result)).toBe(true);
});
