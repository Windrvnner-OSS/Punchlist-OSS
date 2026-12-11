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

export function stoppedBy(run: AgentRun, error: unknown): boolean {
  return isStopCut(error) && run.progress.toolStop.signal.aborted && (currentStopSignal()?.reason === undefined
    || currentStopSignal()?.reason === run.progress.toolStop.signal.reason);
}
