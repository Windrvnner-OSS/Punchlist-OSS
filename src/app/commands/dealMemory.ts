/** Party and deal-memory commands: a topic is edited as text, party lines addressed by number (#1739). */
import { z } from 'zod';
import { appendMemoryLine, memoryLines, memoryText, PARTIES_TOPIC } from '../../domain/dealMemory';
import { DealId, type Deal } from '../../domain/model';
import { namesMatch } from '../../domain/names';
import { fail, invalid, notFound } from '../../domain/result';
import { define, type PlanCtx } from '../command';
import type { State } from '../state';
import { EditDeal } from './deals';

const dealId = DealId.describe('The deal whose memory changes');
const line = z.number().int().positive().describe('The line number shown by memory parties');
const oneLine = z.string().regex(/^[^\r\n]*$/, 'Enter a single line');
const party = z.object({
  role: oneLine.refine((role) => !!role.trim(), 'Enter a role').describe('The party role'),
  name: oneLine.refine((name) => !!name.trim(), 'Enter a name').describe('The party name'),
  note: oneLine.optional().describe('A note about the party'),
});
type Party = z.infer<typeof party>;

function partyLine({ role, name, note }: Party): string {
  return `- ${role}: ${name}${note ? ` — ${note}` : ''}`;
}

type PartyFields = Partial<Pick<Deal, 'counterparty' | 'target'>>;

/** A party named Counterparty or Target fills that field while it is empty (#1739). */
function headerFill(deal: Deal, { role, name }: Party): PartyFields {
  if (deal.counterparty === '' && namesMatch(role, 'Counterparty')) return { counterparty: name };
  if (deal.target === '' && namesMatch(role, 'Target')) return { target: name };
  return {};
}

function replaceTopic(
  state: State, deal: Deal, ctx: PlanCtx, topic: string, text: string,
  fields?: PartyFields,
) {
  const memory = [...deal.memory];
  const index = memory.findIndex((entry) => entry.topic === topic);
  if (index < 0) memory.push({ topic, text });
  else memory[index] = { topic, text };
  return EditDeal.plan(state, { dealId: deal.id, memory, ...fields }, ctx);
}

export const EditMemory = define({
  name: 'EditMemory',
  description: 'Replace the full text of a deal memory topic',
  confirms: false,
  input: z.object({
    dealId,
    topic: z.string().min(1).describe('The memory topic'),
    text: z.string().describe('The full topic text'),
  }),
  targets: (_state, input) => [input.dealId],
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return fail(notFound('Deal not found', input.dealId));
    return replaceTopic(state, deal, ctx, input.topic, input.text);
  },
});

export const AddParties = define({
  name: 'AddParties',
  description: 'Append a party line to deal memory',
  confirms: false,
  input: party.extend({ dealId }),
  targets: (_state, input) => [input.dealId],
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return fail(notFound('Deal not found', input.dealId));
    const old = memoryText(deal, PARTIES_TOPIC);
    const text = appendMemoryLine(old, partyLine(input));
    return replaceTopic(state, deal, ctx, PARTIES_TOPIC, text, headerFill(deal, input));
  },
});

function changeLine(state: State, input: { dealId: string; line: number }, ctx: PlanCtx, replacement?: Party) {
  const deal = state.deals[input.dealId];
  if (!deal) return fail(notFound('Deal not found', input.dealId));
  const parts = memoryLines(memoryText(deal, PARTIES_TOPIC));
  // memoryLines alternates each line with its line ending, so line N sits at 2N-2
  const index = (input.line - 1) * 2;
  if (!parts[index]?.startsWith('- ')) {
    return fail(invalid('That line is not a party bullet. Read memory parties for the line numbers.'));
  }
  if (replacement) parts[index] = partyLine(replacement);
  else parts.splice(index, 2);
  const fill = replacement ? headerFill(deal, replacement) : undefined;
  return replaceTopic(state, deal, ctx, PARTIES_TOPIC, parts.join(''), fill);
}

export const EditParties = define({
  name: 'EditParties',
  description: 'Replace a party at its line number',
  confirms: false,
  input: party.extend({ dealId, line }),
  targets: (_state, input) => [input.dealId],
  plan: (state, input, ctx) => changeLine(state, input, ctx, input),
});

export const RemoveParties = define({
  name: 'RemoveParties',
  description: 'Remove a party at its line number',
  confirms: false,
  input: z.object({ dealId, line }),
  targets: (_state, input) => [input.dealId],
  plan: (state, input, ctx) => changeLine(state, input, ctx),
});
