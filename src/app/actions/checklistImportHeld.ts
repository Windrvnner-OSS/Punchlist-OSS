import { z } from 'zod';
import { control } from '../../control';
import { fail, invalid, notFound, ok, rejected, type Failure, type Result } from '../../domain/result';
import { LIST_HAS_NO_ITEMS } from '../commands/checklist';
import type { Store } from '../store';
import { PreviewChecklistImport } from './checklistImport';
import { pagedPreview } from './importParts';
import { pageField } from './reads';

const previewHandle = z.string().min(1).describe('The handle returned by the checklist preview');
const HeldPageInput = z.strictObject({ previewHandle, page: pageField });
const positionList = (description: string) => z.array(z.number().int().nonnegative()).optional().describe(description);
const HeldApplyInput = z.strictObject({
  previewHandle,
  remove: positionList('The previewed item positions to leave out'),
  useReword: positionList('The previewed item positions to bring in with the suggested wording'),
});

export function hostedChecklistImportInput(name: string) {
  if (name === 'PreviewChecklistImport') return PreviewChecklistImport.input.or(HeldPageInput);
  if (name === 'ApplyChecklistImport') return HeldApplyInput;
}

type PreviewRequest = z.infer<typeof PreviewChecklistImport.input> | z.infer<typeof HeldPageInput>;
type Reviewed = Extract<Awaited<ReturnType<typeof PreviewChecklistImport.run>>, { ok: true }>['value'];

function reviewErrors({ same, reword }: Reviewed['errors']) {
  const detail = (error: { kind: Failure['kind']; message: string }, flag: string) => ({
    code: error.kind, message: error.message, fix: `Run the preview again, or pass ${flag} to skip this model check.`,
  });
  return {
    ...(same ? { same: detail(same, '--no-same') } : {}),
    ...(reword ? { reword: detail(reword, '--no-reword') } : {}),
  };
}

function present(preview: string, reviewed: Reviewed, page?: number) {
  const { items, left, omissions, duplicates, rewords, generalTexts, missed, useReword, errors, ...summary } = reviewed;
  const itemPage = pagedPreview(items, page);
  const offset = (itemPage.page - 1) * control.limits.searchPage;
  return {
    kind: 'action' as const,
    data: {
      preview, ...summary, reviewErrors: reviewErrors(errors),
      items: { ...itemPage, items: itemPage.items.map((item, at) => ({ ...item, at: offset + at })) },
      left: pagedPreview(left, page),
      omissions: pagedPreview(omissions, page),
      duplicates: pagedPreview(duplicates, page),
      rewords: pagedPreview(rewords, page),
      generalTexts: pagedPreview(generalTexts, page),
      missed: pagedPreview(missed, page),
      useReword: pagedPreview(useReword, page),
    },
  };
}

const repeatPreview = 'Run import items --preview again with a checklist file or pasted text.';

function restoreInstructions(error: Failure) {
  if (error.message === LIST_HAS_NO_ITEMS) {
    return 'Pass a checklist with items or select omitted lines with --bring-in.';
  }
  if (error.kind === 'invalid') return 'Check import items --help and pass a readable file with -f or paste the list.';
  return repeatPreview;
}

export function checklistImportFix<T>(name: string, result: Result<T>): Result<T> {
  const checklist = ['ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport'];
  if (result.ok || !checklist.includes(name)) return result;
  const { error } = result;
  const fix = name === 'ApplyChecklistImport' ? 'Run the preview, then pass its --preview-handle.'
    : restoreInstructions(error);
  const detailed = { ...error, code: error.kind, fix };
  return fail(detailed);
}

/** #1739: Reviewed data stays on the originating peer. Paging does not read the file or ask the model again. */
export function checklistPreviewRegistry(live: () => boolean) {
  const retained = new Map<string, Reviewed>();
  const missing = () => fail(notFound('Checklist preview is no longer available on this connection'));

  async function previewChecklistImport(store: Store, input: PreviewRequest) {
    if ('previewHandle' in input) {
      const held = live() ? retained.get(input.previewHandle) : undefined;
      return held ? ok(present(input.previewHandle, held, input.page)) : missing();
    }
    const reviewed = await PreviewChecklistImport.runParsed(store, input);
    if (!reviewed.ok) return reviewed;
    if (!live()) return missing();
    const handle = globalThis.crypto.randomUUID();
    retained.set(handle, reviewed.value);
    return ok(present(handle, reviewed.value, input.page));
  }

  async function dispatch(store: Store, { entry, input }: { entry: { name: string }; input: unknown }) {
    if (entry.name === 'ApplyChecklistImport') {
      return fail(rejected('Applying a held checklist preview is not available'));
    }
    if (entry.name === 'PreviewChecklistImport') return previewChecklistImport(store, input as PreviewRequest);
  }

  return { dispatch, dispose: () => retained.clear() };
}
