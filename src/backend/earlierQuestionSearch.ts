import { fail, ok } from '../domain/result';
import { chatAgent } from './agent';
import { reviewedCall } from './callTrace';
import type { AgentKit, AgentOptions, QuestionRecord } from './agentKit';
import { causeOf, rejectedReply } from './aiFailure';
import { asData } from './documentData';
import { idsNotGiven } from './recordIds';
import { recordWordCounts } from './recordSearch';
import type { retrier } from './retry';
import { reasonedTries } from './retryReason';

/**
 * The answer goes in the reply's "text" like any answer of the loop: a rule to answer "None." beside the loop's "one
 * JSON object and nothing else" had the model reply a bare "None.", which cannot be read.
 */
const NONE_IN_TEXT = 'When none does, put exactly "None." (with the full stop) in "text" and nothing else.';
/** what the chat agent's loop is told when it looks for earlier responses: it has the Q&A log and nothing else */
const EARLIER_RULES = 'You are looking through a deal\'s Q&A log for responses already given to a question like the '
  + 'one you are asked about. Search it with "what": "qa", in your own words, as often as you need. Then answer '
  + 'with only the ids, exactly as listed, of the questions that already ask what this question asks, one on '
  + 'each line of "text", so that their response answers it as it is asked. A question that only touches the same '
  + `subject does not count. ${NONE_IN_TEXT}`;
const ASKED_RULES = 'Search the deal’s Q&A questions using "what": "qa" before answering. '
  + 'Err on the side of caution. Name a question only if it clearly asks for exactly what the point lacks, '
  + 'so that its answer would settle the point. The same subject, alike wording or a related ask is not a match. '
  + 'If in doubt, put "None." in "text" and nothing else. Otherwise put only the permanent id as listed in "text", '
  + 'on its own.';

type EarlierAnswer = {
  text: string;
  named: string[];
  research: { steps: { kind: string; done: boolean }[] };
};

const searched = (answer: EarlierAnswer) => answer.research.steps.some((step) => step.kind === 'search' && step.done);

/** what is wrong with an answer: `said` is what the retry tells the model, `why` the same in plain words for the log */
type Refusal = { said: boolean | string; why: string };

function refusal(answer: EarlierAnswer, ids: Set<string>, gap: boolean): Refusal {
  const unknown = idsNotGiven(answer.named.filter((id) => !ids.has(id)));
  if (unknown) return { said: unknown, why: 'It named a question it was not given.' };
  if (!searched(answer)) return { said: true, why: 'It answered before searching the Q&A log.' };
  if (gap) {
    const wrong = answer.named.length > 1 || answer.text.trim() !== (answer.named[0] ?? 'None.');
    return { said: wrong, why: wrong ? 'It was not one question id, or "None.", on its own.' : '' };
  }
  const lines = answer.text.split('\n').filter((line) => line.trim() && line.trim() !== 'None.');
  const wrong = lines.length !== answer.named.length;
  return { said: wrong, why: wrong ? 'Its lines were not only the ids of the questions it named.' : '' };
}

/** Limit the existing agent to the question pool, with separate rules for response reuse and gap checks. */
function earlierKit(kit: AgentKit, questions: readonly QuestionRecord[], gap: boolean): AgentKit {
  return {
    ...kit,
    questions: async () => [...questions],
    gapSearch: gap,
    requireSearchAnswer: true,
    recordMeaning: gap ? kit.recordMeaning : undefined,
    records: () => [],
    ranking: async () => ok({ rows: [], meaning: null }),
    folder: async () => ({ folders: [], docs: [], near: [] }),
    brief: async () => ok([]),
    rules: gap ? ASKED_RULES : EARLIER_RULES,
  };
}

/** keeps a refused answer: what it was for, the record, and the refusal as an error that names the model */
type KeepRefusal = (what: string, id: string, refused: Error) => void;

export function earlierQuestionSearch(
  kit: AgentKit, options: AgentOptions, retry: ReturnType<typeof retrier>, keep: KeepRefusal,
) {
  const countsByPool = new WeakMap<readonly QuestionRecord[], ReturnType<typeof recordWordCounts>>();
  function searchKit(pool: readonly QuestionRecord[], gap: boolean) {
    const limited = earlierKit(kit, pool, gap);
    if (!gap) return limited;
    const counts = countsByPool.get(pool) ?? recordWordCounts();
    countsByPool.set(pool, counts);
    return { ...limited, recordWords: counts };
  }

  async function search(dealId: string, text: string, pool: readonly QuestionRecord[], model: string, gap: boolean) {
    if (!pool.length) return ok([]);
    const ids = new Set(pool.map(({ id }) => id));
    const agent = chatAgent(searchKit(pool, gap), options);
    const question = {
      deals: [dealId], withDeal: false, model, about: '', history: '', must: {},
      message: `The question: ${asData(text)}`,
    };
    const tries = reasonedTries();
    // the last refusal, kept for the failure that follows when the tries run out
    let last: Error | undefined;
    // each refused try is kept once, here; the failure after the last try only reads it
    const judged = (answer: EarlierAnswer) => {
      const { said, why } = refusal(answer, ids, gap);
      if (said) {
        last = rejectedReply(model, answer.text, said, why);
        keep(gap ? 'rejected reply (gap search)' : 'rejected reply (earlier responses)', dealId, last);
      }
      return said;
    };
    const found = await retry(
      () => agent.answer({ ...question, message: question.message + tries.reason }),
      (result) => tries.failed(result.ok ? judged(result.value) : gap && result.error.kind !== 'unreachable'),
    );
    if (!found.ok) return found;
    if (refusal(found.value, ids, gap).said) {
      return fail({ kind: 'failed', message: 'No usable search reply', ...(last ? { cause: causeOf(last) } : {}) });
    }
    return ok([...new Set(found.value.named)]);
  }
  return {
    responses: reviewedCall((dealId: string, text: string, pool: readonly QuestionRecord[], model: string) =>
      search(dealId, text, pool, model, false)),
    asked: reviewedCall(async (dealId: string, text: string, pool: readonly QuestionRecord[], model: string) => {
      const found = await search(dealId, text, pool, model, true);
      return found.ok ? ok(found.value[0] ?? null) : found;
    }),
  };
}
