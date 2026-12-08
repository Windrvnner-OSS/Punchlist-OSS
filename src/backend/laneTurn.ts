/**
 * A request's turn in a deal's lane (#2009). Work in the lane runs one at a time; a request waiting for its turn gives
 * the turn up when its stop fires first: it ends at once with the stop's cut, and when the turn comes it passes on
 * without starting anything or claiming anything. The work ahead of it is never interrupted. Once the turn has come,
 * the request waits for its own work, whose model calls its stop ends as usual.
 */
import { currentStopSignal } from './signInToken';
import { onStop } from './stopped';
import { stopCut } from './stopCut';

export function stoppableTurn<R>(enter: (go: () => Promise<R>) => Promise<R>, go: () => Promise<R>): Promise<R> {
  const stop = currentStopSignal();
  let state: 'waiting' | 'started' | 'givenUp' = 'waiting';
  return new Promise<R>((resolve, reject) => {
    const release = onStop(stop, () => {
      if (state !== 'waiting') return;
      state = 'givenUp';
      reject(stopCut(undefined, stop?.reason));
    });
    const turn = enter(async () => {
      if (state === 'givenUp') throw stopCut(undefined, stop?.reason);
      state = 'started';
      release();
      return go();
    });
    turn.then(resolve, reject).finally(release);
  });
}
