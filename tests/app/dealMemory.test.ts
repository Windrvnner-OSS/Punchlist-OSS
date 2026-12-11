// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { expect, it, onTestFinished } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { emptyDeal, make } from './dealKit';
import { AddParties, RemoveParties } from '../../src/app/commands/dealMemory';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { memoryLines } from '../../src/domain/dealMemory';
import { Deal } from '../../src/domain/model';
import { syncAll, twoPcs } from './pcs';

it('round-trips deal memory and target and restores both in one Undo', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const memory = [{ topic: 'parties', text: '- Target: North-West: Holdings — LLC\n' }];
  const edited = await made.store.dispatch(EditDeal, { dealId, memory, target: 'North-West: Holdings — LLC' });
  if (!edited.ok) throw chained(edited.error.message, edited.error);
  expect(await made.repo.get('deal', dealId)).toMatchObject({
    ok: true, value: { envelope: { data: { memory, target: 'North-West: Holdings — LLC' } } },
  });
  expect(await made.store.undo(edited.value.opId)).toMatchObject({ ok: true });
  expect(await made.repo.get('deal', dealId)).toMatchObject({
    ok: true, value: { envelope: { data: { memory: [], target: '' } } },
  });
});

it('edits and removes only the numbered party line and keeps all other text', async ({ onTestFinished }) => {
  const made = make();
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  onTestFinished(() => session.dispose());
  const write = (name: string, input: Record<string, unknown>) =>
    session.dispatch({ name, input: { dealId, ...input } });
  const text = '# Parties\r\n\r\n- Adviser: A-B: C — D\r\nUnstructured  ';
  const held = () => made.store.get().deals[dealId];
  expect(await write('EditMemory', { topic: 'parties', text })).toMatchObject({ ok: true });
  expect(await write('EditParties', { line: 2, role: 'Target', name: 'X' })).toMatchObject({ ok: false });
  expect(await write('EditParties', { line: 3, role: 'Target', name: 'A-B: C—D', note: 'note' }))
    .toMatchObject({ ok: true });
  expect(held()).toMatchObject({
    target: 'A-B: C—D',
    memory: [{ topic: 'parties', text: '# Parties\r\n\r\n- Target: A-B: C—D — note\r\nUnstructured  ' }],
  });
  expect(await write('RemoveParties', { line: 2 })).toMatchObject({
    ok: false, error: { recordId: dealId, message: 'Line 2 is not a party; read memory parties for the line numbers' },
  });
  const preview = await write('RemoveParties', { line: 3 });
  expect(preview).toMatchObject({ ok: true, value: { kind: 'confirmation', impact: { line: 3 } } });
  expect(held().memory[0].text).toContain('- Target: A-B: C—D — note');
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(preview.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  expect(held().memory).toEqual([{ topic: 'parties', text: '# Parties\r\n\r\nUnstructured  ' }]);
});

it('fills blank party fields using the app name rule and takes the fill back with the party', async (test) => {
  const made = make();
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  test.onTestFinished(() => session.dispose());
  const add = (role: string, name: string) => session.dispatch({ name: 'AddParties', input: { dealId, role, name } });
  const held = () => made.store.get().deals[dealId];
  expect(await add('Counter party', 'Not a match')).toMatchObject({ ok: true });
  expect(held().counterparty).toBe('');
  const added = await add(' COUNTÉRPARTY ', 'North-West: Holdings—LLC');
  if (!added.ok || added.value.kind !== 'command') throw new Error('Party was not added');
  expect(held()).toMatchObject({
    counterparty: 'North-West: Holdings—LLC',
    memory: [{
      topic: 'parties', text: '- Counter party: Not a match\n-  COUNTÉRPARTY : North-West: Holdings—LLC',
    }],
  });
  expect(await made.store.undo(added.value.opId)).toMatchObject({ ok: true });
  expect(held()).toMatchObject({
    counterparty: '', memory: [{ topic: 'parties', text: '- Counter party: Not a match' }],
  });
  expect(await add('Counterparty', '  First  ')).toMatchObject({ ok: true });
  expect(await add('Counterparty', 'Second')).toMatchObject({ ok: true });
  expect(held().counterparty).toBe('  First  ');
  const edited = await made.store.dispatch(EditDeal, { dealId, counterparty: 'Third' });
  if (!edited.ok) throw chained(edited.error.message, edited.error);
  expect(await made.store.undo(edited.value.opId)).toMatchObject({ ok: true });
  expect(held().counterparty).toBe('  First  ');
});

it('keeps both PCs’ parties edits in the deal conflict and the unchosen edit in history', async () => {
  const { A, B, dealId } = await twoPcs();
  const add = async (pc: typeof A, name: string) => {
    const result = await pc.store.dispatch(AddParties, { dealId, role: 'Adviser', name });
    if (!result.ok) throw chained(result.error.message, result.error);
    await pc.store.settled(result.value.opId);
  };
  await add(A, 'First');
  await add(B, 'Second');
  await syncAll(A, B);
  const first = [{ topic: 'parties', text: '- Adviser: First' }];
  const second = [{ topic: 'parties', text: '- Adviser: Second' }];
  const expected = [{ data: { memory: first } }, { data: { memory: second } }];
  for (const pc of [A, B]) {
    expect(pc.store.get().conflicts[dealId]).toMatchObject({ kind: 'deal' });
    expect(pc.store.get().conflicts[dealId].versions).toEqual(expect.arrayContaining(
      expected.map((version) => expect.objectContaining({ data: expect.objectContaining(version.data) })),
    ));
  }
  const choices = A.store.get().conflicts[dealId].versions;
  const kept = choices.find(({ data }) => Deal.parse(data).memory[0]?.text === '- Adviser: First');
  expect(await A.store.dispatch(ResolveConflict, { dealId, recordId: dealId, keep: kept!.id }))
    .toMatchObject({ ok: true });
  expect(A.store.get().deals[dealId].memory).toEqual(first);
  expect(await A.repo.audit(dealId)).toMatchObject({
    ok: true,
    value: expect.arrayContaining([expect.objectContaining({
      kind: 'resolved', from: [expect.objectContaining({ data: expect.objectContaining({ memory: second }) })],
    })]),
  });
});

it('defaults a stored deal without memory to no topics', () => {
  const stored = {
    id: 'd_01HXXXXXXXXXXXXXXXXV000001', name: 'Project Proseware', rev: 1,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
  };
  expect(Deal.parse(stored).memory).toEqual([]);
});

it('keeps the preceding non-bullet line ending when removing the final bullet', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  expect(await made.store.dispatch(EditDeal, {
    dealId, memory: [{ topic: 'parties', text: 'Notes  \r\n- Adviser: East' }],
  })).toMatchObject({ ok: true });
  expect(await made.store.dispatch(RemoveParties, { dealId, line: 2 })).toMatchObject({ ok: true });
  expect(made.store.get().deals[dealId].memory).toEqual([{ topic: 'parties', text: 'Notes  \r\n' }]);
});

it.each([
  ['EditMemory', { topic: 'parties', text: 'New text' }],
  ['EditParties', { line: 1, role: 'Adviser', name: 'New name' }],
  ['RemoveParties', { line: 1 }],
  ['AddParties', { role: 'Adviser', name: 'New name' }],
] as const)('%s refuses an old memory revision and accepts the current one', async (name, input) => {
  const made = make();
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  onTestFinished(() => session.dispose());
  const read = () => session.dispatch({ name: 'ReadMemory', input: { deal: dealId } });
  const before = made.store.get().deals[dealId].rev;
  const text = '- Adviser: Original';
  expect(await session.dispatch({ name: 'EditMemory', input: { dealId, topic: 'parties', text } }))
    .toMatchObject({ ok: true });
  const after = made.store.get().deals[dealId].rev;
  const request = { name, input: { dealId, ...input } };
  expect(await session.dispatch({ ...request, base: before })).toMatchObject({
    ok: false, error: { kind: 'conflict' },
  });
  expect(await read()).toMatchObject({
    ok: true, value: { kind: 'action', data: { rev: after, memory: [{ topic: 'parties', text }] } },
  });
  expect(await session.dispatch({ ...request, base: after })).toMatchObject({ ok: true });
});

it('refuses whitespace-only party names without filling the target', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  expect(await made.store.dispatch(AddParties, { dealId, role: 'Target', name: '   ' }))
    .toMatchObject({ ok: false, error: { kind: 'invalid' } });
  expect(made.store.get().deals[dealId]).toMatchObject({ target: '', memory: [] });
});

it('adds parties without overwriting whitespace already stored in header fields', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  expect(await made.store.dispatch(EditDeal, { dealId, target: '  ', counterparty: '   ' }))
    .toMatchObject({ ok: true });
  expect(await made.store.get().deals[dealId]).toMatchObject({ target: '  ', counterparty: '   ' });
  expect(await made.store.dispatch(AddParties, { dealId, role: 'Target', name: 'New target' }))
    .toMatchObject({ ok: true });
  expect(await made.store.dispatch(AddParties, { dealId, role: 'Counterparty', name: 'New counterparty' }))
    .toMatchObject({ ok: true });
  expect(made.store.get().deals[dealId]).toMatchObject({ target: '  ', counterparty: '   ' });
});

it('appends using the existing CRLF separators without adding a trailing newline', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const text = '# Parties\r\n- Target: East';
  expect(await made.store.dispatch(EditDeal, { dealId, memory: [{ topic: 'parties', text }] }))
    .toMatchObject({ ok: true });
  expect(await made.store.dispatch(AddParties, { dealId, role: 'Adviser', name: 'West' }))
    .toMatchObject({ ok: true });
  expect(made.store.get().deals[dealId].memory).toEqual([{ topic: 'parties', text: `${text}\r\n- Adviser: West` }]);
});

it('counts an intentional blank line without counting the end after the trailing separator', () => {
  expect(memoryLines('Heading\r\n\r\n- Adviser: East\r\n')).toEqual([
    'Heading', '\r\n', '', '\r\n', '- Adviser: East', '\r\n',
  ]);
});
