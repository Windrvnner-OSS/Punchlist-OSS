// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { PickList } from '../../src/ui/pickList';

const LONG = `Sector ${'a name that no capsule has room for '.repeat(12)}`.trim();

async function button(cur: string, title?: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  await act(() => {
    render(
      <PickList id="pk" className="pickbtn" chev label="Sector" names={[{ name: LONG, n: 3 }]} cur={cur}
        title={title} onPick={() => {}} />,
      host,
    );
  });
  return host.querySelector('button') as HTMLButtonElement;
}

describe('a picked list name, which a capsule may cut, is shown whole in the tooltip', () => {
  it('carries the whole long name, with the explanation after it when there is one', async () => {
    expect((await button(LONG)).title).toBe(LONG);
    const explained = await button(LONG, 'Picking a list swaps its items in');
    expect(explained.title).toBe(`${LONG}: Picking a list swaps its items in`);
  });
  it('keeps the explanation alone when nothing is picked', async () => {
    expect((await button('', 'Picking a list swaps its items in')).title).toBe('Picking a list swaps its items in');
  });
});

it('selects the matching spelling and lets a different inner space be picked', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const picked: string[] = [];
  const names = [{ name: 'Wind Power', n: 3 }, { name: 'Wind  Power', n: 1 }];
  try {
    await act(() => render(
      <PickList id="pk-spacing" className="pickbtn" label="Technology" names={names} cur="Wínd Power"
        onPick={(value) => picked.push(value)} />,
      host,
    ));
    await act(() => host.querySelector('button')?.click());
    expect(host.querySelector('[data-pick="Wind Power"]')?.classList.contains('on')).toBe(true);
    expect(host.querySelector('[data-pick="Wind  Power"]')?.classList.contains('on')).toBe(false);
    await act(() => host.querySelector<HTMLButtonElement>('[data-pick="Wind  Power"]')?.click());
    expect(picked).toEqual(['Wind  Power']);
  } finally {
    await act(() => render(null, host));
    host.remove();
  }
});
