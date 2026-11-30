// @vitest-environment jsdom
// Home's rotating example questions
import { describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { WithTime } from './withTime';
import { useRef } from 'preact/hooks';
import { useRotatingExample } from '../../src/ui/homeExamples';

/** a box with the rotating examples as its placeholder, as Home's composer has */
function Box({ examples, text = '' }: { examples: string[]; text?: string }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const example = useRotatingExample(examples, box, !!text);
  return <textarea ref={box} placeholder={example} value={text} />;
}

/** mounts the box, with Windows' reduced motion on or off */
function mount(props: { examples: string[]; text?: string }, reduced = false) {
  window.matchMedia = ((query: string) => ({ matches: reduced && query.includes('reduce') })) as typeof matchMedia;
  const host = document.createElement('div'); document.body.appendChild(host);
  act(() => render(<WithTime><Box {...props} /></WithTime>, host));
  return host.querySelector('textarea')!;
}
const later = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('useRotatingExample', () => {
  it('changes the example every few seconds, and holds it with focus or text in the box, or reduced motion', () => {
    vi.useFakeTimers();
    const examples = ['First?', 'Second?', 'Third?'];
    const box = mount({ examples });
    expect(box.placeholder).toBe('First?');
    later(6400); expect(box.placeholder).toBe('Second?');
    box.focus(); later(13000); expect(box.placeholder).toBe('Second?');
    box.blur(); later(6400); expect(box.placeholder).toBe('Third?');
    const typed = mount({ examples, text: 'What is' }); later(13000); expect(typed.placeholder).toBe('First?');
    const still = mount({ examples }, true); later(13000); expect(still.placeholder).toBe('First?');
    vi.useRealTimers();
  });
});
