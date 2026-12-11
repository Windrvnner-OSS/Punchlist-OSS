import { expect } from 'vitest';
import { decodeTime } from 'ulid';
import { isAgentAsk } from '../backend/reviewKit';
import { deferred } from '../fixtures/deferred';
import { aiOf, linesWritten, logOf, pair, roundsOf, stallFreeClock, until, type Pair } from './splitKit';
import { activeOfficeClaims, expectOpenRound } from './splitRoundLog';

export function heldLook() {
  const reply = deferred<void>();
  let entered = false;
  return {
    entered: () => entered,
    release: () => reply.resolve(),
    hold: (call: Parameters<typeof isAgentAsk>[0]) => {
      if (!isAgentAsk(call)) return;
      entered = true;
      return reply.promise;
    },
  };
}

/** Case 11's office-first setup, as in case 3. The laptop starts only after it has the office claim. */
export async function startOfficeHandoff(p: Pair, officeEntered: () => boolean) {
  const officeId = p.A.backend.installId;
  const laptopLog = () => logOf(p.sync.B, p.dealId);
  void aiOf(p.A).firstPass(p.dealId);
  await until('the office to hold its first look', officeEntered, 20000, () => linesWritten(p));
  const roundId = expectOpenRound(roundsOf(p.sync.A, p.dealId));
  expect(activeOfficeClaims(logOf(p.sync.A, p.dealId), officeId, roundId).size).toBeGreaterThan(0);
  await until('the held office claim to reach the laptop',
    () => activeOfficeClaims(laptopLog(), officeId, roundId).size > 0, 20000, () => laptopLog().length);
  return roundId;
}

// One block lets the laptop's held look exclude the office from all work in the surviving round.
const oneBlockOptions = () => ({ items: 10, batch: 10, nowA: stallFreeClock(), nowB: stallFreeClock() });

function hasOfficeClaim(p: Pair, side: 'A' | 'B', round: string) {
  return activeOfficeClaims(logOf(p.sync[side], p.dealId), p.A.backend.installId, round).size > 0;
}

async function pinOfficeYield(p: Pair, laptopEntered: () => boolean, officeEntered: () => boolean) {
  const progress = () => linesWritten(p);
  p.net.pause('both');
  void aiOf(p.B).firstPass(p.dealId);
  await until('the laptop to hold its only look block', laptopEntered, 20000, progress);
  const survivor = expectOpenRound(roundsOf(p.sync.B, p.dealId));
  // Round IDs compare by ULID, not the injected liveness clock. Cross the older ID's millisecond explicitly.
  const olderTime = decodeTime(survivor.split('_')[1]);
  await until('the office to be able to mint a newer round ID', () => Date.now() > olderTime);
  void aiOf(p.A).firstPass(p.dealId);
  await until('the office look to reach the gate before its hold', officeEntered, 20000, progress);
  const losing = expectOpenRound(roundsOf(p.sync.A, p.dealId));
  expect(hasOfficeClaim(p, 'A', losing)).toBe(true);
  p.net.resume();
  p.net.now();
  await until('both views to show the office round abandoned for the laptop round', () => {
    return (['A', 'B'] as const).every((side) => {
      const rounds = roundsOf(p.sync[side], p.dealId);
      const end = rounds.get(losing)?.end;
      return end?.kind === 'abandoned' && end.to === survivor && rounds.get(survivor)?.end === null;
    });
  }, 20000, progress);
  return survivor;
}

export async function expectOldHandoffToMissClaim() {
  const laptop = heldLook();
  const beforeHold = deferred<void>();
  const mayAnswer = deferred<void>();
  let lateHoldEntered = false;
  let delayedLook: Parameters<typeof isAgentAsk>[0] | undefined;
  let stuck = false;
  const p = await pair({
    ...oneBlockOptions(),
    meet: true,
    scriptA: {
      delay: 40,
      beforeHold: (call) => {
        if (!isAgentAsk(call)) return;
        delayedLook ??= call;
        return beforeHold.promise;
      },
      hold: (call) => {
        if (!stuck) return;
        if (call === delayedLook) lateHoldEntered = true;
        return mayAnswer.promise;
      },
    },
    scriptB: { delay: 40, hold: laptop.hold },
  });
  try {
    const survivor = await pinOfficeYield(p, laptop.entered, () => !!delayedLook);
    stuck = true;
    beforeHold.resolve();
    await until('the abandoned office call to enter the armed hold', () => lateHoldEntered);
    p.net.now();
    // The old setup never reached the outage partition. Replication is still on and the laptop gate is still shut.
    const officeClaimReachedLaptop = () => hasOfficeClaim(p, 'B', survivor);
    const waitingFor = 'an active office claim in the surviving round to reach the laptop';
    expect(hasOfficeClaim(p, 'A', survivor)).toBe(false);
    expect(officeClaimReachedLaptop()).toBe(false);
    await expect(until(waitingFor, officeClaimReachedLaptop, 100))
      .rejects.toThrow(new Error(`timed out waiting for: ${waitingFor}`));
  } finally {
    beforeHold.resolve();
    mayAnswer.resolve();
    laptop.release();
    await p.close();
  }
}

export async function expectNewHandoffToCopyClaim() {
  const office = heldLook();
  const p = await pair({ ...oneBlockOptions(), scriptA: { delay: 40, hold: office.hold } });
  try {
    const survivor = await startOfficeHandoff(p, office.entered);
    expect(hasOfficeClaim(p, 'A', survivor)).toBe(true);
    expect(hasOfficeClaim(p, 'B', survivor)).toBe(true);
  } finally {
    try {
      await p.close();
    } finally {
      office.release();
    }
  }
}
