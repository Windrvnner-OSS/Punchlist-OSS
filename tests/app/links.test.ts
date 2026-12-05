// @vitest-environment node
import { expect, it } from 'vitest';
import { briefParts, withoutFindingLinks } from '../../src/app/conversations';
import { allHits } from '../../src/app/search';
import { initialState } from '../../src/app/state';
import { Finding, Question, firstMember } from '../../src/domain/model';
import { derivedId } from '../../src/domain/derivedId';
import { scaleMemoInput } from '../fixtures/memoScale';

const deal = scaleMemoInput.deal;
const dealId = deal.id;
const findingId = derivedId('f', ['permits']);
const questionId = derivedId('q', ['permits']);

it('retains loose text and complete literal braces around several finding links', () => {
  const paragraph = ` Keep {literal} {Permit A|${findingId}} and {cl. 4|other} {B|${findingId}}.  `;
  const parts = briefParts(paragraph).map((part) => typeof part === 'string' ? part : [part[1], part[2]]);
  expect(parts).toEqual([' Keep {literal} ', ['Permit A', findingId], ' and {cl. 4|other} ', ['B', findingId], '.  ']);
  expect(withoutFindingLinks(paragraph)).toBe(' Keep {literal} Permit A and {cl. 4|other} B.  ');
});

it('finds a deal, finding, cited document, checklist item and question by a word they share', () => {
  const state = initialState();
  state.user = { name: 'Morgan', initials: 'M' };
  state.deals[dealId] = { ...deal, name: 'Permit review' };
  const member = firstMember(dealId, 'Morgan', deal.createdAt);
  state.members[member.id] = member;
  const record = { dealId, createdAt: deal.createdAt, updatedAt: deal.updatedAt, rev: 1 };
  const source = { doc: 'Permit.pdf', docId: 'permit', loc: 'p. 0012' };
  state.questions[questionId] = Question.parse({ ...record, id: questionId, text: 'Permit granted?', n: 3 });
  state.findings[findingId] = Finding.parse({ ...record, id: findingId, title: 'Permit renewal',
    workstream: 'Legal', raisedAt: deal.createdAt, origin: 'human', sources: [source] });
  state.checklists[dealId] = [{ id: 'permit-item', text: 'Permit in force', result: 'gap', docs: [] }];
  // best first within the other types, checklist items last
  const kinds = allHits(state, 'permit').map((entry) => entry.kind);
  expect(kinds).toEqual(['deal', 'finding', 'document', 'question', 'item']);
  expect(allHits(state, 'permit').find((entry) => entry.kind === 'document')?.doc).toEqual({
    doc: 'Permit.pdf', docId: 'permit',
  });
});
