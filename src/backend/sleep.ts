/** Wait on the global clock without holding the process open when ref is false. */
export function sleep(ms: number, ref = true): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!ref) timer.unref?.();
  });
}
