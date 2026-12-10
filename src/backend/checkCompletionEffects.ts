import { noted } from '../ports/errorNotes';
import type { EffectEvidence } from './streamDelivery';
import type { FollowUpOutcome } from '../ports/conversations';
import type { SealedSave } from './sealedSave';
import type { SharedFirstStream } from './sharedFirstStream';

export interface CheckCompletionJobs {
  reports?: true;
  responses?: true | string[];
}

interface Jobs {
  later: (run: () => Promise<unknown>) => void;
  installId: string;
  ready: () => boolean;
  reports: (dealId: string) => void | Promise<void>;
  responses: (dealId: string, findings?: string[]) => Promise<FollowUpOutcome>;
}

/** The live writer and recovery use the same frozen instructions and the same exclusive claim. */
export function checkCompletionEffects(jobs: Jobs) {
  const attempts = { active: new Set<string>(), done: new Set<string>() };
  return (
    dealId: string, row: { pc?: string; completionJobs?: CheckCompletionJobs },
    save?: SealedSave, log?: SharedFirstStream,
  ) => {
    const work = row.completionJobs;
    const held: EffectEvidence[] = [];
    if (!work) return held;
    function schedule(effect: string, run: () => Promise<FollowUpOutcome>) {
      if (!save || !log) return scheduleHeldSession(jobs, run);
      if (row.pc !== jobs.installId) return;
      try {
        const status = scheduleClaim(jobs, attempts, save, log, effect, run);
        if (status) held.push(status);
      } catch (cause) {
        noted(cause, `Inspecting saved follow-up ${effect}`);
        held.push({ id: save.saveId, effect, cause });
      }
    }
    scheduleResponses(jobs, dealId, work.responses, schedule);
    if (work.reports) {
      schedule('reports', async () => {
        await jobs.reports(dealId);
        return { kind: 'applied' };
      });
    }
    return held;
  };
}

function scheduleHeldSession(jobs: Jobs, run: () => Promise<FollowUpOutcome>) {
  if (jobs.ready()) jobs.later(run);
}

function scheduleResponses(
  jobs: Jobs, dealId: string, responses: CheckCompletionJobs['responses'],
  schedule: (effect: string, run: () => Promise<FollowUpOutcome>) => void,
) {
  if (!responses) return;
  schedule('responses', () => jobs.responses(dealId, responses === true ? undefined : responses));
}

function scheduleClaim(
  jobs: Jobs, attempts: { active: Set<string>; done: Set<string> }, save: SealedSave, log: SharedFirstStream,
  effect: string, run: () => Promise<FollowUpOutcome>,
): EffectEvidence | undefined {
  const key = JSON.stringify([save.saveId, effect]);
  const { active, done } = attempts;
  if (active.has(key) || done.has(key)) return;
  const status = log.effectStatus(save.saveId, effect);
  // As with conversation follow-ups, only exact done receipts are permanent.
  if (status.kind === 'done') done.add(key);
  if (status.kind === 'held') return { id: save.saveId, effect, cause: status.cause };
  if (status.kind === 'ready' && !status.cause) {
    active.add(key);
    jobs.later(() => log.dispatchEffect(save.saveId, effect, run, jobs.ready).finally(() => active.delete(key)));
  }
}
