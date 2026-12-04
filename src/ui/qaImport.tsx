import { useRef, useState } from 'preact/hooks';
import { useStore } from './hooks';
import { Modal, DialogHead } from './dialogs';
import { FileInput, PickFileRow } from './fileDrop';
import { useKeptImportsReady, useFreshOnCrash } from './keptImports';
import { QaImportForm } from './qaImportForm';
import { windowCatalog } from '../app/windowCatalog';
import type { QaImportFormOutcome, QaImportIntent } from '../app/windowQaImport';
import { useImportForm } from './useImportForm';

const SPREADSHEETS = '.xlsx,.xlsm,.xls,.xlsb,.ods,.csv';

export function ImportDialog({ dealId }: { dealId: string }) {
  const ready = useKeptImportsReady();
  const fresh = useFreshOnCrash();
  return !ready || fresh === 'gone' ? null : <QaImportDialog key={String(fresh)} dealId={dealId} fresh={fresh} />;
}

type Form = QaImportFormOutcome['form'];
type WithoutVersion<Intent> = Intent extends { version: number } ? Omit<Intent, 'version'>
  : Intent extends { source: number } ? Omit<Intent, 'source'> : Intent;
export type SendQaIntent = (change: WithoutVersion<QaImportIntent>) => void;

// #1739: The dialog subscribes to its catalog form and sends the version of the preview it rendered.
function QaImportDialog({ dealId, fresh }: { dealId: string; fresh: boolean }) {
  const catalog = windowCatalog(useStore());
  const form = useImportForm(
    async () => {
      const opened = await catalog.dispatch({ name: 'OpenQaImport', input: { dealId, fresh } });
      return opened.ok && opened.value.kind === 'qaImportForm' ? opened.value.form : undefined;
    },
    (id) => { void catalog.dispatch({ name: 'QaImportForm', input: { id, change: { kind: 'unmount' } } }); },
  );
  return form ? <MountedImport form={form} dispatch={catalog.dispatch} /> : null;
}

function MountedImport({ form, dispatch }: { form: Form; dispatch: ReturnType<typeof windowCatalog>['dispatch'] }) {
  const { view, version } = form.current;
  const { table, mapping, busy, error } = view;
  const [restart, setRestart] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const send: SendQaIntent = (intent) => {
    const change = intent.kind === 'heading' ? { ...intent, source: view.headingSource }
      : intent.kind === 'close' || intent.kind === 'unmount' ? intent : { ...intent, version };
    void dispatch({ name: 'QaImportForm', input: { id: form.id, change } });
  };
  const close = () => send({ kind: 'close' });
  const read = (file: File) => send({ kind: 'load', file });
  return (
    <Modal onClose={close} label="Import Q&A log" blur className="sdlg imdlg">
      <DialogHead title="Import Q&A Log" onClose={close} disabled={busy === 'importing'} />
      {table && mapping
        ? <QaImportForm qa={{ ...view, table, mapping }} send={send} restart={restart} setRestart={setRestart} />
        : <>
          <PickFileRow dropId="im-drop" errorId="im-error" error={error} onFile={read}>
            Drop an .xlsx or .csv here, or{' '}
            <button type="button" class="linkb" id="im-browse" onClick={() => fileRef.current?.click()}>
              choose a file…
            </button>
            <FileInput id="im-file" accept={SPREADSHEETS} inputRef={fileRef} onFile={read} />
          </PickFileRow>
          {busy === 'reading' && <div class="xfoot"><span>Reading the file</span></div>}
        </>}
    </Modal>
  );
}
