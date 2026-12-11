import { plainCited } from '../domain/citedValue';
import type { Finding, Question } from '../domain/model';
import type { NamedItem, State } from './state';
import { workstreamFor } from './checklistWorkstream';

type AskBlock = 'closed-finding' | 'off-item';
const FINDING_BLOCK_WORDS: Record<AskBlock, string> = {
  'closed-finding': 'This finding is closed',
  'off-item': 'Its checklist item is turned off',
};

/** A new linked question is for an open finding or a gap on an active item. */
export function askBlock(status: Finding['status'] | undefined, itemOff: boolean): AskBlock | null {
  if (status === 'closed') return 'closed-finding';
  return itemOff ? 'off-item' : null;
}

export function findingAskTarget(state: Pick<State, 'items'>, finding: Finding, item: NamedItem | null) {
  const block = askBlock(finding.status, !!item?.off);
  return {
    why: block ? FINDING_BLOCK_WORDS[block] : null,
    links: {
      workstream: workstreamFor(state, finding.dealId, item?.id, finding),
      linkedFinding: finding.id,
      linkedItem: item?.off ? undefined : item?.id,
    },
  };
}

export type AskedQuestion = { id: string; number: number; status: Question['status']; response?: string };

function addLink(index: Map<string, Question[]>, id: string | undefined, question: Question) {
  if (!id) return;
  const linked = index.get(id);
  if (linked) linked.push(question);
  else index.set(id, [question]);
}

/** Index the existing Asked links (#2) once per read, keeping both link paths and the Q&A order. */
export function askedLinks(state: Pick<State, 'questions'>, dealId: string) {
  const byItem = new Map<string, Question[]>();
  const byFinding = new Map<string, Question[]>();
  const positions = new Map<Question, number>();
  for (const question of Object.values(state.questions)) {
    if (question.dealId !== dealId) continue;
    if (!question.linkedItem && !question.linkedFinding) continue;
    positions.set(question, positions.size);
    addLink(byItem, question.linkedItem?.id, question);
    addLink(byFinding, question.linkedFinding, question);
  }
  return (itemId?: string, findingId?: string, includeResponse = false): AskedQuestion[] => {
    const item = itemId ? byItem.get(itemId) ?? [] : [];
    const finding = findingId ? byFinding.get(findingId) ?? [] : [];
    return [...new Set([...item, ...finding])]
      .sort((first, second) => first.n - second.n || positions.get(first)! - positions.get(second)!)
      .map(({ id, n, status, response }) => ({
        id, number: n, status, ...(includeResponse && { response: plainCited(response) }),
      }));
  };
}
