import { z } from 'zod';
import { ok } from '../domain/result';
import { IssuesListImportSession } from './issuesListImportSession';
import type { Store } from './store';
import { importChanged, importFileInput, importUpdated } from './windowImportForm';

const position = z.int().nonnegative();
const issuesIntent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('setPaste'), pick: position, text: z.string() }),
  z.strictObject({ kind: z.literal('readPaste'), pick: position }),
  z.strictObject({ kind: z.literal('readFile'), pick: position, file: importFileInput }),
  z.strictObject({ kind: z.enum(['change', 'startOver', 'close', 'unmount']) }),
  z.strictObject({ kind: z.literal('keep'), version: position, at: position, checked: z.boolean() }),
  z.strictObject({ kind: z.literal('submit'), version: position }),
]);
const dealId = z.string().min(1);
export const issuesImportRequests = [
  z.strictObject({ name: z.literal('OpenIssuesImport'), input: z.strictObject({ dealId }) }),
  z.strictObject({ name: z.literal('MountIssuesImport'), input: z.strictObject({ dealId, fresh: z.boolean() }) }),
  z.strictObject({ name: z.literal('IssuesImport'), input: z.strictObject({ id: z.uuid(), change: issuesIntent }) }),
] as const;

export type IssuesIntent = z.infer<typeof issuesIntent>;
export type WindowIssuesRequest = z.infer<(typeof issuesImportRequests)[number]>;
export type IssuesForm = Pick<IssuesListImportSession['form'], 'id' | 'current' | 'subscribe'>;
export type IssuesFormOutcome = { kind: 'issuesImportForm'; form: IssuesForm };

export function windowIssuesImport(store: Store) {
  let mounted: IssuesListImportSession | undefined;
  const dispose = () => {
    mounted?.dispose();
    mounted = undefined;
  };

  async function dispatch(request: WindowIssuesRequest) {
    if (request.name === 'OpenIssuesImport') return selectIssuesImport(store, request.input.dealId);
    if (request.name === 'MountIssuesImport') {
      const { dealId, fresh } = request.input;
      const at = store.get().ui.dialog;
      if (at?.kind !== 'importIssues' || at.dealId !== dealId || !store.get().deals[dealId]) return importChanged();
      dispose();
      mounted = new IssuesListImportSession(store, dealId, fresh, () => store.get().ui.dialog === at);
      return ok({ kind: 'issuesImportForm', form: mounted.form } as const);
    }
    const { id, change } = request.input;
    if (!mounted || mounted.form.id !== id) return importChanged();
    if (change.kind === 'unmount') {
      dispose();
      return importUpdated();
    }
    if (!mounted.current()) return importChanged();
    return changeIssues(mounted, change);
  }

  return { dispatch, dispose };
}

function selectIssuesImport(store: Store, dealId: string) {
  if (!store.get().deals[dealId] || !store.get().can.issuesList) return importChanged();
  const dialog = store.get().ui.dialog;
  if (dialog?.kind !== 'importIssues' || dialog.dealId !== dealId) {
    store.ui({ dialog: { kind: 'importIssues', dealId } });
  }
  return importUpdated();
}

async function changeIssues(session: IssuesListImportSession, change: IssuesIntent) {
  if ('pick' in change && !session.acceptsPick(change.pick)) return importChanged();
  switch (change.kind) {
    case 'keep':
      return session.keep(change.version, change.at, change.checked);
    case 'submit':
      return session.submit(change.version);
    case 'readFile':
      await session.readFile(change.file);
      break;
    case 'readPaste':
      await session.readPaste();
      break;
    case 'setPaste':
      session.setPaste(change.text);
      break;
    case 'unmount':
      return importChanged();
    default:
      session[change.kind]();
  }
  return importUpdated();
}
