import { presentationScheduler } from '../app/presentationScheduler';
/**
 * Home's ask box, under its question, shows example questions one at a time, built from the person's own deals.
 * The change is slow and quiet: a fade every few seconds, held while the box has the focus or text,
 * and no rotation at all when Windows asks for reduced motion.
 */
import type { RefObject } from 'preact';
import { useEffect, useState } from 'preact/hooks';

/** how long each example shows, and how long its fade takes (matches .phfade in ui.css) */
const SHOW_MS = 6000;
const FADE_MS = 400;

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The example to show now, or undefined when there are none. Every SHOW_MS the box's placeholder fades out, changes and
 * fades back in, unless the box has the focus or holds text (the person is busy with it) or motion is reduced.
 */
export function useRotatingExample(examples: string[] | undefined, box: RefObject<HTMLTextAreaElement | null>,
  hasText: boolean) {
  const [at, setAt] = useState(0);
  const count = examples?.length ?? 0;
  useEffect(() => {
    if (count < 2 || hasText || reducedMotion()) return;
    let cancelFade: (() => void) | undefined;
    const stopTicks = presentationScheduler.repeat(SHOW_MS, () => {
      const el = box.current;
      if (!el || document.activeElement === el) return;
      el.classList.add('phfade');
      cancelFade = presentationScheduler.after(FADE_MS, () => {
        setAt((i) => (i + 1) % count);
        el.classList.remove('phfade');
      });
    });
    return () => {
      stopTicks();
      cancelFade?.();
      box.current?.classList.remove('phfade');
    };
  }, [count, hasText]);
  return count ? examples![at % count] : undefined;
}
