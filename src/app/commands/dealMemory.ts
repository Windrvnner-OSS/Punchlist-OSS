/** Party and deal-memory commands: a topic is edited as text, party lines addressed by number (#1739). */
import { z } from 'zod';
import {
  appendMemoryLine, isPartyBullet, memoryLines, memoryText, PARTIES_TOPIC, partyFormatProblem, partyRoles,
} from '../../domain/dealMemory';
import { DealId, type Deal } from '../../domain/model';
import { namesMatch } from '../../domain/names';
import { fail, invalid, notFound } from '../../domain/result';
import type { MemoryChange } from '../../ports';
import { define, type PlanCtx } from '../command';
import type { State } from '../state';
import { EditDeal } from './deals';

const dealId = DealId.describe('The deal whose memory changes');
export const memoryChangesInput = z.array(z.object({
  topic: z.string().min(1).describe('The changed memory topic'),
  text: z.string().nullable().describe('The full topic text or null when deleted'),
})).describe('Changes to the deal memory topics');
const line = z.number().int().positive().describe('The line number shown by memory parties');
const oneLine = z.string().regex(/^[^\r\n]*$/, 'Enter a single line');
const party = z.object({
  role: oneLine.refine((role) => !!role.trim(), 'Enter a role').describe('The party role'),
  name: oneLine.refine((name) => !!name.trim(), 'Enter a name').describe('The party name'),
  note: oneLine.optional().describe('A note about the party'),
});
type Party = z.infer<typeof party>;
const validateParty = (input: Party, ctx: z.RefinementCtx) => {
  const problem = partyFormatProblem(input);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
};

export function partyLine({ role, name, note }: Party): string {
  return `- ${role}: ${name}${note ? ` — ${note}` : ''}`;
}

type PartyFields = Partial<Pick<Deal, 'counterparty' | 'target'>>;

/** A party named Counterparty or Target fills that field while it is empty (#1739). */
export function headerFill(deal: Deal, { role, name }: Party): PartyFields {
  const holds = (wanted: string) => partyRoles(role).some((one) => namesMatch(one, wanted));
  const fields: PartyFields = {};
  if (deal.counterparty === '' && holds('Counterparty')) fields.counterparty = name;
  if (deal.target === '' && holds('Target')) fields.target = name;
  return fields;
}

export function replaceTopic(old: Deal['memory'], topic: string, text: string): Deal['memory'] {
  const memory = [...old];
  const index = memory.findIndex((entry) => entry.topic === topic);
  if (index < 0) memory.push({ topic, text });
  else memory[index] = { topic, text };
  return memory;
}

/** Apply an agent's changed files to the topics present at write time (#1739). */
export function applyMemoryChanges(before: Deal['memory'], changes: MemoryChange[]): Deal['memory'] {
  let memory = before;
  for (const { topic, text } of changes) {
    memory = text === null
      ? memory.filter((entry) => entry.topic !== topic)
      : replaceTopic(memory, topic, text);
  }
  return memory;
}

export const ApplyAgentMemory = define({
  name: 'ApplyAgentMemory',
  description: 'Apply an agent’s changed topics to the current deal memory',
  confirms: false,
  input: z.object({ dealId, changes: memoryChangesInput }),
  targets: (_state, input) => [input.dealId],
  plan(state, { dealId, changes }, ctx) {
    const deal = state.deals[dealId];
    if (!deal) return fail(notFound('Deal not found', dealId));
    return EditDeal.plan(state, { dealId, memory: applyMemoryChanges(deal.memory, changes) }, ctx);
  },
});

function writeTopic(state: State, deal: Deal, ctx: PlanCtx, topic: string, text: string, fields?: PartyFields) {
  const memory = replaceTopic(deal.memory, topic, text);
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
    return writeTopic(state, deal, ctx, input.topic, input.text);
  },
});

export const AddParties = define({
  name: 'AddParties',
  description: 'Append a party line to deal memory',
  confirms: false,
  input: party.extend({ dealId }).superRefine(validateParty),
  targets: (_state, input) => [input.dealId],
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return fail(notFound('Deal not found', input.dealId));
    const old = memoryText(deal, PARTIES_TOPIC);
    const text = appendMemoryLine(old, partyLine(input));
    return writeTopic(state, deal, ctx, PARTIES_TOPIC, text, headerFill(deal, input));
  },
});

/** The party bullet at a line number, or undefined when that line is not one (#1739). */
export function partyBulletAt(deal: Deal, line: number): string | undefined {
  // memoryLines alternates each line with its line ending, so line N sits at 2N-2
  const bullet = memoryLines(memoryText(deal, PARTIES_TOPIC))[(line - 1) * 2];
  return bullet && isPartyBullet(bullet) ? bullet : undefined;
}

function changeLine(state: State, input: { dealId: string; line: number }, ctx: PlanCtx, replacement?: Party) {
  const deal = state.deals[input.dealId];
  if (!deal) return fail(notFound('Deal not found', input.dealId));
  const parts = memoryLines(memoryText(deal, PARTIES_TOPIC));
  const index = (input.line - 1) * 2;
  if (!partyBulletAt(deal, input.line)) {
    return fail(invalid('That line is not a party bullet. Read memory parties for the line numbers.'));
  }
  if (replacement) parts[index] = partyLine(replacement);
  else parts.splice(index, 2);
  const fill = replacement ? headerFill(deal, replacement) : undefined;
  return writeTopic(state, deal, ctx, PARTIES_TOPIC, parts.join(''), fill);
}

export const EditParties = define({
  name: 'EditParties',
  description: 'Replace a party at its line number',
  confirms: false,
  input: party.extend({ dealId, line }).superRefine(validateParty),
  targets: (_state, input) => [input.dealId],
  plan: (state, input, ctx) => changeLine(state, input, ctx, input),
});

export const RemoveParties = define({
  name: 'RemoveParties',
  description: 'Remove a party at its line number',
  // The host asks for approval first: a removal is a delete (#1739).
  confirms: true,
  input: z.object({ dealId, line }),
  targets: (_state, input) => [input.dealId],
  plan: (state, input, ctx) => changeLine(state, input, ctx),
});
