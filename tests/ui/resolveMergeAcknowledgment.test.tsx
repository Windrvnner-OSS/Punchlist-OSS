import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import './keptTextSession';
import { windowCatalog } from '../../src/app/windowCatalog';
import { useResolveMerge } from '../../src/ui/resolveMerge';
import { fail, ok, rejected } from '../../src/domain/result';
import { make } from '../app/conversationsKit';
import { gate } from '../fixtures/gate';

test.each(['app', 'log', 'typing', 'new log', 'navigation', 'Escape'] as const)(
  'an older merge acknowledgment leaves %s in control',
  async (change) => {
    const { store } = make();
    const target = document.createElement('div');
    const reply = gate<Awaited<ReturnType<ReturnType<typeof windowCatalog>['dispatch']>>>();
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch').mockReturnValue(reply.promise);
    let seen = '2026-11-20';
    let questionId = 'question';
    let merge!: ReturnType<typeof useResolveMerge>;
    function Resolve() {
      merge = useResolveMerge(store, { dealId: 'deal', questionId, seen, rev: 1 });
      return <output>{merge.pick ?? 'none'}:{merge.merged.text}</output>;
    }
    try {
      await act(() => render(<Resolve />, target));
      let acknowledgment!: Promise<void>;
      await act(() => { acknowledgment = merge.mergeIt(); });
      await act(() => {
        if (change === 'app' || change === 'log') merge.setPick(change);
        if (change === 'Escape') merge.setPick(null);
        if (change === 'typing') merge.setMerged({ ...merge.merged, text: 'Newer text' });
        if (change === 'new log') seen = '2026-11-21';
        if (change === 'navigation') questionId = 'other';
        render(<Resolve />, target);
      });
      await act(async () => {
        reply.resolve(ok({ kind: 'responseMerge', outcome: 'reuse', text: 'Older draft', busy: false }));
        await acknowledgment;
      });
      expect(target.textContent).toBe(change === 'app' || change === 'log' ? `${change}:` :
        change === 'typing' ? 'none:Newer text' : 'none:');
    } finally {
      await act(() => render(null, target));
      dispatch.mockRestore();
      await store.quiesce();
    }
  },
);

test('a refused merge leaves the current selection in place', async () => {
  const { store } = make();
  const target = document.createElement('div');
  const dispatch = vi.spyOn(windowCatalog(store), 'dispatch').mockResolvedValue(fail(rejected('Merge unavailable')));
  let merge!: ReturnType<typeof useResolveMerge>;
  function Resolve() {
    merge = useResolveMerge(store, { dealId: 'deal', questionId: 'question', seen: null, rev: 1 });
    return <output>{merge.pick}</output>;
  }
  try {
    await act(() => render(<Resolve />, target));
    await act(() => merge.setPick('app'));
    await act(() => merge.mergeIt());
    expect(target.textContent).toBe('app');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      name: 'SelectResponseMerge', input: { dealId: 'deal', questionId: 'question', seen: null, rev: 1, again: false },
    });
  } finally {
    await act(() => render(null, target));
    dispatch.mockRestore();
    await store.quiesce();
  }
});
