// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render } from 'preact';
import type { Store } from '../../src/app/store';
import { realTime } from '../../src/app/storeTime';
import { StoreContext } from '../../src/ui/hooks';
import { Ref } from '../../src/ui/ref';

// the pop reads only which documents are cached, and the name's timers
const store = { ...realTime, get: () => ({ cached: {} }), subscribe: () => () => {} } as unknown as Store;
const S = (doc: string, loc: string, quote?: string) => ({
  doc,
  loc,
  docId: `doc_${doc}`,
  ...(quote === undefined ? {} : { quote }),
});
const pop = (sources: ReturnType<typeof S>[], onMore?: () => void) => {
  const host = document.createElement('div');
  render(
    <StoreContext.Provider value={store}>
      <Ref text="the phrase" sources={sources} onMore={onMore} />
    </StoreContext.Provider>,
    host,
  );
  return host;
};

describe('the source popover excerpt', () => {
  it('shows a document’s stored quote exactly as stored, under its row', () => {
    const quote = 'Revenue  grew\n  12% “net”';
    const host = pop([S('TA.pdf', 'p. 4', quote), S('Model.xlsx', 'A1')]);
    const quotes = host.querySelectorAll('.pop .pquote');
    expect(quotes).toHaveLength(1);
    expect(quotes[0].textContent).toBe(quote);
    expect(quotes[0].previousElementSibling?.classList.contains('psrc')).toBe(true);
  });
  it('shows no excerpt for a source with no quote', () => {
    expect(pop([S('TA.pdf', 'p. 4')]).querySelector('.pquote')).toBeNull();
  });
  it('shows the excerpts of the documents a capped pop lists, with "N more" unchanged', () => {
    const five = ['A', 'B', 'C', 'D', 'E'].map((x) => S(`${x}.pdf`, 'p. 1', `quote ${x}`));
    const host = pop(five, () => {});
    expect([...host.querySelectorAll('.pquote')].map((q) => q.textContent)).toEqual(['quote A', 'quote B', 'quote C']);
    expect(host.querySelector('.pfoot')?.textContent).toBe('2 more →');
  });
});
