import { z } from 'zod';
import { control } from '../../control';
import { fail, notFound, ok, rejected, type Failure, type Result } from '../../domain/result';
import { LIST_CHANGED_SINCE_REVIEW, LIST_HAS_NO_ITEMS } from '../commands/checklist';
import { importHandle } from '../checklistImportUndo';
import type { Store } from '../store';
import type { ActionOutcome } from '../dispatchCatalog';
import { applyChecklist, PreviewChecklistImport } from './checklistImport';
import { NOT_IN_PREVIEW, pagedPreview } from './importParts';
import { pageField } from './reads';

const previewHandle = z.string().min(1).describe('The handle returned by the checklist preview');
const HeldPageInput = z.strictObject({ previewHandle, page: pageField });
const positionList = (description: string) => z.array(z.number()).optional().describe(description);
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
type ApplyRequest = z.infer<typeof HeldApplyInput>;
type Reviewed = Extract<Awaited<ReturnType<typeof PreviewChecklistImport.run>>, { ok: true }>['value'];

function reviewErrors({ same, reword, workstream }: Reviewed['errors']) {
  const detail = (error: { kind: Failure['kind']; message: string }, flag: string) => ({
    code: error.kind,
    message: error.message,
    fix: `Run the preview again, or pass ${flag} false to skip this check.`,
  });
  return {
    ...(same ? { same: detail(same, '--ask-same') } : {}),
    ...(reword ? { reword: detail(reword, '--ask-reword') } : {}),
    ...(workstream ? { workstream: { code: workstream.kind, message: workstream.message,
      fix: 'Run the preview again.' } } : {}),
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
const stalePreview = 'The list changed since the preview: run the preview again';

function restoreInstructions(error: Failure) {
  if (error.message === LIST_HAS_NO_ITEMS) {
    return 'Pass a checklist with items or select omitted lines with --bring-in.';
  }
  if (error.kind === 'invalid') return 'Check import items --help and pass a readable file with -f or paste the list.';
  return repeatPreview;
}

export function checklistImportFix<T>(name: string, result: Result<T>): Result<T> {
  const checklist = [
    'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
    'UndoChecklistImport',
  ];
  if (result.ok || !checklist.includes(name)) return result;
  const { error } = result;
  const message = error.message === LIST_CHANGED_SINCE_REVIEW ? stalePreview : error.message;
  const detailed = { ...error, code: error.kind, message, fix: checklistFix(name, error) };
  return fail(detailed);
}

function checklistFix(name: string, error: Failure) {
  if (name === 'ApplyChecklistImport') return 'Run the preview, then pass its --preview-handle.';
  if (name === 'UndoChecklistImport') {
    return 'Pass the handle from the import, or review the current list if it changed.';
  }
  return restoreInstructions(error);
}

async function applyHeldChecklist(store: Store, input: ApplyRequest, held: Reviewed, live: () => boolean) {
  const { layer, name, items, file, rewords, revisions, target } = held;
  const { remove, useReword = held.useReword } = input;
  const selection = { layer, name, items, file, rewords, revisions, remove, useReword };
  const applied = await applyChecklist(store, selection, live);
  if (!applied.ok) {
    // biome-ignore lint/plugin: render-error allowance, area PR 6
    if (applied.error.message !== NOT_IN_PREVIEW) return applied;
    const range = `Item positions run from 0 to ${items.length - 1}.`;
    const choices = 'Pass positions with --remove, or use --use-reword for positions with suggested wording.';
    return fail(rejected(`${range} ${choices}`));
  }
  const { opIds: handles, ...counts } = applied.value;
  const ops = store.get().ops;
  const count = handles.reduce((total, id) => total + Object.keys(ops[id]?.results ?? {}).length, 0);
  return ok({ kind: 'action' as const, data: {
    ...counts, undo: { command: 'undo imports --checklist', handle: importHandle(handles), target: target.id, count },
  } });
}

/** #1739: Reviewed data stays on the originating peer. Paging does not read the file or ask the model again. */
export function checklistPreviewRegistry(live: () => boolean) {
  const retained = new Map<string, Reviewed>();
  const applying = new Set<string>();
  const missing = () => fail(notFound('Checklist preview is no longer available on this connection'));

  async function previewChecklistImport(store: Store, input: PreviewRequest, alive: () => boolean) {
    if ('previewHandle' in input) {
      const held = alive() ? retained.get(input.previewHandle) : undefined;
      return held ? ok(present(input.previewHandle, held, input.page)) : missing();
    }
    const reviewed = await PreviewChecklistImport.runParsed(store, input);
    if (!reviewed.ok) return reviewed;
    if (!alive()) return missing();
    const handle = globalThis.crypto.randomUUID();
    retained.set(handle, reviewed.value);
    return ok(present(handle, reviewed.value, input.page));
  }

  // #1739: Reserve the handle while applying, and keep the reviewed data if the apply is refused.
  async function applyPreview(store: Store, request: ApplyRequest, alive: () => boolean) {
    const { previewHandle } = request;
    const held = alive() ? retained.get(previewHandle) : undefined;
    if (!held || applying.has(previewHandle)) return missing();
    applying.add(previewHandle);
    try {
      const applied = await applyHeldChecklist(store, request, held, alive);
      if (applied.ok) retained.delete(previewHandle);
      return applied;
    } finally {
      applying.delete(previewHandle);
    }
  }

  // not async: a request that is not a checklist import must start in the same tick, as every other request does.
  // `requestLive` is the requesting connection's own liveness: the session may be shared by several connections.
  function dispatch(
    store: Store, { entry, input }: { entry: { name: string }; input: unknown }, requestLive: () => boolean,
  ) {
    const alive = () => live() && requestLive();
    if (entry.name === 'ApplyChecklistImport') return applyPreview(store, input as ApplyRequest, alive);
    if (entry.name === 'PreviewChecklistImport') return previewChecklistImport(store, input as PreviewRequest, alive);
  }

  /** A checklist import runs against the held previews; every other request runs as it would. */
  async function route(
    store: Store, parsed: { entry: { name: string }; input: unknown }, name: string, requestLive: () => boolean,
    run: () => Promise<Result<ActionOutcome>>,
  ): Promise<Result<ActionOutcome>> {
    const running = dispatch(store, parsed, requestLive) ?? run();
    return checklistImportFix(name, await running);
  }

  return { route, dispose: () => retained.clear() };
}
