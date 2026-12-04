// @vitest-environment node
import { expect, it } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import { ask, doc, searching, setup, val } from './aiKit';

const comment = 'Verify the covenant';
const note = 'Discuss the covenant';
const word = doc(51, 'Draft.docx', { comments: 2, tracked: 1 });
const deck = doc(52, 'Presentation.pptx', { notes: 2 });
const changes: AiDocs['changes'] = async () => ({
  ok: true, value: {
    tracked: 1, complete: false, passages: [{
      before: '', after: 'New clause', changes: [
        { kind: 'comment', text: comment, by: '', at: '' },
        { kind: 'insert', text: 'New clause', by: '', at: '' },
      ],
    }],
  },
});
const notes: AiDocs['notes'] = async () => ({ ok: true, value: [{ slide: 2, text: note }] });
const failed = { ok: false, error: { kind: 'failed', message: 'Annotations unavailable' } } as const;

it('retries a failed Word listing and sends the recovered comments and tracked changes', async () => {
  let reads = 0;
  const test = searching(() => ({ text: 'ok', sources: [] }), 'Draft', { d1: [word] }, {
    changes: async () => ++reads === 1 ? failed : changes('d1', word.docId),
  });
  val(await test.ai.answer(ask('Read the Draft')));
  expect(reads).toBe(2);
  expect(test.calls[0].prompt).toContain(comment);
  expect(test.calls[0].prompt).toContain('insert "New clause"');
  expect(test.calls[0].prompt).toContain('Some comments are in parts of the file this list does not reach.');
  expect(test.calls[0].prompt).toContain('Some changes are in parts of the file this list does not reach.');
});

it('retries a rejected notes read and sends the recovered speaker notes', async () => {
  let reads = 0;
  const test = searching(() => ({ text: 'ok', sources: [] }), 'Presentation', { d1: [deck] }, {
    notes: async () => {
      if (++reads === 1) throw Object.assign(new Error('Annotations unavailable'), { code: 'EIO' });
      return notes('d1', deck.docId);
    },
  });
  val(await test.ai.answer(ask('Read the Presentation')));
  expect(reads).toBe(2);
  expect(test.calls[0].prompt).toContain('slide 2: Discuss the covenant');
  expect(test.calls[0].prompt).toContain('Some speaker notes could not be read.');
});

it.each([
  { reader: 'changes', record: word },
  { reader: 'notes', record: deck },
] as const)('fails the draft after exhausting $reader reads', async ({ reader, record }) => {
  let reads = 0;
  const test = setup(() => ({ text: 'ok', sources: [] }), { d1: [record] }, {
    retry: { retries: 2, sleep: async () => {} },
    [reader]: async () => {
      reads++;
      return failed;
    },
  });
  const draft = await test.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: `Read ${record.name}` });
  expect(draft).toMatchObject({
    ok: false, error: { message: 'The documents could not be read' },
  });
  expect(reads).toBe(3);
  expect(test.calls).toHaveLength(0);
});
