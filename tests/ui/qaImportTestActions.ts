/** Dialog idle is a proxy for busy !== 'importing'. A closed dialog is also idle. */
import { onTestFinished } from 'vitest';
import { act } from 'preact/test-utils';

export async function clickAndWaitForImportIdle(screen: HTMLElement, selector: string) {
  await act(() => screen.querySelector<HTMLButtonElement>(selector)!.click());
  const idle = () => !screen.querySelector('#im-restart-ask-go')
    && !screen.querySelector<HTMLButtonElement>('#im-restart')?.disabled;
  await waitForImportView(screen, idle);
}

export async function waitForImportView(screen: HTMLElement, ready: () => boolean) {
  if (ready()) return;
  await new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      if (!ready()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(screen, { subtree: true, childList: true, attributes: true, characterData: true });
    onTestFinished(() => observer.disconnect());
  });
}
