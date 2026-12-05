import { traceMilliseconds } from './hostPaintClock.mjs';

async function readStream(session, handle) {
  let data = '';
  try {
    for (;;) {
      const part = await session.send('IO.read', { handle });
      data += part.base64Encoded ? Buffer.from(part.data, 'base64').toString('utf8') : part.data;
      if (part.eof) return JSON.parse(data).traceEvents;
    }
  } finally {
    await session.send('IO.close', { handle });
  }
}

export async function startTrace(page) {
  const session = await page.context().newCDPSession(page);
  const complete = new Promise((resolve) => session.once('Tracing.tracingComplete', resolve));
  await session.send('Tracing.start', {
    categories: [
      'viz', 'blink.user_timing', 'disabled-by-default-devtools.screenshot',
      'disabled-by-default-devtools.timeline.frame',
    ].join(','),
    transferMode: 'ReturnAsStream',
  });
  return async () => {
    await session.send('Tracing.end');
    const { stream } = await complete;
    const events = await readStream(session, stream);
    await session.detach();
    return parseTrace(events);
  };
}

// #1739: Observe renderer stalls without scheduling frames in the measurement loop.
export async function startMeasurementTrace(page) {
  const observer = await page.evaluateHandle(() => {
    const observer = new PerformanceObserver((list) => {
      for (const { duration, startTime } of list.getEntries()) {
        performance.mark(`view:long:${duration}`, { startTime });
      }
    });
    observer.observe({ type: 'longtask' });
    return observer;
  });
  const disconnect = async () => {
    try {
      await observer.evaluate((observer) => observer.disconnect());
    } finally {
      await observer.dispose();
    }
  };
  let finish;
  try {
    finish = await startTrace(page);
  } catch (error) {
    await disconnect();
    throw error;
  }
  return async () => {
    try {
      return await finish();
    } finally {
      await disconnect();
    }
  };
}

const longTaskPrefix = 'view:long:';
// The Long Tasks API reports a task from 50 ms; the same bound marks a stalled display frame.
const frameStallMs = 50;

function displayInterval(event, renderer) {
  if (event.pid !== renderer || event.name !== 'ExternalBeginFrameSource::OnBeginFrame') return 0;
  return traceMilliseconds(event.args?.begin_frame_args?.interval_delta_us ?? 0);
}

export function parseTrace(events) {
  const marks = {};
  const screenshots = [];
  const stalls = [];
  const frameStalls = [];
  const renderer = events.find(({ name }) => name.startsWith('view:') && !name.startsWith(longTaskPrefix))?.pid;
  const intervals = [];
  for (const event of events) {
    const at = traceMilliseconds(event.ts);
    if (event.name === 'Screenshot' && event.args?.snapshot) screenshots.push({ at, data: event.args.snapshot });
    const interval = displayInterval(event, renderer);
    if (interval > 0) intervals.push(interval);
    // #1739: A begin-frame gap past the long-task bound means the display pipeline stalled, even with no renderer task.
    if (interval > frameStallMs) frameStalls.push({ at: at - interval, ms: interval });
    if (event.name.startsWith(longTaskPrefix)) {
      // #1739: Preserve stall marks when the other timing marks needed to identify the renderer are missing.
      if (renderer === undefined || event.pid === renderer) {
        stalls.push({ at, ms: Number(event.name.slice(longTaskPrefix.length)) });
      }
      continue;
    }
    if (event.name.startsWith('view:')) marks[event.name] ??= at;
  }
  screenshots.sort((first, second) => first.at - second.at);
  stalls.sort((first, second) => first.at - second.at);
  frameStalls.sort((first, second) => first.at - second.at);
  return { marks, screenshots, intervals, stalls, frameStalls };
}
