import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import './keptTextSession';
import { CreateFinding } from '../../src/app/commands/findings';
import { convKey } from '../../src/app/conversationScope';
import type { Message } from '../../src/app/state';
import { resultValue } from '../../src/domain/result';
import { Chip } from '../../src/ui/composerParts';
import { Exchange } from '../../src/ui/conversationParts';
import { StoreContext } from '../../src/ui/hooks';
import { deal, make } from '../app/conversationsKit';

test.each(['composer', 'sent message'] as const)('adds the attachment from the %s and can undo it', async (control) => {
  const { store } = make();
  const host = document.createElement('div');
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    const scope = { kind: 'finding', dealId, findingId } as const;
    const file = { doc: 'Side letter.pdf', docId: 'side-letter' };
    const at = store.get().findings[findingId].updatedAt;
    const chip = { ...file, dealId, findingId, id: 'attachment', name: file.doc, conv: convKey(scope),
      state: 'done' as const };
    const mine: Message = { id: 'question', role: 'me', state: 'done', text: 'What changed?', at, attached: [file] };
    const controlView = control === 'composer' ? <Chip chip={chip} scope={scope} />
      : <Exchange scope={scope} mine={mine} reply={undefined} waiting={undefined}
        onOpen={() => undefined} suggest={undefined} />;
    await act(() => render(<StoreContext.Provider value={store}>{controlView}</StoreContext.Provider>, host));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-addsrc]')!.click();
      await vi.waitFor(() => expect(store.get().findings[findingId].sources).toEqual([{ ...file, loc: '' }]));
    });
    expect(host.querySelector('[data-addsrc]')).toBeNull();
    const operation = Object.values(store.get().ops).find(({ command }) => command === 'AttachDocumentToFinding');
    expect(operation).toMatchObject({ idempotencyKey: `src-${findingId}-${file.docId}`, state: 'succeeded' });
    await act(async () => {
      resultValue(await store.undo(operation!.id));
    });
    expect(store.get().findings[findingId].sources).toEqual([]);
    expect(host.querySelector('[data-addsrc]')).not.toBeNull();
  } finally {
    await act(() => render(null, host));
    await store.quiesce();
  }
});
