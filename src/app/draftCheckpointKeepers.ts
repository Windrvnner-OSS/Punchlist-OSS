import { z } from 'zod';
import { viewEqual } from './hostView';
import { isFieldDraft } from './fieldDraftValue';
import { hasTexts, keptDrafts, moveKey } from './keptText';

const text = z.string();
export const fieldDraftInput = z.strictObject({ text, base: text, rev: z.number().int() });
export const nameDraftInput = z.strictObject({ text, base: text });
export const findingDraftInput = z.strictObject({ title: text, ws: text, body: text });
export const findingEditInput = findingDraftInput.extend({
  base: z.strictObject({ title: text, workstream: text, body: z.array(text) }),
});

type EditDraft = z.output<typeof findingEditInput>;
type NameDraft = z.output<typeof nameDraftInput>;
type FindingDraft = z.output<typeof findingDraftInput>;

const isEditDraft = (v: unknown): v is EditDraft => hasTexts('title', 'ws', 'body')(v)
  && hasTexts('title', 'workstream')((v as EditDraft).base)
  && Array.isArray((v as EditDraft).base.body)
  && (v as EditDraft).base.body.every((x) => typeof x === 'string');

let fields: Map<string, z.output<typeof fieldDraftInput>> | undefined;
let names: Map<string, NameDraft> | undefined;
let edits: Map<string, EditDraft> | undefined;
let findings: Map<string, FindingDraft> | undefined;

export const fieldCheckpoints = () => fields ??= keptDrafts('edit-field', isFieldDraft);
export const nameCheckpoints = () => names ??= keptDrafts('deal-name', hasTexts('text', 'base'));
export const findingEditCheckpoints = () => edits ??= keptDrafts('finding-edit', isEditDraft);
export const newFindingCheckpoints = () => findings ??= keptDrafts('new-finding', hasTexts('title', 'ws', 'body'));

export function retainDraft<D>(keeper: Map<string, D>, key: string, draft: D | null) {
  if (draft === null) keeper.delete(key);
  else if (!viewEqual(keeper.get(key), draft)) keeper.set(key, draft);
}

/** Repeated checkpoints reuse the acknowledged draft, including when the field's record was copied. */
export function keepFieldDraft(key: string, draft: z.output<typeof fieldDraftInput>) {
  const kept = fieldCheckpoints().get(key);
  const rev = moveKey(key) === key ? draft.rev : -1;
  if (kept?.text === draft.text && kept.base === draft.base && kept.rev === rev) return;
  fieldCheckpoints().set(key, draft);
}

/** Stage or drop a field's draft; the window catalog and the field itself share this one rule. */
export function checkpointField(key: string, draft: z.output<typeof fieldDraftInput> | null) {
  if (draft === null) fieldCheckpoints().delete(key);
  else keepFieldDraft(key, draft);
}

