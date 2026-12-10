import { StopHost, type HostStopOutcome } from '../app/actions/stopHost';
import { ok, unavailable, type Result, failureText } from '../domain/result';
import { connectIfRunning, connectOrStart } from '../host/connect';
import type { Install } from '../host/install';
import { chooseRequest } from './input';
import type { Command } from './main';
import type { Reporter } from './report';

export async function stopHost(install: Install, restart: boolean): Promise<Result<HostStopOutcome>> {
  const running = await connectIfRunning(install);
  if (running === null) return ok({ host: 'notRunning' });
  if (!running.ok) return running;
  const previous = running.value;
  try {
    const stopped = await previous.stop();
    if (!stopped.ok) return stopped;
    if (stopped.value === 'alreadyStopping') return ok({ host: 'alreadyStopping' });
  } finally {
    await previous.close();
  }
  if (!restart) return ok({ host: 'stopped' });
  const next = await connectOrStart(install);
  if (!next.ok) return next;
  await next.value.close();
  return ok({ host: 'restarted' });
}

const hostMessages: Record<HostStopOutcome['host'], string> = {
  notRunning: 'No Punchlist host is running.',
  stopped: 'The Punchlist host stopped.',
  restarted: 'The Punchlist host is running after restart.',
  alreadyStopping: 'The Punchlist host is already stopping.',
};

/** Validate before any socket call, since even an ordinary connection could start the host. */
export async function runStopHost(
  command: Command, report: Reporter, inputSchema: object,
  changeHost?: (restart: boolean) => Promise<Result<HostStopOutcome>>,
): Promise<number> {
  const { row, args, deal, base, file, preset } = command;
  if (deal !== undefined || base !== undefined || file !== undefined) {
    return report.usage(row.name, 'Stop host takes no deal, revision, or file.');
  }
  const entries = [{ name: StopHost.name, inputSchema }];
  const built = chooseRequest(entries, args, {}, preset);
  if (!built.ok) return report.usage(row.name, failureText(built.error));
  const parsed = StopHost.input.safeParse(built.value.input);
  if (!parsed.success) return report.usage(row.name, 'Invalid stop host input.');
  const result = await changeHost?.(parsed.data.restart === true) ?? unavailable('Host control is unavailable.');
  if (!result.ok) return report.show(row.name, null, result);
  const data = report.format === 'text' ? hostMessages[result.value.host] : result.value;
  return report.show(row.name, null, ok({ kind: 'action', data }));
}
