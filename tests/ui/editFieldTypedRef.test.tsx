import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, test, vi } from 'vitest';
import './keptTextSession';
import { EditField } from '../../src/ui/editField';

test('an incomplete native date stays in the editor without committing an empty date', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const commit = vi.fn(async () => ({ ok: true }));
  try {
    await act(() => render(<EditField label="Date" type="date" value="2026-11-20" rev={1} commit={commit} />, host));
    const input = host.querySelector('input')!;
    await act(() => {
      input.focus();
      input.value = '';
      // jsdom lacks native segment editing. This is the validity Chrome reports for incomplete parts.
      Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: true } });
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      input.blur();
    });
    expect(commit).not.toHaveBeenCalled();
    expect(host.querySelector('input')).toBe(input);
    expect(input.type).toBe('date');
    expect(host.querySelector('.dshow')).toBeNull();
  } finally {
    await act(() => render(null, host));
    host.remove();
  }
});

test('the multiline ref resizes the same focused textarea after typing', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const commit = async () => ({ ok: true });
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLTextAreaElement,
  ) {
    return this.value.includes('\n') ? 48 : 24;
  });
  try {
    await act(() => render(<EditField label="Response" multiline value="First line" rev={1} commit={commit} />, host));
    const textarea = host.querySelector('textarea')!;
    expect(textarea.style.height).toBe('24px');
    await act(() => {
      textarea.focus();
      textarea.value = 'First line\nSecond line';
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.style.height).toBe('48px');
  } finally {
    height.mockRestore();
    await act(() => render(null, host));
    host.remove();
  }
});
