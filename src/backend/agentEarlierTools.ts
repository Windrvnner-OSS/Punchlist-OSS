/**
 * What the earlier-responses agent (agentEarlier.ts) tells its model: it looks through a deal's Q&A log for responses
 * already given to a question like the one being drafted. Its one search is the chat agent's search of the Q&A log
 * (agentSearch.ts); `answer` names the questions whose responses answer the one asked.
 */
import type { ToolSpec } from './service';

const ROLE = 'You are looking through a deal\'s Q&A log for responses already given to a question like the one you '
  + 'are asked about. You work in turns.';
const SEARCH_HELP = 'Search the deal\'s Q&A log by words in its questions and responses. You get whole rows, each '
  + 'with its id. Search in other words when a search finds nothing useful. Give "page" for the next page.';
const ANSWER_HELP = 'Your answer once you have looked: "earlier", the ids exactly as listed of the questions that '
  + 'already ask what this question asks, so that their response answers it as it is asked. A question that only '
  + 'touches the same subject does not count. Leave it empty when none does.';

/** the reply keys of a turn, and what a reply holds */
export const EARLIER_KEYS = ['tool', 'earlier'];
export const EARLIER_SHAPE = '{"tool": …} or {"earlier": ["the question\'s id"]}';

/** the tools as JSON blocks in the reply: the system prompt of every turn */
export const inlineEarlierTools = [
  `${ROLE} Each turn, reply with one JSON object and nothing else, one of these:`,
  '{"tool": "search", "query": "a few words to search for", "page": 1, "notes": "what you have learned so far"}',
  `  ${SEARCH_HELP}`,
  '{"earlier": ["the id of a question whose response answers this one"]}',
  `  ${ANSWER_HELP}`,
  '"notes" carry what you have learned from one turn to the next: only your notes and the results listed below are '
    + 'kept.',
].join('\n');

/** the same tools, called natively */
export const EARLIER_NATIVE = [
  `${ROLE} Each turn, call one tool: search or answer.`,
  '"notes" carry what you have learned from one turn to the next.',
].join('\n');

const text = (description: string) => ({ type: 'string', description });

/** the tools as the service's own function tools */
export const earlierToolSpecs: ToolSpec[] = [
  {
    name: 'search',
    description: SEARCH_HELP,
    parameters: {
      type: 'object',
      properties: {
        query: text('A few words to search for.'),
        page: { type: 'integer', minimum: 1, description: 'Which page of the results: 1 if left out.' },
        notes: text('What you have learned so far.'),
      },
      required: ['query'],
    },
  },
  {
    name: 'answer',
    description: ANSWER_HELP,
    parameters: {
      type: 'object',
      properties: { earlier: { type: 'array', items: { type: 'string' }, description: 'Question ids, as listed.' } },
      required: ['earlier'],
    },
  },
];
