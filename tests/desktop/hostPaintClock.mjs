// User Timing marks and compositor screenshots share Chromium tracing's monotonic microsecond clock.
export function traceMilliseconds(microseconds) {
  return microseconds / 1000;
}

export async function nextPaint(page) {
  return page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}
