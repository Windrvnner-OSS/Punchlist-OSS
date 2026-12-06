import { fail, ok } from '../domain/result';
import { chatAgent } from './agent';
import type { AgentKit, AgentOptions, QuestionRecord } from './agentKit';
import { asData } from './documentData';
import { idsNotGiven } from './recordIds';
import { recordWordCounts } from './recordSearch';
import type { retrier } from './retry';
import { reasonedTries } from './retryReason';

/** what the chat agent's loop is told when it looks for earlier responses: it has the Q&A log and nothing else */
const EARLIER_RULES = 'You are looking through a deal\'s Q&A log for responses already given to a question like the '
  + 'one you are asked about. Search it with "what": "qa", in your own words, as often as you need. Then answer '
  + 'with only the ids, exactly as listed, of the questions that already ask what this question asks, one on '
  + 'each line, so that their response answers it as it is asked. A question that only touches the same '
  + 'subject does not count. When none does, answer "None." and nothing else.';
const ASKED_RULES = 'Search the deal’s Q&A questions using "what": "qa" before answering. '
  + 'Err on the side of caution. Name a question only if it clearly asks for exactly what the point lacks, '
  + 'so that its answer would settle the point. The same subject, alike wording or a related ask is not a match. '
  + 'If in doubt, answer "None." and nothing else. Otherwise return only the permanent id as listed, on its own.';

type EarlierAnswer = {
  text: string;
  named: string[];
  research: { steps: { kind: string; done: boolean }[] };
};

const searched = (answer: EarlierAnswer) => answer.research.steps.some((step) => step.kind === 'search' && step.done);

function invalidAnswer(answer: EarlierAnswer, ids: Set<string>, gap: boolean): boolean | string {
  const unknown = idsNotGiven(answer.named.filter((id) => !ids.has(id)));
  if (unknown || !searched(answer)) return unknown || true;
  if (gap) return answer.named.length > 1 || answer.text.trim() !== (answer.named[0] ?? 'None.');
  const lines = answer.text.split('\n').filter((line) => line.trim() && line.trim() !== 'None.');
  return lines.length !== answer.named.length;
}

/** Limit the existing agent to the question pool, with separate rules for response reuse and gap checks. */
function earlierKit(kit: AgentKit, questions: readonly QuestionRecord[], gap: boolean): AgentKit {
  return {
    ...kit,
    questions: async () => [...questions],
    gapSearch: gap,
    recordMeaning: gap ? kit.recordMeaning : undefined,
    records: () => [],
    ranking: async () => ok({ rows: [], meaning: null }),
    folder: async () => ({ folders: [], docs: [], near: [] }),
    brief: async () => ok([]),
    rules: gap ? ASKED_RULES : EARLIER_RULES,
  };
}

export function earlierQuestionSearch(kit: AgentKit, options: AgentOptions, retry: ReturnType<typeof retrier>) {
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
    const invalid = (answer: EarlierAnswer) => invalidAnswer(answer, ids, gap);
    const found = await retry(
      () => agent.answer({ ...question, message: question.message + tries.reason }),
      (result) => tries.failed(result.ok ? invalid(result.value) : gap && result.error.kind !== 'unreachable'),
    );
    if (!found.ok) return found;
    if (invalid(found.value)) return fail({ kind: 'failed', message: 'No usable search reply' });
    return ok([...new Set(found.value.named)]);
  }
  return {
    responses: (dealId: string, text: string, pool: readonly QuestionRecord[], model: string) =>
      search(dealId, text, pool, model, false),
    async asked(dealId: string, text: string, pool: readonly QuestionRecord[], model: string) {
      const found = await search(dealId, text, pool, model, true);
      return found.ok ? ok(found.value[0] ?? null) : found;
    },
  };
}
