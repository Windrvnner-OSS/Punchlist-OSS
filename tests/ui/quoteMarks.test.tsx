// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render } from 'preact';
import './keptTextSession';
import type { Store } from '../../src/app/store';
import { realTime } from '../../src/app/storeTime';
import { StoreContext } from '../../src/ui/hooks';
import { Cited } from '../../src/ui/findings';
import { hideTip } from '../../src/ui/tip';
import { Answer } from '../../src/ui/answer';
import { DeletedDialog } from '../../src/ui/deleted';
import type { Scope } from '../../src/app/conversations';

const store = { ...realTime, get: () => ({ cached: {} }), subscribe: () => () => {} } as unknown as Store;
const source = (quoteUnconfirmed?: true) => ({
  doc: 'Facility.docx',
  loc: 'p. 3',
  docId: 'doc_facility',
  quote: 'The margin is 3.5%.',
  ...(quoteUnconfirmed ? { quoteUnconfirmed } : {}),
});
const shownHosts: HTMLElement[] = [];
afterEach(() => {
  for (const host of shownHosts.splice(0)) render(null, host);
});
const shown = (text: string, sources: ReturnType<typeof source>[]) => {
  const host = document.createElement('div');
  shownHosts.push(host);
  render(<StoreContext.Provider value={store}><Cited text={text} sources={sources} /></StoreContext.Provider>, host);
  return host;
};

describe('the quote marks', () => {
  it('marks a source whose quote is unconfirmed in the popover', () => {
    expect(shown('The margin is 3.5%. [1]', [source(true)]).querySelectorAll('.pop .qmark')).toHaveLength(1);
  });
  it('shows no mark on a source whose quote is confirmed or not checked', () => {
    expect(shown('The margin is 3.5%. [1]', [source()]).querySelector('.qmark')).toBeNull();
  });
  it('shows an absent sentence as plain words, without the label, in the absent style', () => {
    const host = shown('The reset date is unknown. [absent]', [source()]);
    const words = host.querySelector('.absent');
    expect(words?.textContent).toBe('The reset date is unknown.');
    expect(host.textContent).not.toContain('[absent]');
    expect(host.querySelector('.ref')).toBeNull();
    expect(words?.getAttribute('tabindex')).toBe('0');
    expect(words?.getAttribute('aria-label')).toBe('The reset date is unknown. Not found in the documents read');
  });
});

it('marks the document when its second citation has an unconfirmed quote', () => {
  const host = shown('The margin changed. [1] [2]', [source(), { ...source(true), loc: 'p. 4' }]);
  expect(host.querySelectorAll('.pop .qmark')).toHaveLength(1);
});

const findingId = 'f_00000000000000000000000000';
const dealId = 'd1';
const at = '2026-01-01T00:00:00.000Z';
const finding = { id: findingId, title: 'The margin', sources: [] };

function shownAnswer(text: string, scope: Scope, findingSources: ReturnType<typeof source>[] = []) {
  const host = document.createElement('div');
  shownHosts.push(host);
  const answerStore = {
    ...store,
    get: () => ({
      cached: {},
      deals: { [dealId]: { id: dealId } },
      ui: {},
      findings: { [findingId]: { ...finding, sources: findingSources } },
    }),
  } as unknown as Store;
  render(
    <StoreContext.Provider value={answerStore}>
      <Answer scope={scope} message={{ id: 'a1', role: 'ai', state: 'done', at, text }}
        asked="What is the reset date?" onOpen={() => {}} />
    </StoreContext.Provider>,
    host,
  );
  return host;
}

it('shows the absence tooltip on a source-free answer across deals', () => {
  const host = shownAnswer('The reset date is unknown. [absent]', { kind: 'all' });
  document.body.append(host);
  vi.useFakeTimers();
  try {
    host.querySelector<HTMLElement>('.absent')?.focus();
    vi.advanceTimersByTime(200);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Not found in the documents read');
    expect(host.textContent).not.toContain('[absent]');
  } finally {
    hideTip();
    render(null, host);
    host.remove();
    vi.useRealTimers();
  }
});

it('renders a finding link that spans a sentence break before an absence marker', () => {
  const text = `See {Revenue fell. Margins too|${findingId}} here. [absent] Next.`;
  const host = shownAnswer(text, { kind: 'deal', dealId });
  expect(host.querySelector('[role="button"].rb')?.textContent).toBe('Revenue fell. Margins too');
  expect(host.querySelector('p')?.textContent).toBe('See Revenue fell. Margins too here. Next.');
});

it('gives absent text and a finding link separate tooltip triggers in a deal answer', () => {
  const text = `See the finding. The reset date in {the margin|${findingId}} is unknown. [absent]`;
  const host = shownAnswer(text, { kind: 'deal', dealId }, [source()]);
  const link = host.querySelector('.ref .rb[role="button"][tabindex="0"]');
  expect(link?.textContent).toBe('the margin');
  expect(link?.closest('.absent')).toBeNull();
  expect(link?.parentElement?.querySelector('.pop[role="tooltip"]')).toBeTruthy();
  const absent = [...host.querySelectorAll('.absent[tabindex="0"]')];
  expect(absent.map((part) => part.textContent)).toEqual(['The reset date in ', ' is unknown.']);
  expect(absent.map((part) => part.getAttribute('aria-label'))).toEqual([
    'The reset date in  Not found in the documents read',
    ' is unknown. Not found in the documents read',
  ]);
  expect(host.textContent).not.toContain('[absent]');
});

it('hides absence markers in a deleted finding version preview', () => {
  const host = document.createElement('div');
  const note = {
    id: findingId, dealId, kind: 'finding', at, actor: 'Reviewer', from: 'PC',
    snapshot: { ...finding, body: ['The reset date is unknown. [absent]'] },
  };
  const deletedStore = {
    ...store,
    get: () => ({ findings: {}, questions: {}, tombstones: { [findingId]: note }, ui: {} }),
  } as unknown as Store;
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  try {
    render(
      <StoreContext.Provider value={deletedStore}>
        <DeletedDialog dealId={dealId} />
      </StoreContext.Provider>,
      host,
    );
    expect(host.querySelector('.dresp')?.textContent).toBe('The reset date is unknown.');
  } finally {
    render(null, host);
    vi.unstubAllGlobals();
  }
});
