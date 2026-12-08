// @vitest-environment node
// #2009: what decides whether a stopped check leaves its round. Only a round the check began, with no other user on
// this PC in it, is left; a merge carries that on to the kept round; only the caller's stop counts, never the host's.
import { expect, it } from 'vitest';
import {
  carryLeave, failedOnLeave, holdsRound, latestOf, leaveRound, leaveStoppedRound, markShared, mayLeave, runLeaving,
  stoppedByCaller,
  type LeavePort, type RoundPart,
} from '../../src/backend/checkLeave';
import { ok } from '../../src/domain/result';
import { Observer, view, type RLine } from '../../src/backend/rounds';
import { withStopSignal } from '../../src/backend/signInToken';

const part = (extra: object = {}) => ({ round: 'r_1', left: false, began: false, shared: false, ...extra });
const stopped = () => {
  const stop = new AbortController();
  stop.abort(new Error('The caller went away'));
  return stop.signal;
};

it('a round the check began, with nobody else on this PC in it, may be left', () => {
  expect(mayLeave(part({ began: true }))).toBe(true);
  expect(mayLeave(part())).toBe(false);
  expect(mayLeave(part({ began: true, shared: true }))).toBe(false);
});

it('a part merged into another round is followed to the part in the kept round', () => {
  const kept = part({ round: 'r_0', began: true });
  const first = part({ began: true, merged: { st: kept, epoch: 2 } });
  expect(latestOf(first)).toBe(kept);
  expect(latestOf(kept)).toBe(kept);
});

it('only the caller\'s stop counts as the caller\'s, never the host\'s', () => {
  expect(stoppedByCaller(undefined)).toBe(false);
  expect(withStopSignal(stopped(), () => stoppedByCaller(undefined))).toBe(true);
  expect(withStopSignal(stopped(), () => stoppedByCaller(new AbortController().signal))).toBe(true);
  expect(withStopSignal(stopped(), () => stoppedByCaller(stopped()))).toBe(false);
});

it('a check its caller stopped leaves the round it began, followed through a merge to the kept round', async () => {
  const kept = part({ began: true });
  const first = part({ round: 'r_2', began: true, merged: { st: kept, epoch: 2 } });
  const { port, said } = leavePort(kept);
  await callerStopped(() => leaveStoppedRound(port, 'd1', first));
  expect(kept.left).toBe(true);
  expect(said[0]).toEqual({ left: { round: 'r_1', pc: 'office' } });
});

it('a check that was not stopped, a host stop, or a round shared on this PC leaves nothing', async () => {
  const going = part({ began: true });
  await leaveStoppedRound(leavePort(going).port, 'd1', going);
  const hostStopped = part({ began: true });
  const hostPort = leavePort(hostStopped).port;
  hostPort.host = stopped();
  await callerStopped(() => leaveStoppedRound(hostPort, 'd1', hostStopped));
  const shared = part({ began: true, shared: true });
  await callerStopped(() => leaveStoppedRound(leavePort(shared).port, 'd1', shared));
  expect([going.left, hostStopped.left, shared.left]).toEqual([false, false, false]);
});

/** This PC's part in deal d1's round, as the test has it now. */
class OnePart extends Map<string, RoundPart> {
  constructor(private readonly now: () => RoundPart | undefined) {
    super();
  }
  get() {
    return this.now();
  }
}

/** A round log holding one open round `r_1`, or one that has ended; a port that records what a leave writes. */
function leavePort(st: RoundPart, ended: boolean | 'merged' = false) {
  const plan = { id: 'r_1', kind: 'deep', by: 'office', docs: 'h', docList: [], block: 10, pieces: [] };
  const lines = [{ plan }, ...(ended === 'merged' ? [{ merged: { round: 'r_1', into: 'r_0', extra: [] } }]
    : ended ? [{ abandoned: { round: 'r_1' } }] : [])] as unknown as RLine[];
  const said: object[] = [];
  const state = {
    current: st as RoundPart | undefined, afterLook: st as RoundPart | undefined, stopped: [] as object[],
    /** the part a join puts in this PC's place while the `left` line is written */
    afterLeft: undefined as RoundPart | undefined,
    /** a member line another PC writes while the `left` line is written */
    joinedDuringLeft: undefined as RLine | undefined,
    /** a merge line another PC writes while the `left` line is written */
    mergedDuringLeft: undefined as RLine | undefined,
  };
  const port: LeavePort<RoundPart> = {
    look: async () => {
      if (!said.length) state.current = state.afterLook;
      return { v: view(lines), ob: new Observer(() => 0) };
    },
    say: async (_dealId, line) => {
      said.push(line);
      if ('left' in line && state.joinedDuringLeft) lines.push(state.joinedDuringLeft);
      if ('left' in line && state.mergedDuringLeft) lines.push(state.mergedDuringLeft);
      if ('left' in line && state.afterLeft) state.current = state.afterLeft;
    },
    othersIn: (_dealId, R) => [...R.members.keys()].some((pc) => pc !== 'office' && !R.left.has(pc)),
    stopWatch: (_dealId, part) => { if (state.current === part) state.stopped.push(part); },
    parts: new OnePart(() => state.current),
    me: 'office',
    host: undefined,
    couldNot: 'The check could not finish',
    exclusive: (_dealId, go) => go(),
  };
  return { port, said, state };
}

const callerStopped = <T,>(run: () => T) => withStopSignal(stopped(), run);

it('a stopped check leaves its open round: the left line, written off with no other PC, and no more watching',
  async () => {
    const st = part({ began: true });
    const { port, said, state } = leavePort(st);
    await callerStopped(() => leaveStoppedRound(port, 'd1', st));
    expect(said).toEqual([{ left: { round: 'r_1', pc: 'office' } }, { abandoned: { round: 'r_1' } }]);
    expect(state.stopped).toEqual([st]);
  });

it('a join that took this PC\'s place in the round while the leave looked is neither written off nor deleted',
  async () => {
    const st = part({ began: true });
    const { port, said, state } = leavePort(st);
    const joined = part();
    state.afterLook = joined;
    await callerStopped(() => leaveStoppedRound(port, 'd1', st));
    expect(said).toEqual([]);
    expect(state.stopped).toEqual([]);
  });

it('a join that took this PC\'s place while the `left` line was written keeps its round: no `abandoned` line',
  async () => {
    const st = part({ began: true });
    const { port, said, state } = leavePort(st);
    state.afterLeft = part();
    await callerStopped(() => leaveStoppedRound(port, 'd1', st));
    expect(said).toEqual([{ left: { round: 'r_1', pc: 'office' } }]);
    expect(state.stopped).toEqual([]);
  });

it('the watcher, finding a join in this PC\'s place by the time it leaves, writes nothing for the left part',
  async () => {
    const st = part({ began: true, left: true });
    const { port, said, state } = leavePort(st);
    const { v } = await port.look('d1');
    state.current = part();
    await leaveRound(port, 'd1', v.rounds.get('r_1')!, st);
    expect(said).toEqual([]);
    expect(state.stopped).toEqual([]);
  });

it('a round that has already ended, or a part the backend\'s close has taken, is not written to again', async () => {
  const ended = part({ began: true });
  const afterEnd = leavePort(ended, true);
  await callerStopped(() => leaveStoppedRound(afterEnd.port, 'd1', ended));
  const closed = part({ began: true });
  const afterClose = leavePort(closed);
  afterClose.state.current = undefined;
  await callerStopped(() => leaveStoppedRound(afterClose.port, 'd1', closed));
  expect([afterEnd.said, afterClose.said]).toEqual([[], []]);
  expect(afterEnd.state.stopped).toEqual([ended]);
});

it('a merge carries a left mark on to the part in the kept round, so the kept round is left too', () => {
  const st = part({ began: true, shared: false, left: true });
  const next = part({ round: 'r_0' });
  carryLeave(st, next, true);
  expect(next).toMatchObject({ began: true, shared: false, left: true });
});

it('a fresh membership in the same round, joined while a check leaves it, does not inherit the left mark', () => {
  const st = part({ began: true, left: true });
  const next = part();
  carryLeave(st, next, true);
  expect(next.left).toBe(false);
});

it('another PC that joined while the `left` line was written keeps the round: no `abandoned` line', async () => {
  const st = part({ began: true });
  const { port, said, state } = leavePort(st);
  state.joinedDuringLeft = { member: { round: 'r_1', pc: 'home', epoch: 1, ok: true } } as unknown as RLine;
  await callerStopped(() => leaveStoppedRound(port, 'd1', st));
  expect(said).toEqual([{ left: { round: 'r_1', pc: 'office' } }]);
  expect(state.stopped).toEqual([st]);
});

it('a failed write of the leave keeps the share failure that came before it, beside the write error', async () => {
  const st = part({ began: true });
  const { port } = leavePort(st);
  port.say = async () => { throw new Error('The shared folder is read-only'); };
  const failed = new Error('The model service is down');
  const run = { ended: () => undefined, share: async () => ({ failed }), wait: async () => ok(1) };
  const rejected = callerStopped(() => runLeaving(port, 'd1', st, run));
  await expect(rejected).rejects.toThrow(/read-only.*share had failed: .*model service is down/);
});

it('a round the log records as merged is left to the watcher, which follows it: the part is not removed', async () => {
  const st = part({ began: true });
  const { port, said, state } = leavePort(st, 'merged');
  await callerStopped(() => leaveStoppedRound(port, 'd1', st));
  expect(st.left).toBe(true);
  expect(said).toEqual([]);
  expect(state.stopped).toEqual([]);
});

it('a failed share is kept when another check replaced the left membership in the same round', async () => {
  const st = part({ began: true, left: true, merged: { st: part(), epoch: 2 } });
  const failed = new Error('The model service is down');
  const result = failedOnLeave(st, { failed, withStop: true }, 'The check could not finish');
  expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining('model service is down') } });
});

it('a merge recorded while the left line is written is followed by the watcher: the part stays', async () => {
  const st = part({ began: true });
  const { port, said, state } = leavePort(st);
  state.mergedDuringLeft = { merged: { round: 'r_1', into: 'r_0', extra: [] } } as unknown as RLine;
  await callerStopped(() => leaveStoppedRound(port, 'd1', st));
  expect(said).toEqual([{ left: { round: 'r_1', pc: 'office' } }]);
  expect(state.stopped).toEqual([]);
});

it('a wait that throws once the caller stopped still leaves the round, and the throw is kept', async () => {
  const st = part({ began: true });
  const { port, said } = leavePort(st);
  const boom = new Error('The shared folder cannot be read');
  const run = { ended: () => undefined, share: async () => undefined, wait: async () => { throw boom; } };
  await expect(callerStopped(() => runLeaving(port, 'd1', st, run))).rejects.toBe(boom);
  expect(st.left).toBe(true);
  expect(said[0]).toEqual({ left: { round: 'r_1', pc: 'office' } });
});

it('a wait that throws after a failed share keeps the share failure beside the throw', async () => {
  const st = part({ began: true });
  const { port } = leavePort(st);
  const failed = new Error('The model service is down');
  const run = {
    ended: () => undefined, share: async () => ({ failed }),
    wait: async () => { throw new Error('The shared folder cannot be read'); },
  };
  const rejected = callerStopped(() => runLeaving(port, 'd1', st, run));
  await expect(rejected).rejects.toThrow(/folder cannot be read.*share had failed: .*model service is down/);
});

it('a join that only follows a merge adds no other user to the round; another caller\'s join does', () => {
  const following = part({ began: true });
  markShared(following, true);
  expect(mayLeave(following)).toBe(true);
  const another = part({ began: true });
  markShared(another, false);
  expect(mayLeave(another)).toBe(false);
});

it('a join following a merge into the round a left part is in keeps it; another caller\'s join replaces it', () => {
  const left = part({ began: true, left: true });
  expect(holdsRound(left, 'r_1', true)).toBe(true);
  expect(holdsRound(left, 'r_1', false)).toBe(false);
  expect(holdsRound(part(), 'r_1', false)).toBe(true);
  expect(holdsRound(part(), 'r_2', true)).toBe(false);
  expect(holdsRound(undefined, 'r_1', true)).toBe(false);
});

it('another caller joining the kept round before this check follows the merge makes the round shared', () => {
  const st = part({ began: true });
  const next = part({ round: 'r_0' });
  carryLeave(st, next, false);
  expect(mayLeave(next)).toBe(false);
});

it('another caller joining the kept round does not inherit a left mark, and a merge-following join does', () => {
  const left = part({ began: true, left: true });
  const another = part({ round: 'r_0' });
  carryLeave(left, another, false);
  expect(another.left).toBe(false);
  const following = part({ round: 'r_0' });
  carryLeave(left, following, true);
  expect(following.left).toBe(true);
});

it('the leave reads and writes the round log only inside its turn among the membership changes', async () => {
  const st = part({ began: true });
  const { port } = leavePort(st);
  let inside = 0;
  const outside: string[] = [];
  const { look, say } = port;
  port.look = async (dealId) => { if (!inside) outside.push('look'); return look(dealId); };
  port.say = async (dealId, line) => { if (!inside) outside.push('say'); return say(dealId, line); };
  port.exclusive = async (_dealId, go) => {
    inside += 1;
    try { return await go(); } finally { inside -= 1; }
  };
  await callerStopped(() => leaveStoppedRound(port, 'd1', st));
  expect(st.left).toBe(true);
  expect(outside).toEqual([]);
});
