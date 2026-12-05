import { z } from 'zod';
import { Item, ListRecord } from '../domain/checklist';
import {
  AuditEntry, CLASH_KINDS, Deal, Finding, Folder, Member, Operation, Question, Source, Tombstone,
} from '../domain/model';
import { SuggestedEntry } from '../domain/suggested';
import { capabilities } from '../app/capabilities';
import type { ViewBuckets, ViewStatus } from '../app/hostView';

const text = z.string();
const count = z.number();
const flag = z.boolean();
const names = z.array(text);
const named = z.object({ id: text, name: text });
const progress = z.object({
  folders: z.array(z.object({ folder: text, files: count, read: count, copies: count.optional() })),
  checklist: z.object({ items: count, satisfied: count, findings: count, gaps: count, unsettled: count }),
  alsoIn: z.array(z.object({ dealId: text, docs: count, of: count })).optional(),
});
const research = z.object({
  steps: z.array(z.object({
    kind: z.enum(['search', 'read', 'stop']), text, result: text, done: flag,
    found: z.array(z.object({ where: text, quote: text })).optional(),
  })),
  ms: count,
  read: z.object({ docs: count, of: count }).optional(),
});
const operation = Operation.pick({
  id: true, command: true, targets: true, dealId: true, state: true, startedAt: true,
  settledAt: true, error: true, undoneBy: true,
}).extend({ hasInverse: flag }).strict();
const message = z.strictObject({
  id: text, role: z.enum(['me', 'ai']), text, sources: z.array(Source).optional(),
  state: z.enum(['done', 'pending', 'failed']), at: text,
  attached: z.array(z.object({ doc: text, docId: text })).optional(),
  research: research.optional(), offer: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('page'), dealId: text, page: z.enum(['overview', 'findings', 'checklist', 'qa']) }),
    z.object({ kind: z.literal('unresolved'), dealId: text }),
    z.object({ kind: z.literal('question'), text }),
  ]).optional(),
});
const conflict = z.object({
  kind: z.enum(CLASH_KINDS), id: text, dealId: text,
  versions: z.array(z.object({
    id: text, by: text, from: text, at: text, here: flag.optional(), deleted: flag.optional(),
    data: z.union([Question, Finding, Deal, Item, ListRecord]).nullable(),
    // a deleted version has no stored data, so JSON drops its raw value (#1739)
    raw: z.unknown().optional(),
    drafts: names.optional(),
  })),
});
const checklist = z.object({
  id: text, text, result: z.enum(['satisfied', 'finding', 'gap', 'unsettled', 'unchecked']),
  docs: z.array(z.object({ docId: text, name: text })),
});
const check = z.object({
  at: text.nullable(), offerDeep: z.object({ size: count, overturned: count }).nullable(),
  busy: z.enum(['quick', 'deep']).optional(),
});
const place = z.object({ dealId: text, folder: text });
const sync = z.object({
  self: z.object({ id: text, label: text, note: text.optional() }),
  peers: z.array(z.object({ id: text, label: text, by: text, lastChangeAt: text.nullable() })),
  waiting: z.array(z.object({
    pc: text, label: text.nullable(), from: names, changes: count, since: text, deals: names,
  })),
  outOfTouchSince: text.optional(),
});

export const bucketSchema: Record<keyof ViewBuckets, z.ZodType> = {
  deals: Deal, dealLoad: z.enum(['loading', 'loaded', 'failed']), questions: Question, findings: Finding,
  tombstones: Tombstone, items: Item, firmList: ListRecord, members: Member, ops: operation,
  audit: z.array(AuditEntry), gaps: z.array(z.object({ title: text })), checks: check,
  progress, checklists: z.union([z.array(checklist), z.literal('failed')]), checklistFailures: text,
  threads: z.array(message), suggested: z.array(SuggestedEntry.strict()),
  conflicts: conflict, indexing: z.object({ folders: z.array(Folder), log: names }),
  indexWaiting: z.enum(['away', 'retry']), indexWhy: text, researching: research,
  suggestionChecks: z.enum(['asking', 'failed']),
};
export const statusSchema: Record<keyof ViewStatus, z.ZodType> = {
  can: z.strictObject(Object.fromEntries(Object.keys(capabilities()).map((key) => [key, flag]))),
  boot: z.object({ stage: z.enum(['session', 'deals', 'journal', 'ready']), error: text.optional() }),
  net: z.object({ down: flag, model: flag.optional() }),
  signin: z.object({ out: flag, sso: flag, apiKey: flag }).nullable(),
  user: z.object({ name: text, initials: text }).nullable(),
  models: z.array(named), sessionDefaultModel: text, sync: sync.nullable(),
  indexStalled: names, missingFolders: z.object({
    placed: count, missing: count, tops: z.array(z.object({ top: text, folders: z.array(place) })),
    empty: z.array(place).optional(),
  }).nullable(),
  batch: z.object({ dealId: text, total: count, done: count, stopping: flag }).nullable(),
  reassessing: names, memoBusy: names,
};
