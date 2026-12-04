// @vitest-environment jsdom
// A checklist that could not be read shows the failed read's own text with Retry, on the Checklist page, in Close
// settled and in Add all unresolved (#1645).
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { StoreContext } from '../../src/ui/hooks';
import { AddUnresolvedDialog } from '../../src/ui/addUnresolved';
import { ChecklistPage } from '../../src/ui/checklist';
import { CloseSettledDialog } from '../../src/ui/closeSettled';
import { fail } from '../../src/domain/result';

const swapped = vi.hoisted(() => ({ prepare: undefined as undefined | (() => Promise<unknown>) }));
vi.mock('../../src/app/addUnresolved', async (original) => {
  const actual = await original<Record<string, unknown>>();
  const real = actual.prepareUnresolved as (...args: unknown[]) => Promise<unknown>;
  return { ...actual, prepareUnresolved: (...args: unknown[]) => (swapped.prepare ?? real)(...args) };
});
import { largeDeal, make } from '../app/dealKit';

const GONE = 'The checklist could not be read: sheet gone';
const screens: HTMLDivElement[] = [];

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  swapped.prepare = undefined;
  for (const screen of screens.splice(0)) {
    render(null, screen);
    screen.remove();
  }
});

/** A deal with 2,000 questions whose checklist cannot be read, and the screen mounted over it. */
async function unreadableDeal(
  screen: (dealId: string, store: ReturnType<typeof make>['store']) => preact.ComponentChild,
  read?: { checklist: 'works' },
) {
  const checklist = async () => fail({ kind: 'failed', message: GONE });
  const made = make(read ? {} : { ai: { checklist } });
  const dealId = await largeDeal(made);
  if (read) await made.store.refreshChecklist(dealId);
  const host = document.createElement('div');
  document.body.append(host);
  screens.push(host);
  const shown = <StoreContext.Provider value={made.store as never}>{screen(dealId, made.store)}</StoreContext.Provider>;
  await act(() => render(shown, host));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  return host;
}

describe('a checklist that could not be read', () => {
  it('is shown on the Checklist page with its text and Retry', async () => {
    const host = await unreadableDeal((dealId) => <ChecklistPage dealId={dealId} />);
    expect(host.querySelector('.loadfail')?.textContent).toBe(`${GONE} Retry`);
    expect(host.querySelector('#ck-retry')).not.toBeNull();
  });

  it('is shown in Close settled with its text and Retry', async () => {
    // #1739: The review belongs to the open Close Settled dialog.
    const host = await unreadableDeal((dealId, store) => {
      store.ui({ dialog: { kind: 'closeSettled', dealId } });
      return <CloseSettledDialog dealId={dealId} />;
    });
    expect(host.querySelector('#cs-failed')?.textContent).toBe(`${GONE} Retry`);
    expect(host.querySelector('#cs-retry')).not.toBeNull();
  });

  it('is shown in Add all unresolved with its text and Retry', async () => {
    const host = await unreadableDeal((dealId) => <AddUnresolvedDialog dealId={dealId} />);
    expect(host.querySelector('#au-failed')?.textContent).toBe(`${GONE} Retry`);
    expect(host.querySelector('#au-retry')).not.toBeNull();
    expect(host.querySelector('#au-go')).toBeNull();
  });

  it('is told to Add all unresolved by the failure’s reason, not by its words or the checklist alone', async () => {
    swapped.prepare = async () => fail({ kind: 'failed', message: 'It stopped', reason: 'checklistUnread' });
    const host = await unreadableDeal((dealId) => <AddUnresolvedDialog dealId={dealId} />, { checklist: 'works' });
    expect(host.querySelector('#au-failed')?.textContent).toBe('It stopped Retry');
  });
});
