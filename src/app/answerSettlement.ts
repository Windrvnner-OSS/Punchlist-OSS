import { plainCited } from '../domain/citedValue';
import type { Item } from '../domain/checklist';
import type { Operation, Question } from '../domain/model';
import { ok, settled } from '../domain/result';
import { contentMark } from '../domain/versions';
import type { Command, Plan } from './command';
import { SetFindingStatus } from './commands/findings';
import { ApplyItemResolution, resolutionItem, resolutionQuestion } from './commands/itemResolution';
import type { KeptNotice } from './keptNotices';
import { publishResponseCheckNotice } from './responseCheckNotices';
import { responseSource, staleResponseSource } from './itemStanding';
import { itemStanding, type State } from './state';
import type { Store } from './store';

const sessions = new WeakMap<Store, Set<string>>();

type Target = { kind: 'item' | 'finding'; id: string };
type Criterion = { rev: number; text: string };

/** #2: A person's mark stands, but a response mark whose response has since changed may be judged again. */
function staleMark(state: State, mark: NonNullable<Item['resolution']>) {
  return mark.status === 'resolved' && staleResponseSource(state, mark.source);
}

function criterion(state: State, dealId: string, target: Target): Criterion | undefined {
  if (target.kind === 'finding') {
    const finding = state.findings[target.id];
    if (finding?.dealId !== dealId || finding.status !== 'open' || state.conflicts[target.id]) return;
    const detail = finding.body.map(plainCited).join(' ');
    return { rev: finding.rev, text: `Does the answer fully resolve this issue: ${finding.title}. ${detail}` };
  }
  const item = resolutionItem(state, dealId, target.id);
  if (!item.ok || item.value.off || (item.value.resolution && !staleMark(state, item.value.resolution))) return;
  const rows = state.checklists[dealId];
  const row = Array.isArray(rows) && rows.find(({ id }) => id === target.id);
  if (!row || itemStanding(state, dealId, row).kind !== 'gap') return;
  const need = row.need ? `, ${row.need}` : '';
  return { rev: item.value.rev, text: `Has this been provided in full: ${item.value.text}${need}` };
}

function answerTargets(plan: Plan) {
  const events = new Map<string, Set<string>>();
  for (const entry of plan.audit) {
    const field = entry.kind === 'response' ? 'response' : entry.kind === 'edited' ? entry.field : undefined;
    if (field !== 'response' && field !== 'linkedItem' && field !== 'linkedFinding') continue;
    const fields = events.get(entry.recordId) ?? new Set<string>();
    fields.add(field);
    events.set(entry.recordId, fields);
  }
  return events;
}

export function settleAnswersAfterCommit(store: Store, plan: Plan, operation: Operation) {
  if (!plan.dealId || operation.command === 'Undo' || !store.services.ai.addresses) return;
  const events = answerTargets(plan);
  for (const { kind, record } of plan.upserts) {
    if (kind !== 'question') continue;
    const fields = events.get(record.id);
    if (!fields) continue;
    const question = store.get().questions[record.id];
    if (!question || question.rev !== operation.resultRevs?.[record.id]) continue;
    const response = fields.has('response');
    if (question.linkedItem && (response || fields.has('linkedItem'))) {
      store.track(judgeAnswer(store, question, { kind: 'item', id: question.linkedItem.id }));
    }
    if (question.linkedFinding && (response || fields.has('linkedFinding'))) {
      store.track(judgeAnswer(store, question, { kind: 'finding', id: question.linkedFinding }));
    }
  }
}

async function judgeAnswer(store: Store, question: Question, target: Target) {
  const { dealId } = question;
  const answer = plainCited(question.response);
  if (!answer.trim()) return;
  // The rows in memory may predate the latest check, so read them again before judging a gap.
  if (target.kind === 'item') await store.refreshChecklist(dealId, true);
  const selected = criterion(store.get(), dealId, target);
  if (!selected || !sameQuestion(store.get(), question, target)) return;
  const seen = sessions.get(store) ?? new Set<string>();
  sessions.set(store, seen);
  const key = `${question.id}|${contentMark(answer)}|${contentMark(selected.text)}|${target.id}`;
  if (seen.has(key)) return;
  seen.add(key);
  const judged = judgedLabel(store.get(), question, target);
  const result = await settled(() => store.services.ai.addresses!({ dealId, question: selected.text, answer }));
  if (!result.ok) {
    seen.delete(key); // a failed judgment may be tried again when the answer is saved again
    publishResponseCheckNotice(result,
      (text) => store.toast(text, 'warn', undefined, false, undefined, undefined, [dealId]));
    return;
  }
  const { verdict, why } = result.value;
  // The verdict belongs to the answer and wording that were sent, so it is kept even if they changed meanwhile.
  store.keepNotice(judgmentNotice(judged, answer, verdict, why));
  if (!sameQuestion(store.get(), question, target)) {
    seen.delete(key); // the answer changed while judging, so a restored answer must be judged again
    return;
  }
  if (verdict !== 'yes' || typeof why !== 'string' || !why.trim()) return;
  await writeSettlement(store, question, target, selected, answer);
}

/** Who and what a judgment is about, as they stood when the model was asked. */
function judgedLabel(state: State, question: Question, target: Target): string {
  const dealName = state.deals[question.dealId]?.name ?? question.dealId;
  const subject = target.kind === 'item'
    ? `checklist item "${state.items[target.id]?.text ?? target.id}"`
    : `issue "${state.findings[target.id]?.title ?? target.id}"`;
  return `Question ${question.n}, ${dealName}: for ${subject}, the answer `;
}

/**
 * The model's verdict and its reason are kept whatever the verdict, as a notice on this PC until a person closes it:
 * only a "yes" changes a record, so the "no" and "partly" would otherwise be lost with their reasons. The answer is in
 * the text, so two answers judged alike stay two notices.
 */
function judgmentNotice(judged: string, answer: string, verdict: string, why: unknown): KeptNotice {
  const reason = typeof why === 'string' && why.trim() ? why : 'no reason given';
  return {
    text: `${judged}"${answer}" was judged "${verdict}": ${reason}`,
    glyph: verdict === 'yes' ? 'done' : 'warn',
  };
}

function sameQuestion(state: State, question: Question, target: Target) {
  if (target.kind === 'item') {
    const current = resolutionQuestion(state, question.dealId, question.id);
    return current.ok && current.value.rev === question.rev;
  }
  const current = state.questions[question.id];
  return current?.dealId === question.dealId && current.rev === question.rev && !state.conflicts[question.id];
}

function writeSettlement(store: Store, question: Question, target: Target, selected: Criterion, answer: string) {
  const { dealId, id: questionId, rev } = question;

  // Keep the question in the write's queue and retained retry bases, and verify it in the transaction.
  function guarded<I, In>(command: Command<I, In>): Command<I, In> {
    return {
      ...command,
      targets: (state, input) => [...command.targets(state, input), questionId],
      plan(state, input, context) {
        const current = criterion(state, dealId, target);
        if (!sameQuestion(state, question, target) || current?.rev !== selected.rev || current.text !== selected.text) {
          return ok({ dealId, upserts: [], audit: [] });
        }
        const planned = command.plan(state, input, context);
        if (planned.ok && target.kind === 'finding') {
          planned.value.expects = [{ kind: 'question', id: questionId, rev }];
        }
        return planned;
      },
    };
  }

  if (target.kind === 'item') return store.dispatch(guarded(ApplyItemResolution), {
    dealId, itemId: target.id, resolution: { status: 'resolved', source: responseSource(question) },
    selection: { itemRev: selected.rev, question: { id: questionId, rev } },
  }, { system: true });
  return store.dispatch(guarded(SetFindingStatus), {
    dealId, findingId: target.id, status: 'closed',
    note: `Settled by the response to question ${question.n}: ${answer}`,
  }, { system: true });
}
