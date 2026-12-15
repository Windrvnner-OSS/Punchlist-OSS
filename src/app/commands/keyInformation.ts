import { z } from 'zod';
import { DealId, Source, type Deal } from '../../domain/model';
import { fail, notFound, ok, type Result } from '../../domain/result';
import type { KeyInformationResult, Services, ShownSection } from '../../ports';
import { define, type Plan, type PlanCtx } from '../command';
import { recordFailure } from '../failureLog';
import { settled } from '../settled';
import type { State } from '../state';
import { EditDeal } from './deals';
import { keyInformationMemory, shownDetails } from './keyInformationMemory';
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
  operations: z.array(z.discriminatedUnion('action', [
    z.object({
      action: z.literal('add').describe('Add a new section'),
      heading: z.string().describe('The new section heading'),
      text: z.string().describe('The new section text'),
    }),
    z.object({
      action: z.literal('replace').describe('Replace the text of a section'),
      heading: z.string().describe('The heading of the section to change'),
      handle: z.string().describe('The handle the lookup was shown for the section'),
      shown: z.string().optional().describe('The text the section had when the lookup read it'),
      text: z.string().describe('The new section text'),
    }),
    z.object({
      action: z.literal('rename').describe('Rename a section'),
      heading: z.string().describe('The heading of the section to rename'),
      handle: z.string().describe('The handle the lookup was shown for the section'),
      shown: z.string().optional().describe('The text the section had when the lookup read it'),
      newHeading: z.string().describe('The new heading'),
    }),
    z.object({
      action: z.literal('remove').describe('Remove a section'),
      heading: z.string().describe('The heading of the section to remove'),
      handle: z.string().describe('The handle the lookup was shown for the section'),
      shown: z.string().optional().describe('The text the section had when the lookup read it'),
    }),
  ])).describe('The changes to the deal details sections, each naming the section and the text it was read as'),
  refused: z.array(z.string()).optional().describe('Operations of the reply that could not be mapped to a section'),
});

const appliedInput = lookupTarget.extend({
  previousLookupAt: z.string().describe('The lookup marker seen before starting this read'),
  outcome: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true).describe('The lookup succeeded'), value: lookupReply.describe('The lookup reply') }),
    z.object({
      ok: z.literal(false).describe('The lookup failed'),
      error: z.object({ message: z.string().describe('Why the lookup failed') }).describe('The failure'),
    }),
  ]).describe('The lookup reply or the reason it failed'),
});

/** A lookup that a stop ended: not a provider failure, so it is neither logged nor written (#2009). */
const STOPPED = Symbol('stopped');

async function readKeyInformation(
  services: Services, dealId: string, shown: ShownSection[],
): Promise<Result<KeyInformationResult> | typeof STOPPED> {
  const { ai } = services;
  const result = await settled(() => ai.keyInformation?.({ dealId, shown })
    ?? Promise.resolve(fail({ kind: 'failed', message: 'Key information lookup is unavailable' })));
  if (result.ok) return result;
  if (cutByStop(result)) return STOPPED;
  const { error } = result;
  const message = 'cause' in error && error.cause ? `${error.message} (${error.cause})` : error.message;
  recordFailure(services.failures, { at: services.clock.now(), what: 'key information', id: dealId, cause: message });
  return fail({ ...error, message });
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
    const shown = shownDetails(deal);
    return ok({
      dealId,
      // The read itself takes no revision. The reply is applied against the current deal.
      expects: [],
      upserts: [],
      audit: [],
      effect: async (services) => {
        const outcome = await readKeyInformation(services, dealId, shown);
        // #2009: a lookup the host's stop ended writes nothing: it stays due and is asked again
        if (outcome === STOPPED) return null;
        return { command: ApplyKeyInformation.name, input: { dealId, previousLookupAt: deal.keyInfoAt, outcome } };
      },
    });
  },
});

function applyRead(
  state: State, deal: Deal, outcome: z.output<typeof appliedInput>['outcome'], ctx: PlanCtx,
): Result<Plan> {
  const { id: dealId } = deal;
  if (!outcome.ok) {
    // biome-ignore lint/plugin: render-error allowance, area PR 10
    if (deal.keyInfoError === outcome.error.message) return noWrite();
    return ok({
      dealId,
      expects: [currentDeal(deal)],
      // biome-ignore lint/plugin: render-error allowance, area PR 10
      upserts: [{ kind: 'deal', record: { ...deal, keyInfoError: outcome.error.message, updatedAt: ctx.at },
        expectedRev: deal.rev }],
      audit: [],
    });
  }
  if (!outcome.value.sent) return noWrite();
  const { error, detailsRefused, ...fields } = keyInformationMemory(deal, outcome.value);
  const edited = EditDeal.plan(state, { dealId, ...fields }, ctx);
  if (!edited.ok) return edited;
  // Refusals are kept as the lookup's status, so a repeat with the same refusals changes nothing.
  const unchanged = deal.keyInfoError === error && !edited.value.upserts.length;
  if ((deal.keyInfoAt || detailsRefused) && unchanged) return noWrite();
  return ok({
    ...edited.value,
    expects: [currentDeal(deal)],
    upserts: [{
      kind: 'deal',
      record: { ...deal, ...fields, keyInfoAt: detailsRefused ? deal.keyInfoAt : ctx.at,
        keyInfoError: error, updatedAt: ctx.at },
      expectedRev: deal.rev,
    }],
  });
}

export const ApplyKeyInformation = define({
  name: 'ApplyKeyInformation',
  description: 'Add sourced parties and update the details sections in the current deal memory',
  confirms: false,
  input: appliedInput,
  // #1739: The lookup's operations apply to the memory as it stands when its reply is written.
  replanEffect: true,
  targets: (_state, input) => [input.dealId],
  plan(state, { dealId, outcome, previousLookupAt }, ctx) {
    const deal = Object.hasOwn(state.deals, dealId) ? state.deals[dealId] : undefined;
    if (!deal) return fail(notFound('Deal not found', dealId));
    if (deal.keyInfoAt !== previousLookupAt) return noWrite();
    return applyRead(state, deal, outcome, ctx);
  },
});
