// @vitest-environment node
// With the shipped control file, a gap whose words an open question names only in part still goes to the model
// to judge (#1218): the keyword screen skips only a question that shares no word with the point.
import { expect, it } from 'vitest';
import { askedCandidates } from '../../src/app/unresolvedLinks';

const point = {
  key: 'i:top', kind: 'gap' as const, itemId: 'i_top', what: 'Top 20 customers with revenue and contract terms',
  need: '', workstream: '',
};
const related = {
  id: 'q2', n: 2, text: 'Who are the top 20 customers and what are their contract expiry dates?',
};
const unrelated = { id: 'q3', n: 3, text: 'Has any site been affected by avian influenza?' };

it('offers the model a question that names two thirds of the point', () => {
  const found = askedCandidates([point], [related] as never[]).candidates;
  expect(found.map((candidate) => candidate.q.id)).toEqual(['q2']);
});

it('offers the model nothing for a question that shares no word with the point', () => {
  expect(askedCandidates([point], [unrelated] as never[]).candidates).toEqual([]);
});
