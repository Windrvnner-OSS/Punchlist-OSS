// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { showTip, hideTip } from '../../src/ui/tip';

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;

describe('where a tooltip hangs from an anchor that wraps', () => {
  it('hangs from the first line the anchor occupies, not from the leftmost of all its lines', async () => {
    const anchor = document.createElement('span');
    document.body.appendChild(anchor);
    // a sentence that starts at x=747 on its first line and wraps to a second line that starts at x=528
    const first = rect(747, 200, 300, 20);
    const second = rect(528, 222, 200, 20);
    anchor.getClientRects = () => [first, second] as unknown as DOMRectList;
    anchor.getBoundingClientRect = () => rect(528, 200, 519, 42);
    showTip(anchor, 'Not found in the documents read', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const tip = document.querySelector('.tip') as HTMLElement;
    expect(tip.style.left).toBe('747px');
    hideTip();
  });
  it('still hangs from the whole box when the anchor has no client rects', async () => {
    const anchor = document.createElement('span');
    document.body.appendChild(anchor);
    anchor.getClientRects = () => [] as unknown as DOMRectList;
    anchor.getBoundingClientRect = () => rect(300, 200, 100, 20);
    showTip(anchor, 'Cached', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((document.querySelector('.tip') as HTMLElement).style.left).toBe('300px');
    hideTip();
  });
});
