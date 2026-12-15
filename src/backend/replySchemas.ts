/**
 * The reply schemas of the app's JSON asks, sent in each provider's structured-output field (replySchema.ts). Each
 * sits beside the prose shape its prompt names, and states the same fields. A field the prompt allows to be missing is
 * written nullable, as OpenAI's Structured Outputs guide says to ("all fields must be required": emulate an optional
 * field with a union with null); a reader takes null as the field being absent. Every object is closed and lists all
 * its properties as required, which OpenAI strict mode takes as written.
 */
import type { ReplySchema } from './replySchema';

const strings = { type: 'array', items: { type: 'string' } };

/** `{"question": "<an id above>" | "none"}` (suggestPrompt, fencedPrompts.ts) */
export const SUGGEST_QUESTION_SCHEMA: ReplySchema = {
  type: 'object', properties: { question: { type: 'string' } }, required: ['question'], additionalProperties: false,
};

/** `{"affected": ["<finding id> <question id>"]}` (findingResponsesPrompt, fencedPrompts.ts) */
export const AFFECTED_SCHEMA: ReplySchema = {
  type: 'object', properties: { affected: strings }, required: ['affected'], additionalProperties: false,
};

/** `{"paragraphs": ["…", "…"]}` (the memo summary, the brief and the deal brief prompts) */
export const PARAGRAPHS_SCHEMA: ReplySchema = {
  type: 'object', properties: { paragraphs: strings }, required: ['paragraphs'], additionalProperties: false,
};
