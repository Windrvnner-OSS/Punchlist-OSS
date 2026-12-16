import { readToolSpec, WORKBOOK_READ_HELP } from './agentWorkbookRead';
/**
 * What the chat agent (agent.ts) tells the models: its tools, as the JSON blocks of a reply (`inlineTools`) or as the
 * service's own function tools (`NATIVE_TOOLS` and `toolSpecs`), the prompts for a search and for a folder batch, and
 * the small text helpers its messages to the main session share.
 */
import { UNIT_RULE, UNIT_SCHEMA, UNIT_SHAPE } from './citationUnits';
import { asData } from './documentData';
import type { AgentKit, Sent } from './agentKit';
import type { AgentRun } from './agentRun';
import type { ToolSpec } from './service';
import { oneLine } from '../domain/whitespace';
import {
  INLINE_MEMORY_TOOL, INLINE_MEMORY_VIEW, MEMORY_INSTRUCTIONS, VIEW_MEMORY_INSTRUCTIONS,
  memoryToolSpec, viewMemoryToolSpec,
} from './memoryTool';

type ChatMemory = boolean | 'view';
export const chatMemoryInstructions = (memory: ChatMemory) =>
  memory === 'view' ? VIEW_MEMORY_INSTRUCTIONS : MEMORY_INSTRUCTIONS;

/** a text cut to at most `max` characters, ending in "…" when it was cut */
export const shorten = (text: string, max: number) =>
  (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
/** a text as the agent's steps and messages quote it: on one line, in quotation marks, whole */
export const quoted = (text: string) => `“${oneLine(text)}”`;
/** a noun for a count: `many` when the count is not one */
export const noun = (count: number, one: string, many = `${one}s`) => (count === 1 ? one : many);

/** Tell the model when some document journal lines could not be read (#2108). */
export function journalNotice(deals: readonly string[], kit: Pick<AgentKit, 'rejectedJournalLines'>): string {
  const count = [...new Set(deals)].reduce(
    (total, dealId) => total + (kit.rejectedJournalLines?.(dealId) ?? 0), 0,
  );
  return count ? `${count} document journal ${noun(count, 'line')} could not be read.\n\n` : '';
}

/**
 * How the chat prompt and the check prompt both end (#2275): the journal notice, the documents opened so far, what was
 * given with this message (when the loop says so), what the run has done and noted, and the turn line.
 */
export function promptTail(
  run: Pick<AgentRun, 'question' | 'kit' | 'notes' | 'shown' | 'readHeading'>,
  parts: { docLine: (sent: Sent) => string; listing: string; showListing: boolean; research: string; turnLine: string },
): string {
  const shown = run.shown();
  return [
    journalNotice(run.question.deals, run.kit),
    shown.length ? `Documents opened so far (cite them by id):\n${shown.map(parts.docLine).join('\n')}\n\n` : '',
    parts.showListing ? `${run.readHeading()}${parts.listing}\n\n` : '',
    parts.research ? `What you have done so far:\n${parts.research}` : '',
    run.notes ? `\n\nYour notes so far:\n${asData(run.notes)}` : '',
    `\n\n${parts.turnLine}`,
  ].join('');
}

const ROLE = 'You are researching a question about a deal from its data room, its findings and its Q&A '
  + 'log. You work in turns.';
const ONE_OBJECT_RULE = 'Reply with one JSON object and nothing else.';
export const DOCUMENT_JSON_RULE = `Answer only from the documents you are given. ${ONE_OBJECT_RULE}`;
/**
 * The rules of a tool loop's system prompt: a turn may send a list of calls (or native calls), so the one-object
 * sentence is left to the tool text, which says how a turn is answered.
 */
export const toolLoopRules = (rules: string): string => rules.replace(` ${ONE_OBJECT_RULE}`, '');
export const DOCUMENT_CITATION_RULE = 'Never cite a document you were not given.';
const CITE_RULE = 'Cite only documents listed under "Documents opened so far", by their ids. '
  + 'Name a question of the Q&A log only as "response <id>", with the id its row is shown by. '
  + 'Each source names its document, page or cell, and a verbatim quote.';
const SEARCH_HELP = 'Use search when you need evidence from the deal. Describe what you want to find. '
  + 'A helper reads a page of ranked documents and returns passages with document and page. '
  + '"findings" and "qa" search the deal’s findings and its questions and responses; "chat" searches the earlier '
  + 'messages of this conversation, which are not all shown to you. '
  + 'Use read for a known document id or path. Try different wording when a search finds nothing useful. '
  + 'Results come a page at a time: give "page" for the next one.';
/** what a search can be of; "chat" is the conversation's own earlier messages, and is never part of "all" */
const SEARCH_TARGETS = ['documents', 'findings', 'qa', 'chat', 'all'];
const readHelp = (width: number, workbooks: boolean) =>
  `Have up to ${width} documents attached to your next turn, by id or by path, so `
  + 'that you can look through them yourself. Do this when the passages a search returned are not enough to answer.'
  + (workbooks ? WORKBOOK_READ_HELP : '');
const FOLDER_WHEN = 'Have every document in a folder read, the most important first, when you are asked to read or '
  + 'review a folder, or when the answer needs all of a folder rather than a few documents from it.';
const FOLDER_NAMED = 'Name the folder as it is named in the data room, or as the question names it.';
const BRIEF_HELP = 'Have the deal\'s open findings summed up in two short paragraphs: what matters most and why. '
  + 'Use it when you are asked to catch up on a deal or for an overview of where it stands. Ask for any page.';
const ADD_HELP = 'Add the questions the person pasted into this conversation to this deal\'s Q&A log. Pass them as '
  + '"questions", a list of texts, each copied exactly as the person wrote it, with the same spelling, spacing, '
  + 'punctuation and numbering: a text you changed is refused. Send about a hundred at a time until every question of '
  + 'the paste has been sent. The result says what was taken and how much of the paste is not yet in any question. '
  + 'The questions are added when you answer: say how many you took.';
const OFFER_HELP = 'When the person asks to open a page of a deal, to add all unresolved items to '
  + 'the Q&A log, or to log a question, answer briefly and include that action as an offer with your '
  + 'answer. Nothing runs until the person requests it. For "log question", draft the question in "question". '
  + 'For "open page", name the deal by its exact name, or leave it out for this conversation\'s deal.';
const FOLDER_RESULT = 'You get what each batch of its documents says, with document and page. A large folder is read '
  + 'only once the person has agreed: you are told when to ask them, and then';

/** the tools as JSON blocks in the reply (`inline`): the system prompt of every turn */
export const inlineTools = (
  width: number, adding = false, idsOnly = false, workbooks = true, memory: ChatMemory = false,
) => [
  `${ROLE} Each turn, reply with JSON and nothing else: one of these objects, or a list of the tool calls below, `
    + 'which all run together. Send the answer on its own.',
  `{"tool": "search", "what": ${SEARCH_TARGETS.map((what) => `"${what}"`).join(' | ')}, `
    + '"query": "what you want to find", "page": 1, "notes": "what you have learned so far, with document and page"}',
  `  ${SEARCH_HELP}`,
  '{"tool": "read", "docs": ["a document\'s id", "or its path"], "notes": "…"}',
  `  ${readHelp(width, workbooks)}`,
  '{"tool": "folder", "folder": "Permits", "lookFor": "what to look for in it", "notes": "…"}',
  `  ${FOLDER_WHEN} ${FOLDER_NAMED} ${FOLDER_RESULT} add "all": true once they have.`,
  '{"tool": "brief", "page": 1, "notes": "…"}',
  `  ${BRIEF_HELP}`,
  ...(adding ? [
    '{"tool": "add_questions", "questions": ["a question, exactly as the person wrote it"], "notes": "…"}',
    `  ${ADD_HELP}`,
  ] : []),
  ...(memory ? [memory === 'view' ? INLINE_MEMORY_VIEW : INLINE_MEMORY_TOOL, chatMemoryInstructions(memory)] : []),
  `{"text": ${idsOnly ? '"the requested ids"' : UNIT_SHAPE}, `
    + '"sources": [{"doc": "its id", "page": 12, "quote": "a few words from that '
    + 'page"}], "offer": {"action": "open page" | "add unresolved" | "log question", "deal": "…", '
    + '"page": "overview" | "findings" | "checklist" | "qa", "question": "…"}}',
  `  Your answer, once you have what you need. ${CITE_RULE} ${idsOnly ? '' : UNIT_RULE}`
    + ` "offer" is optional. ${OFFER_HELP}`,
  '"notes" carry what you have learned from one turn to the next: only your notes and the results listed below are '
    + 'kept. Give notes once a turn, on any call.',
].join('\n');

function toolNames(adding: boolean, memory: ChatMemory): string[] {
  const names = ['search', 'read', 'folder', 'brief'];
  if (adding) names.push('add_questions');
  if (memory) names.push(memoryToolSpec.name);
  return names;
}

/** Name the tools the model can use when it asks for an unavailable tool. */
export function unknownChatTool(tool: string, adding: boolean, memory: ChatMemory): string {
  const quoted = toolNames(adding, memory).map((name) => `"${name}"`);
  return `There is no tool:\n${asData(tool)}\nUse ${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}, or answer.`;
}

/** the same tools, called natively (`native`): the model calls one or more each turn */
export const nativeTools = (adding = false, idsOnly = false, memory: ChatMemory = false) => [
  `${ROLE} Each turn, call one or more tools: ${toolNames(adding, memory).join(', ')} or answer. `
    + 'Calls in one turn run together. Call answer on its own, once you have what you need.',
  ...(memory ? [chatMemoryInstructions(memory)] : []),
  idsOnly ? 'Put the requested ids in the "text" of your answer.' : `${CITE_RULE} ${UNIT_RULE}`,
  '"notes" carry what you have learned from one turn to the next. Give notes once a turn, on any call.',
].join('\n');

/** schema pieces both loops' tools share (#2275): the notes field, a text field and a cited source */
export const notes = { type: 'string', description: 'What you have learned so far, with document and page.' };
export const text = (description: string) => ({ type: 'string', description });
export const sourceShape = (docDescription: string) => ({
  type: 'object',
  properties: {
    doc: text(docDescription),
    page: { type: 'integer' },
    sheet: { type: 'string' },
    cell: { type: 'string' },
    quote: text('A few words from that page.'),
  },
  required: ['doc'],
});

/** one source of the answer tool */
const answerSource = sourceShape('The document\'s tag.');

/** An action the answer tool may offer with its answer (#1054). */
const answerOffer = {
  type: 'object',
  description: OFFER_HELP,
  properties: {
    action: { type: 'string', enum: ['open page', 'add unresolved', 'log question'] },
    deal: text('For "open page": the deal\'s exact name.'),
    page: { type: 'string', enum: ['overview', 'findings', 'checklist', 'qa'] },
    question: text('For "log question": the question to log, as drafted for the counterparty.'),
  },
  required: ['action'],
};

/** the tool that adds the questions a person pasted (app/pastedQuestions.ts), offered where the app can check them */
const ADD_QUESTIONS_SPEC: ToolSpec = {
  name: 'add_questions',
  description: ADD_HELP,
  parameters: {
    type: 'object',
    properties: {
      questions: { type: 'array', items: { type: 'string' }, description: 'Exactly as written.' },
      notes,
    },
    required: ['questions'],
  },
};

const answerSpec = (idsOnly: boolean): ToolSpec => ({
  name: 'answer',
  description: 'Your answer, once you have what you need.',
  parameters: {
    type: 'object',
    properties: {
      text: idsOnly ? text('The requested ids.') : UNIT_SCHEMA,
      sources: { type: 'array', items: answerSource },
      offer: answerOffer,
    },
    required: ['text', 'sources'],
  },
});

/** the tools as the service's own function tools */
export const toolSpecs = (
  width: number, adding = false, idsOnly = false, workbooks = true, memory: ChatMemory = false,
): ToolSpec[] => [
  {
    name: 'search',
    description: SEARCH_HELP,
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: SEARCH_TARGETS },
        query: text('What you want to find.'),
        page: { type: 'integer', minimum: 1, description: 'Which page of the results: 1 if left out.' },
        notes,
      },
      required: ['what', 'query'],
    },
  },
  readToolSpec(readHelp(width, workbooks), 'Ids or paths.', notes, workbooks),
  {
    name: 'folder',
    description: `${FOLDER_WHEN} ${FOLDER_RESULT} set "all" once they have.`,
    parameters: {
      type: 'object',
      properties: {
        folder: text('The folder, as it is named in the data room or as the question names it.'),
        lookFor: text('What to look for in it.'),
        all: { type: 'boolean', description: 'True once the person has agreed to have a large folder read whole.' },
        notes,
      },
      required: ['folder'],
    },
  },
  {
    name: 'brief',
    description: BRIEF_HELP,
    parameters: {
      type: 'object',
      properties: { notes, page: { type: 'integer', minimum: 1, description: 'Page number, starting at 1.' } },
    },
  },
  ...(adding ? [ADD_QUESTIONS_SPEC] : []),
  ...(memory ? [memory === 'view' ? viewMemoryToolSpec : memoryToolSpec] : []),
  answerSpec(idsOnly),
];

/**
 * What a model reading documents is asked to find, for a question: `whose` names the documents ("these documents" or
 * "they"). A reply with nothing in it says they say nothing about it.
 */
export function findAsk(whose: string, about: string, question: string): string {
  return `Find what ${whose} say about: ${asData(about)}\nIt is wanted to answer this question: ${question}\n`
    + `In "text", say in a few sentences what they say about it. ${UNIT_RULE} `
    + 'If they say nothing about it, reply {"text": [], "sources": []}.';
}

/** what one batch of a folder read asks of the fast model; `first` and `last` are the batch's places in the folder */
export const BATCH_SHAPE = `{"text": ${UNIT_SHAPE}, `
  + '"sources": [{"doc": "its id", "page": 2, "quote": "a few words from that page"}]}';

export function batchAsk(at: { first: number; last: number; count: number; label: string },
  lookFor: string, question: string, shape = BATCH_SHAPE): string {
  return `These are documents ${at.first} to ${at.last} of ${at.count} in `
    + `${at.label}, which is being read a batch at a time, the most important first. `
    + `${findAsk('they', lookFor, question)}\nReply as JSON: ${shape}`;
}
