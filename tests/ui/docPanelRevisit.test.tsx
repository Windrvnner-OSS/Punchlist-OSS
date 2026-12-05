// @vitest-environment jsdom
// Stepping from a document to another and back shows the page already held; it is not read again (#1739).
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { ok } from '../../src/domain/result';
import type { PageView } from '../../src/ports';
import { StoreContext } from '../../src/ui/hooks';
import { DocPanel } from '../../src/ui/docPanel';
import { emptyDeal, make } from '../app/dealKit';

const hosts: HTMLDivElement[] = [];
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  Element.prototype.getAnimations = () => [];
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  for (const host of hosts.splice(0)) {
    render(null, host);
    host.remove();
  }
});

const sheet = (name: string): PageView => ({ kind: 'sheet', name, cols: ['A'], rows: [{ r: 1, cells: [name] }] });
const refs = [
  { doc: 'One.xlsx', docId: 'doc-one', loc: '', from: 'Finding' },
  { doc: 'Two.xlsx', docId: 'doc-two', loc: '', from: 'Finding' },
];

it('reads each document once however often the person steps between them', async () => {
  const page = vi.fn(async (_deal: string, cited: { doc: string; docId: string }) => ok(sheet(cited.doc)));
  const made = make({ docs: { page } });
  const dealId = await emptyDeal(made);
  const host = document.createElement('div');
  document.body.append(host);
  hosts.push(host);
  const show = (index: number) => act(() => render(
    <StoreContext.Provider value={made.store as never}>
      <DocPanel dealId={dealId} docs={refs} index={index} aside={null} headed={false} />
    </StoreContext.Provider>, host));
  for (const index of [0, 1, 0, 1, 0]) {
    await show(index);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
  expect(page.mock.calls.map(([, cited]) => cited.docId)).toEqual(['doc-one', 'doc-two']);
  expect(host.querySelector('table.sheet td')?.textContent).toBe('One.xlsx');
});
