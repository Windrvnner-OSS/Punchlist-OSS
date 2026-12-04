import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import './keptTextSession';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { windowCatalog } from '../../src/app/windowCatalog';
import { useResolveMerge } from '../../src/ui/resolveMerge';
import { fail, ok, rejected, resultValue } from '../../src/domain/result';
import { deal, make } from '../app/conversationsKit';
import { keepResponseLog } from '../app/windowMergeFixture';
import { gate } from '../fixtures/gate';
import { watchResponseMerges } from '../../src/app/drafting';

test.each(['success', 'failure'] as const)('a terminal merge %s survives a late acknowledgment', async (outcome) => {
  const model = vi.fn(async () => outcome === 'success' ? ok({ text: 'Draft from both versions' })
    : fail(rejected('No usable reply')));
  const { store } = make({ ai: { merge: model } });
  const target = document.createElement('div');
  const ack = gate<void>();
  const terminal = gate<void>();
  const errors: string[] = [];
  const stop = watchResponseMerges((_id, error) => {
    if (error !== undefined) errors.push(error);
    terminal.resolve();
  });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'App text' }));
    const shown = await keepResponseLog(store, dealId, questionId);
    const catalog = windowCatalog(store);
    const dispatch = catalog.dispatch.bind(catalog);
    vi.spyOn(catalog, 'dispatch').mockImplementation(async (request) => {
      const result = await dispatch(request);
      await ack.promise;
      return result;
    });
    let merge!: ReturnType<typeof useResolveMerge>;
    function Resolve() {
      merge = useResolveMerge(store, shown);
      return <output>{merge.pick}:{merge.merged.error || merge.merged.text}</output>;
    }
    await act(() => render(<Resolve />, target));
    let pending!: Promise<void>;
    await act(async () => {
      pending = merge.mergeIt();
      await terminal.promise;
    });
    const expected = outcome === 'success' ? 'Draft from both versions' : 'No merged draft: No usable reply';
    expect(target.textContent).toBe(':' + expected);
    expect(merge.merged.busy).toBe(false);
    await act(async () => {
      ack.resolve();
      await pending;
    });
    expect(target.textContent).toBe('merged:' + expected);
    expect(errors).toEqual(outcome === 'failure' ? ['No usable reply'] : []);
    if (outcome === 'success') {
      await act(() => merge.setPick('app'));
      await act(() => merge.mergeIt());
      expect(target.textContent).toBe('merged:' + expected);
    }
    expect(catalog.dispatch).toHaveBeenCalledTimes(outcome === 'success' ? 2 : 1);
    expect(model).toHaveBeenCalledTimes(1);
    expect(store.get().questions[questionId].response).toBe('App text');
  } finally {
    ack.resolve();
    stop();
    await act(() => render(null, target));
    await store.quiesce();
  }
});
