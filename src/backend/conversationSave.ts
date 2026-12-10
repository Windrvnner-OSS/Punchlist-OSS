import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chained } from '../domain/errors';
import { samePerson } from '../domain/names';
import { decodeSuggested } from '../domain/suggested';
import { noted } from '../ports/errorNotes';
import type { ConversationEvent, KeptMessage } from '../ports/conversations';
import { validConversationOrder } from './journalOrder';
import { sealSave, type SealedSave } from './sealedSave';
import type { SuggestionLine } from './conversationLogSuggestions';

export type LineHeader = { key: string; event: ConversationEvent; order: number; at: string };
export type MessageLine = LineHeader & { message: KeptMessage; replaces?: ConversationEvent };
export type Line = MessageLine | SuggestionLine;
type Payload = Pick<MessageLine, 'message' | 'replaces'> | Pick<SuggestionLine, 's' | 'copy'>;
const FollowUp = z.object({
  install: z.string(),
  dealId: z.string(),
  taken: z.array(z.string()),
  suggestions: z.array(z.object({ id: z.string(), text: z.string() })),
});
type FollowUp = z.infer<typeof FollowUp>;
const Event = z.object({ id: z.string(), digest: z.string().regex(/^[a-f0-9]{64}$/) });
const Replacement = Event.optional();
const ContextEvents = z.array(Event).optional();
const Message = z.looseObject({
  id: z.string(), role: z.enum(['me', 'ai']), state: z.enum(['done', 'failed', 'pending']),
  text: z.string(), at: z.string(),
});
const Fact = z.union([
  z.object({ message: Message, replaces: z.unknown().optional() }),
  z.object({ s: z.unknown(), copy: z.literal(true).optional() }),
]);
const Batch = z.object({ by: z.string(), at: z.string(), rows: z.array(Fact), followUp: FollowUp.optional() });

export function sealConversation(
  by: string, key: string, at: string, rows: Payload[], order: number, followUp?: FollowUp,
): SealedSave {
  if (!validConversationOrder(order + rows.length - 1)) throw new Error('Conversation counter exhausted');
  return sealSave('conversation', key, randomUUID(), rows.map((_, index) => order + index),
    Buffer.from(JSON.stringify({ by, at, rows, followUp })));
}

export function readConversation(save: SealedSave) {
  const payload = save.bytes.subarray(4 + save.bytes.readUInt32BE());
  try {
    const batch = Batch.parse(JSON.parse(payload.toString('utf8')));
    if (batch.rows.length !== save.events.length) throw new Error('Conversation event count does not match');
    return batch;
  } catch (error) {
    throw chained(`Reading conversation save ${save.saveId}`, error);
  }
}

function readMetadata<Value>(
  schema: z.ZodType<Value>, value: unknown, label: string, onInvalid: (error: Error) => void,
) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) onInvalid(chained(label, parsed.error));
  return parsed.data;
}

function readLine(
  save: SealedSave, batch: ReturnType<typeof readConversation>, ordinal: number, onInvalid: (error: Error) => void,
): Line | null {
  const { id, order } = save.events[ordinal];
  const event = { id, digest: save.sealedDigest };
  const header = { event, order, key: save.scope, at: batch.at };
  const row = batch.rows[ordinal];
  if ('message' in row) {
    const replaces = readMetadata(Replacement, row.replaces, `Reading conversation replacement in ${id}`, onInvalid);
    const { event: _event, replaces: _replaces, contextEvents, ...message } = row.message;
    const context = readMetadata(ContextEvents, contextEvents, `Reading conversation context in ${id}`, onInvalid);
    return {
      ...header, message: context ? { ...message, contextEvents: context } : message,
      ...(replaces ? { replaces } : {}),
    };
  }
  const s = decodeSuggested(row.s);
  return s ? { ...header, s, copy: row.copy } : null;
}

export function conversationRows(
  save: SealedSave, person: string, onInvalid = (error: Error) => noted(error, 'reading conversation history'),
): Line[] {
  if (save.kind !== 'conversation') return [];
  const batch = readConversation(save);
  if (!samePerson(batch.by, person)) return [];
  return batch.rows.flatMap((_, ordinal) => {
    const line = readLine(save, batch, ordinal, onInvalid);
    if (!line) onInvalid(new Error(`Invalid suggestion fact in conversation event ${save.events[ordinal].id}`));
    return line ? [line] : [];
  });
}
