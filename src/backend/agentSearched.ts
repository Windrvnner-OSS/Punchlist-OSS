import type { AgentRun } from './agentRun';

/**
 * Run the work of a call whose key is already in `run.searched`. A call that throws was not made: its key is
 * forgotten and the same error rethrown, so a retry runs the work again instead of answering "already".
 */
export function forgetKeyOnThrow<T>(run: AgentRun, key: string, work: () => T): T {
  const forget = (error: unknown): never => {
    run.searched.delete(key);
    throw error;
  };
  try {
    const out = work();
    return out instanceof Promise ? out.catch(forget) as T : out;
  } catch (error) {
    return forget(error);
  }
}
