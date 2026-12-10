/** A record's history: the audit entries of a question, finding or checklist item, newest first. */
import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { findingAuditText, findingHistory } from '../findings';
import { citationScope, textForCitationScope } from '../../domain/cite';
import type { AuditEntry } from '../../domain/model';
import type { State } from '../state';
import { dealFindings, dealQuestions } from '../state';
import type { Store } from '../store';
import { pickQuestion } from './readQuestions';
import { dealField, pageField, paged, readDeal } from './reads';

const KINDS = ['question', 'finding', 'item'] as const;
type RecordKind = typeof KINDS[number];

/** The id of the deal's record `record` names: a question by its number or id, a finding or item by its id. */
function recordIdOf(store: Store, dealId: string, kind: RecordKind, record: string): Result<string> {
  const state = store.get();
  if (kind === 'question') {
    const question = pickQuestion(dealQuestions(state, dealId), record);
    return question.ok ? ok(question.value.id) : question;
  }
  const own = kind === 'finding'
    ? dealFindings(state, dealId)
    : Object.values(state.items).filter((item) => item.dealId === dealId);
  return own.some((row) => row.id === record) ? ok(record) : fail(notFound(`The ${kind} was not found`, record));
}

function auditText(state: State, kind: RecordKind, entry: AuditEntry): AuditEntry {
  if (kind === 'finding') {
    return findingAuditText(entry);
  }
  if (kind !== 'question') return entry;
  const { toCitation, fromCitation, ...event } = entry;
  const scope = () => citationScope(state.questions[entry.recordId]?.provenance);
  const response = entry.kind === 'response' ? entry.to : undefined;
  if (typeof response === 'string') {
    return { ...event, to: textForCitationScope(response, toCitation ?? scope()) };
  }
  const withdrawn = entry.kind === 'responseWithdrawn' ? entry.from : undefined;
  if (typeof withdrawn === 'string') {
    return { ...event, from: textForCitationScope(withdrawn, fromCitation ?? scope()) };
  }
  return entry;
}

export const History = defineAction({
  name: 'History',
  description: "Read a question's, finding's or item's history, newest first, with the person who changed it last; "
    + "a finding also gets its latest change, who closed it and its previous version",
  confirms: false,
  input: z.object({
    deal: dealField,
    kind: z.enum(KINDS).describe('What the record is: a question, a finding or a checklist item'),
    record: z.string().min(1).describe("The record's id (a question's number also works)"),
    page: pageField,
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const id = recordIdOf(store, deal.value.id, input.kind, input.record);
    if (!id.ok) return id;
    const read = await store.loadAudit(id.value, true);
    if (!read.ok) return read;
    // every field of each entry, the document or record it refers to (`ref`) included
    const state = store.get();
    const newestFirst = [...read.value].reverse().map((entry) => auditText(state, input.kind, entry));
    // a finding's page also shows its latest change, who closed it and its earlier words (#1739)
    const standing = input.kind === 'finding' ? findingHistory(state, id.value) : null;
    return ok({ ...paged(newestFirst, input.page), lastEditor: read.value.at(-1)?.actor ?? '', standing });
  },
});
