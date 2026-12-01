// @vitest-environment node
// A thrown or rejected error shows one fixed sentence, never its own text, which can name a model provider (#1637).
import { describe, expect, it, vi } from 'vitest';
import { settled } from '../../src/app/settled';
import { UNEXPECTED, thrown } from '../../src/domain/result';
import { make } from './dealKit';
import { pc } from './pcs';

const PROVIDER = 'The Anthropic API said 529: overloaded';
const named = /anthropic/i;

describe('thrown', () => {
  it('is a failed result with the fixed sentence, and logs what was thrown', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(thrown(new Error(PROVIDER))).toEqual({ ok: false, error: { kind: 'failed', message: UNEXPECTED } });
    expect(thrown(PROVIDER, 'Couldn’t import').error).toEqual({ kind: 'failed', message: 'Couldn’t import' });
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('keeps the words of a failure of ours that was thrown on', () => {
    const ours = Object.assign(new Error('The finding could not be marked: nothing was saved'), { kind: 'failed' });
    expect(thrown(ours).error.message).toBe('The finding could not be marked: nothing was saved');
  });
});

describe('a rejection that names a provider', () => {
  it('settled gives the fixed sentence', async () => {
    const result = await settled(async () => { throw new Error(PROVIDER); });
    expect(result).toEqual({ ok: false, error: { kind: 'failed', message: UNEXPECTED } });
  });

  it('is not written to a stored operation, and the screen shows a fixed sentence', async () => {
    const { store, repo } = pc('Thrown text', 'reviewer');
    await store.boot();
    const original = repo.transaction.bind(repo);
    repo.transaction = async () => { throw new Error(PROVIDER); };
    const { CreateDeal } = await import('../../src/app/commands/deals');
    const input = { name: 'Fabrikam', counterparty: 'Northwind', kinds: {} };
    const result = await store.dispatch(CreateDeal, input as never);
    repo.transaction = original;
    expect(result.ok).toBe(false);
    const texts = [
      ...Object.values(store.get().ops).map((operation) => operation.error ?? ''),
      ...store.get().ui.toasts.map((toast: { text: string }) => toast.text),
    ];
    expect(texts.join('\n')).not.toMatch(named);
  });

  it('boot shows a fixed sentence', async () => {
    const made = make();
    made.store.services.session.load = async () => { throw new Error(PROVIDER); };
    await made.store.boot();
    expect(made.store.get().boot.error).toBeTruthy();
    expect(made.store.get().boot.error).not.toMatch(named);
  });

  it('discarding an operation shows a fixed sentence', async () => {
    const made = make();
    await made.store.boot();
    (made.store as any).discardRetained = async () => { throw new Error(PROVIDER); };
    await made.store.discardOp('op_1');
    const texts = made.store.get().ui.toasts.map((toast: { text: string }) => toast.text).join('\n');
    expect(texts).toContain('Couldn’t discard');
    expect(texts).not.toMatch(named);
  });
});

