import { mergeStopSignals } from '../domain/stopSignals';
import type { AgentRun } from './agentRun';
import { currentStopSignal, withStopSignal } from './signInToken';
import { isStopCut } from './stopCut';

export const STOPPED_TOOL = 'Stopped before this finished';

export function inToolScope<T>(run: AgentRun, call: () => Promise<T>): Promise<T> {
  const ambient = currentStopSignal();
  const tool = run.progress.toolStop.signal;
  return withStopSignal(mergeStopSignals(ambient, tool), call);
}

/** whether the person's stop ended the call: a marked stop cut, or the stop's own reason thrown as it was given */
export function stoppedBy(run: AgentRun, error: unknown): boolean {
  const stop = run.progress.toolStop.signal;
  if (stop.aborted && error === stop.reason) return true;
  return isStopCut(error) && run.progress.toolStop.signal.aborted && (currentStopSignal()?.reason === undefined
    || currentStopSignal()?.reason === run.progress.toolStop.signal.reason);
}
