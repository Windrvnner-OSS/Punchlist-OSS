// The proof's paged reads (#1739): every page of a long list is read, in order, and several pages are in flight
// together, because each page is a separate process of the built program and a 2,376-row list is 96 of them.
import { expect, test } from 'vitest';
import { allPages } from './proof/team';

const pagesInAll = 40;

function fakePc() {
  const state = { inFlight: 0, mostInFlight: 0 };
  const json = async (...argv: string[]) => {
    state.inFlight += 1;
    state.mostInFlight = Math.max(state.mostInFlight, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    state.inFlight -= 1;
    const page = Number(argv[argv.indexOf('--page') + 1]);
    const data = { pages: pagesInAll, items: [`row ${page}`] };
    return { code: 0, stdout: '', stderr: '', body: { ok: true, data } };
  };
  return { state, pc: { json } as never };
}

test('every page is read in order, with several pages in flight at once and never more than the cap', async () => {
  const { state, pc } = fakePc();
  const read = await allPages(pc, (data) => data.items, 'questions');
  expect(read.pages).toBe(pagesInAll);
  expect(read.rows).toEqual(Array.from({ length: pagesInAll }, (_, at) => `row ${at + 1}`));
  expect(state.mostInFlight).toBeGreaterThan(1);
  expect(state.mostInFlight).toBeLessThanOrEqual(8);
});
