import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { WithTime } from './withTime';
import { ResearchView } from '../../src/ui/research';

it('shows the starting trace while working and hides it once an answer completes without research steps', () => {
  const host = document.createElement('div');
  const research = { steps: [], ms: 1200, read: { docs: 0, of: 20 } };
  const source = { doc: 'Credit agreement.pdf', docId: 'doc_agreement', loc: 'p. 2' };
  const open = vi.fn();
  try {
    act(() => { render(<WithTime><ResearchView research={research} working /></WithTime>, host); });
    act(() => { host.querySelector<HTMLButtonElement>('.rsch-pill')!.click(); });
    expect(host.textContent).toContain('Starting…');

    const view = <ResearchView research={research} sources={[source]} onOpen={open} />;
    act(() => {
      render(<WithTime>{view}</WithTime>, host);
    });
    expect(host.querySelector('.rsch-pill')).toBeNull();
    expect(host.textContent).not.toContain('Starting…');
    host.querySelector<HTMLButtonElement>('[aria-label="Open Credit agreement.pdf, p. 2"]')!.click();
    expect(open).toHaveBeenCalledWith(source);

    act(() => { render(<WithTime><ResearchView research={research} /></WithTime>, host); });
    expect(host.firstElementChild).toBeNull();

    const step = { kind: 'search' as const, text: 'Searched documents for “lock-up”', result: '', done: true };
    act(() => { render(<WithTime><ResearchView research={{ ...research, steps: [step] }} /></WithTime>, host); });
    expect(host.querySelector('.rsch-pill')!.textContent).toContain('Researched');
  } finally {
    act(() => { render(null, host); });
  }
});
