import { z } from 'zod';
import { DealId, Source, type Deal } from '../../domain/model';
import { fail, failureParts, failureText, notFound, ok, type Result } from '../../domain/result';
import type { KeyInformationResult, Services } from '../../ports';
import { define, type Plan, type PlanCtx } from '../command';
import { recordFailure } from '../failureLog';
import { settled } from '../settled';
import type { State } from '../state';
import { EditDeal } from './deals';
import { applyMemoryChanges, memoryChangesInput } from './dealMemory';
import { keyInformationMemory } from './keyInformationMemory';
import { cutByStop } from '../../backend/stopped';

export const lookupTarget = z.object({ dealId: DealId.describe('The deal whose key information to look up') });

const lookupReply = z.object({
  sent: z.number().int().nonnegative().describe('How many documents were sent to the model'),
  parties: z.array(z.object({
    role: z.string().describe('The party’s role in the deal'),
    name: z.string().describe('The party’s name'),
    sources: z.array(Source).describe('The documents and quotes the party was found in'),
    reason: z.string().optional().describe('Why the party was kept or left out'),
  })).describe('The deal parties the lookup found'),
  changes: memoryChangesInput,
  notes: z.array(z.string()).describe('Notes from the lookup'),
});

const appliedInput = lookupTarget.extend({
  previousLookupAt: z.string().describe('The lookup marker seen before starting this read'),
  outcome: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true).describe('The lookup succeeded'), value: lookupReply.describe('The lookup reply') }),
    z.object({
      ok: z.literal(false).describe('The lookup failed'),
      error: z.object({
        message: z.string().describe('Why the lookup failed'),
        cause: z.string().optional().describe('The underlying lookup diagnostic'),
        agentMemory: z.object({
          memory: memoryChangesInput.optional(),
          memoryNotes: z.array(z.string()).optional().describe('Notes from writing deal memory'),
        }).optional().describe('Memory changes accepted before the failure'),
      }).describe('The failure'),
    }),
  ]).describe('The lookup reply or the reason it failed'),
});

/** A lookup that a stop ended: not a provider failure, so it is neither logged nor written (#2009). */
const STOPPED = Symbol('stopped');

async function readKeyInformation(
  services: Services, dealId: string, memory: Deal['memory'],
): Promise<Result<KeyInformationResult> | typeof STOPPED> {
  const { ai } = services;
  const result = await settled(() => ai.keyInformation?.({ dealId, memory })
    ?? Promise.resolve(fail({ kind: 'failed', message: 'Key information lookup is unavailable' })));
  if (result.ok) return result;
  if (cutByStop(result)) return STOPPED;
  const error = { ...result.error, ...failureParts(result.error) };
  const cause = failureText(error);
  recordFailure(services.failures, { at: services.clock.now(), what: 'key information', id: dealId, cause });
  return fail(error);
}

function currentDeal(deal: Deal) {
  return { kind: 'deal' as const, id: deal.id, rev: deal.rev };
}

const noWrite = (): Result<Plan> => ok({ upserts: [], audit: [], expects: [] });

export const RequestKeyInformation = define({
  name: 'RequestKeyInformation',
  description: 'Start reading the indexed documents for the deal’s key information',
  confirms: false,
  input: lookupTarget,
  targets: (_state, input) => [input.dealId],
  plan(state, { dealId }) {
    const deal = Object.hasOwn(state.deals, dealId) ? state.deals[dealId] : undefined;
    if (!deal) return fail(notFound('Deal not found', dealId));
    return ok({
      dealId,
      // The read itself takes no revision. The reply is applied against the current deal.
      expects: [],
      upserts: [],
      audit: [],
      effect: async (services) => {
        const outcome = await readKeyInformation(services, dealId, deal.memory);
        // #2009: a lookup the host's stop ended writes nothing: it stays due and is asked again
        if (outcome === STOPPED) return null;
        return { command: ApplyKeyInformation.name, input: { dealId, previousLookupAt: deal.keyInfoAt, outcome } };
      },
    });
  },
});

type LookupOutcome = z.output<typeof appliedInput>['outcome'];
type LookupFailure = Extract<LookupOutcome, { ok: false }>['error'];

function applyFailedRead(state: State, deal: Deal, error: LookupFailure, ctx: PlanCtx): Result<Plan> {
  const dealId = deal.id;
  const memory = applyMemoryChanges(deal.memory, error.agentMemory?.memory ?? []);
  const edited = EditDeal.plan(state, { dealId, memory }, ctx);
  if (!edited.ok) return edited;
  const message = failureText(error);
  if (deal.keyInfoError === message && !edited.value.upserts.length) return noWrite();
  return ok({
    ...edited.value,
    dealId,
    expects: [currentDeal(deal)],
    upserts: [{
      kind: 'deal', record: { ...deal, memory, keyInfoError: message, updatedAt: ctx.at },
      expectedRev: deal.rev,
    }],
  });
}

function applyRead(state: State, deal: Deal, outcome: LookupOutcome, ctx: PlanCtx): Result<Plan> {
  const { id: dealId } = deal;
  if (!outcome.ok) return applyFailedRead(state, deal, outcome.error, ctx);
  if (!outcome.value.sent) return noWrite();
  const { error, ...fields } = keyInformationMemory(deal, outcome.value);
  const edited = EditDeal.plan(state, { dealId, ...fields }, ctx);
  if (!edited.ok) return edited;
  const unchanged = deal.keyInfoError === error && !edited.value.upserts.length;
  if (deal.keyInfoAt && unchanged) return noWrite();
  return ok({
    ...edited.value,
    expects: [currentDeal(deal)],
    upserts: [{
      kind: 'deal',
      record: { ...deal, ...fields, keyInfoAt: ctx.at,
        keyInfoError: error, updatedAt: ctx.at },
      expectedRev: deal.rev,
    }],
  });
}

export const ApplyKeyInformation = define({
  name: 'ApplyKeyInformation',
  description: 'Add sourced parties and update topics in the current deal memory',
  confirms: false,
  input: appliedInput,
  // #1739: The lookup's topic changes apply to the memory as it stands when its reply is written.
  replanEffect: true,
  targets: (_state, input) => [input.dealId],
  plan(state, { dealId, outcome, previousLookupAt }, ctx) {
    const deal = Object.hasOwn(state.deals, dealId) ? state.deals[dealId] : undefined;
    if (!deal) return fail(notFound('Deal not found', dealId));
    if (deal.keyInfoAt !== previousLookupAt) return noWrite();
    return applyRead(state, deal, outcome, ctx);
  },
});
