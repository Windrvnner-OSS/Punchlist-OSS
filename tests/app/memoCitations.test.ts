import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { CreateFinding } from '../../src/app/commands/findings';
import { ok } from '../../src/domain/result';
import { setupMemo } from './memoFixture';

it.each(['High', 'Low'] as const)('does not export departed finding sources for a %s risk', async (rating) => {
  const { store, dealId, document, summary } = await setupMemo();
  const created = await store.dispatch(CreateFinding, {
    dealId, title: 'Risk title', workstream: 'Legal', origin: 'chat', body: ['Finding evidence. [^1]'],
    sources: [{ docId: 'missing', doc: 'Missing', loc: 'p. 1' }],
  });
  expectOk(created);
  const id = Object.keys(store.get().findings)[0];
  const { sources } = store.get().findings[id];
  let present = true;
  store.services.docs.confirmPresent = async (_, ids) => present
    ? { present: [...ids], missing: [] }
    : { present: [], missing: [{ docId: 'missing', reason: 'Missing left this PC’s copy.' }] };
  store.services.ai.memo = async () => {
    present = false;
    return ok({
      ...summary,
      ratings: { [id]: rating },
      risks: [{ title: 'Risk title', findings: [id], body: ['Departed evidence. [^1]'], sources: sources }],
    });
  };
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.docx' })).toMatchObject({ ok: true });
  const output = JSON.stringify(document.mock.calls[0][0]);
  expect(output).toContain('Risk title');
  expect(output).not.toContain('Missing');
  expect(output).toContain('Finding evidence.');
  expect(output).not.toContain('Departed evidence');
  expect(output).not.toContain('[^1]');
});

it('risk write-up renumbers after losing the first source at the app memo boundary', async () => {
  const { store, dealId, document, summary } = await setupMemo();
  const sources = [
    { doc: 'Departed.pdf', docId: 'a', loc: 'p. 1' },
    { doc: 'Retained.pdf', docId: 'b', loc: 'p. 2' },
  ];
  expect(await store.dispatch(CreateFinding, {
    dealId, title: 'Risk title', workstream: 'Legal', body: ['Original prose.'], sources,
  })).toMatchObject({ ok: true });
  const id = Object.keys(store.get().findings)[0];
  const risk = { title: 'Risk title', findings: [id], body: ['Fitted risk prose. [^2]'], sources };
  store.services.ai.memo = async () => ok({ ...summary, ratings: { [id]: 'High' }, risks: [risk] });
  store.services.docs.confirmPresent = async () => ({
    present: ['b'], missing: [{ docId: 'a', reason: 'Departed' }],
  });
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.docx' })).toMatchObject({ ok: true });
  const output = JSON.stringify(document.mock.calls[0][0]);
  expect(output).toContain('Fitted risk prose.');
  expect(output).toContain('Retained, p. 2');
  expect(output).not.toContain('Departed');
  expect(output).not.toContain('[^');
  expect(risk.body).toEqual(['Fitted risk prose. [^2]']);
  expect(store.get().findings[id].sources).toEqual(sources);
});
