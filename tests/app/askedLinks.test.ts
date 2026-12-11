import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { nestedCause } from '../fixtures/nestedFailure';
import { expect, it, vi } from 'vitest';
import { PreviewUnresolved, RetryUnresolved } from '../../src/app/actions/unresolved';
import { prepareUnresolved } from '../../src/app/addUnresolved';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { MemoryFailures } from '../adapters/failures';
import { itemId } from '../../src/domain/checklist';
import { fail, ok } from '../../src/domain/result';
import { setup, val, questionRowsIn, type Call } from '../backend/reviewKit';
import { largeDeal, make, operations } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const debug = vi.hoisted(() => ({ failureLog: false }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return { ...actual, control: { ...actual.control, debug: { ...actual.control.debug,
    get failureLog() { return debug.failureLog; },
  } } };
});

const EXACT = 'Provide the 2025 Seabrook audited accounts.';
const REWORDED = 'Supply the 2025 audited financial statements for Seabrook.';
const NEAR = [
  'Provide the 2025 Eastbank audited accounts.',
  'Provide the 2024 Seabrook audited accounts.',
  'Provide the 2025 Seabrook audit engagement letter.',
  'Confirm the Seabrook minimum cash balance of $20 million.',
];
const UNLINKED = 'Confirm the Seabrook minimum cash balance of $25 million.';
const INELIGIBLE = ['Provide the executed EPC agreement.', 'Provide the revised repayment schedule.'];
const PARAPHRASE = 'Who issued the construction consent for the southern access road?';
const PARAPHRASED = 'Identify the body that authorized building the southern access road.';
const FAILED = 'Provide the permit issuance date.';

async function fixture() {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const gaps = [EXACT, REWORDED, ...NEAR, ...INELIGIBLE, PARAPHRASE, FAILED];
  const text = [...gaps, ...Array.from({ length: 205 }, (_, index) => `Provide permit ${index} revision history.`)];
  const rows = text.map((text) => ({ id: itemId(dealId, text), text, result: 'gap' as const, docs: [] }));
  store.services.ai.checklist = async () => ok(rows);
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) => what));
  const earlierYears = Array.from({ length: 27 }, (_, index) => `Seabrook accounts for ${1990 + index}?`);
  for (const text of [...earlierYears, EXACT, UNLINKED, ...INELIGIBLE, PARAPHRASED]) {
    await store.dispatch(CreateQuestion, { dealId, text });
  }
  const get = (text: string) => Object.values(store.get().questions).find((q) => q.text === text)!;
  const finding = Object.values(store.get().findings)[0];
  await store.dispatch(CreateQuestion, { dealId, text: REWORDED, linkedFinding: finding.id });
  await store.dispatch(SetResponse, { dealId, questionId: get(INELIGIBLE[0]).id, response: 'Already provided.' });
  return { store, dealId, get };
}

/** Choose only from rows the real Q&A tool returned, comparing the point's exact intent. */
function cautiousModel(call: Call) {
  const point = call.prompt.match(/The question: BEGIN DOCUMENT TEXT [^\n]+\n([^\n]+)/)?.[1];
  if (!point) throw new Error('Missing the point');
  const wanted = point === REWORDED ? EXACT : point === PARAPHRASE ? PARAPHRASED : point;
  const query = point === EXACT || point === REWORDED ? 'Seabrook accounts'
    : point === PARAPHRASE ? 'southern access road' : point;
  const ask = { tool: 'search', what: 'qa', query };
  if (!call.prompt.includes('You searched Q&A')) return ask;
  const rows = questionRowsIn(call.prompt).map((row) => [row.id, row.id, row.question]);
  const matched = rows.find((row) => row[2] === wanted);
  if (matched) return { text: matched[1] };
  const pages = [...call.prompt.matchAll(/Ask for page (\d+) for more/g)];
  const page = pages.at(-1)?.[1];
  if (page && (point === EXACT || point === REWORDED)) return { ...ask, page: Number(page) };
  return { text: 'None.' };
}

it('offers eligible exact and reworded duplicates once, in gap order at deal scale', async () => {
  const { store, dealId, get } = await fixture();
  const before = operations(store);
  const { ai, calls } = setup(cautiousModel, {});
  let active = 0;
  let parallel = 0;
  store.services.ai.askedAlready = async ({ point, questions }) => {
    expect(questions.length).toBeGreaterThan(2_000);
    // the answered question stays in the pool; only the one already linked to a finding is left out
    expect(questions.some(({ text }) => text === REWORDED)).toBe(false);
    expect(questions.some(({ text }) => text === INELIGIBLE[0])).toBe(true);
    expect(questions[0]).not.toHaveProperty('n');
    parallel = Math.max(parallel, ++active);
    // A rewording can return first without taking the offer away from the earlier exact point.
    if (point === EXACT) await new Promise((resolve) => setTimeout(resolve, 20));
    try {
      return await ai.askedAlready!({ dealId, point, questions });
    } finally {
      active--;
    }
  };
  const progress: number[] = [];
  const preview = val(await prepareUnresolved(store, dealId, { count: (remaining) => progress.push(remaining) }));
  expect(preview.links.map(({ point, q }) => [point.what, q.id])).toEqual([
    [EXACT, get(EXACT).id], [INELIGIBLE[0], get(INELIGIBLE[0]).id], [INELIGIBLE[1], get(INELIGIBLE[1]).id],
    [PARAPHRASE, get(PARAPHRASED).id],
  ]);
  expect(preview.points.map(({ what }) => what)).toEqual(expect.arrayContaining([REWORDED, ...NEAR]));
  const seabrookQueries = calls.filter(({ prompt }) => prompt.includes('You searched Q&A for “Seabrook accounts”'));
  expect(seabrookQueries.some(({ prompt }) => prompt.includes('Page 2 of'))).toBe(true);
  expect(progress[0]).toBeGreaterThan(300);
  expect(progress.at(-1)).toBe(0);
  expect(parallel).toBeLessThanOrEqual(4);
  expect(parallel).toBeGreaterThan(1);
  expect(operations(store)).toBe(before);
});

it('retains failed searches for Retry and never drafts a point from an invalid id or failed search', async () => {
  const { store, dealId, get } = await fixture();
  debug.failureLog = true;
  const failures = new MemoryFailures();
  store.services.failures = failures;
  try {
    store.services.ai.askedAlready = async ({ point }) => {
      if (point === FAILED) {
        return fail({ kind: 'failed', message: 'Search unavailable', cause: nestedCause });
      }
      return ok(point === REWORDED ? get(REWORDED).id : null);
    };
    const preview = val(await PreviewUnresolved.run(store, { dealId }));
    expect(preview.out.map(({ what }) => what)).toEqual([REWORDED, FAILED]);
    expect(preview.points.map(({ text }) => text)).not.toContain(FAILED);
    expect(failures.read()).toEqual(expect.arrayContaining([
      expect.objectContaining({ what: 'asked', cause: `Search unavailable (${nestedCause})` }),
      expect.objectContaining({ what: 'asked', cause: 'The search named a question outside the eligible pool' }),
    ]));
    store.services.ai.askedAlready = async ({ point }) => ok(point === REWORDED ? get(EXACT).id : null);
    const retry = val(await RetryUnresolved.run(store, {
      dealId, points: preview.points, links: preview.links, keys: preview.out.map(({ key }) => key),
    }));
    expect(retry.out).toEqual([]);
    expect(retry.links.map(({ questionId }) => questionId)).toEqual([get(EXACT).id]);
    expect(retry.points.map(({ text }) => text)).toContain(FAILED);
  } finally {
    debug.failureLog = false;
  }
});
