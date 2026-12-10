import { expect, it, vi } from 'vitest';
import { readOwnChain, type Seen } from '../../src/backend/ownReads';
import { doc } from './reviewKit';

const required = { id: 'required', text: 'Is the term recorded?' };
const candidate = { id: 'candidate', text: 'Is the permit recorded?' };
const rows = [required, candidate];
const source = doc(1, 'Terms.pdf');
const chosen = new Map(rows.map(({ id }) => [id, [source]]));
const ok: Seen = { kind: 'ok', where: [] };

async function readWithoutReceipt(requireComplete: boolean | ((id: string) => boolean)) {
  const read = vi.fn(async () => new Map(rows.map(({ id }) => [id, ok])));
  const replies = await readOwnChain(rows, chosen, 1, new Map(), new Map(), read, requireComplete);
  expect(read).toHaveBeenCalledExactlyOnceWith(rows, [source], expect.any(Map), expect.anything());
  return replies;
}

it('shares a chunk and downgrades only the required owner', async () => {
  const replies = await readWithoutReceipt((id) => id === required.id);
  expect(replies.get(required.id)).toMatchObject({
    kind: 'weak', reason: 'Terms.pdf: The documents could not be read.',
  });
  expect(replies.get(candidate.id)).toEqual(ok);
});

it.each([
  { completeness: true, kind: 'weak' },
  { completeness: false, kind: 'ok' },
])('keeps the legacy completeness setting $completeness', async ({ completeness, kind }) => {
  const replies = await readWithoutReceipt(completeness);
  expect([...replies.values()].map((reply) => reply.kind)).toEqual([kind, kind]);
});
