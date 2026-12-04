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

export function parseTrace(events) {
  const marks = {};
  const screenshots = [];
  const renderer = events.find(({ name }) => name.startsWith('view:'))?.pid;
  const intervals = [];
  for (const event of events) {
    const at = traceMilliseconds(event.ts);
    if (event.name === 'Screenshot' && event.args?.snapshot) screenshots.push({ at, data: event.args.snapshot });
    if (event.pid === renderer && event.name === 'ExternalBeginFrameSource::OnBeginFrame') {
      const interval = event.args?.begin_frame_args?.interval_delta_us;
      if (interval > 0) intervals.push(traceMilliseconds(interval));
    }
    if (event.name.startsWith('view:')) marks[event.name] ??= at;
  }
  screenshots.sort((first, second) => first.at - second.at);
  return { marks, screenshots, intervals };
}
