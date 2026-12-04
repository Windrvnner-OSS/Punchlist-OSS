/**
 * The Excel exports of the Q&A log and the findings. Each opens on the filter of the page it was opened from; the
 * footer counts what the export will hold.
 */
import { useState } from 'preact/hooks';
import { useAppState, useStore } from './hooks';
import { Modal, DialogHead } from './dialogs';
import { plural } from './counts';
import { checkedOf, chosenOf } from './fieldValue';
import {
  toggledFirm, qaExportView, qaFilterFromPage, findingExportView,
  findingFilterFromPage,
  type QaExportFilter, type FindingExportFilter,
} from '../app/transfer';
import { exportSubmission } from '../app/exportSubmission';
import type { WindowExportRequest } from '../app/windowExport';
import type { Store } from '../app/store';

type QaStatus = QaExportFilter['status'];
type FindingStatus = FindingExportFilter['status'];
const QA_STATUSES: readonly (readonly [QaStatus, string])[] = [
  ['open', 'Open'],
  ['answered', 'Answered'],
  ['closed', 'Closed'],
  ['all', 'All'],
];
const FINDING_STATUSES: readonly (readonly [FindingStatus, string])[] = [
  ['open', 'Open'],
  ['closed', 'Closed'],
  ['all', 'All'],
];

/** Export Q&A log: by status, by the parties who submitted the questions, and by workstream */
export function ExportQaDialog({ dealId }: { dealId: string }) {
  const store = useStore();
  const state = useAppState();
  const exporting = useExport(store, () => qaFilterFromPage(state, dealId),
    (filter) => ({ name: 'ExportQuestions', input: { dealId, ...filter } }));
  const { filter, change } = exporting;
  const { firms, allFirms, firmSelected, selectAllFirms, firmCounts, firmsTotal, total, workstreams, workstream } =
    qaExportView(state, dealId, filter);
  const pickFirm = (firm: string, on: boolean) => {
    change((current) => ({ askedBy: toggledFirm(current.askedBy, firm, on) }));
  };
  return (
    <Modal onClose={exporting.close} label="Export Q&A log" blur className="sdlg xdlg">
      <DialogHead title="Export Q&A Log" onClose={exporting.close} disabled={exporting.busy} />
      <div class="srow"><div class="k">Status</div>
        <Segmented id="x-status" options={QA_STATUSES} value={filter.status} disabled={exporting.busy}
          onPick={(status) => change(() => ({ status }))} />
      </div>
      <div class="srow top"><div class="k">Submitted By</div><div class="xlist" id="x-by">
        <label class="xall">
          <input type="checkbox" checked={allFirms} disabled={exporting.busy}
            onChange={(e) => change(() => ({ askedBy: selectAllFirms(checkedOf(e)) }))} />
          <span>All firms</span><span class="c">{firmsTotal}</span>
        </label>
        {firms.map((firm) => <label key={firm}>
          <input type="checkbox" checked={firmSelected(firm)} disabled={exporting.busy}
            onChange={(e) => pickFirm(firm, checkedOf(e))} />
          <span>{firm.trim() ? firm : 'Not recorded'}</span><span class="c">{firmCounts.get(firm)}</span>
        </label>)}
      </div></div>
      <div class="srow"><div class="k">Workstream</div>
        <WorkstreamSelect id="x-ws" value={workstream} choices={workstreams} disabled={exporting.busy}
          onPick={(ws) => change(() => ({ workstream: ws }))} />
      </div>
      <ExportFoot countId="x-count" goId="x-go" word="question" total={total} exporting={exporting} />
    </Modal>
  );
}

/** Export findings: by status, by workstream, and reviewed ones only */
export function ExportFindingsDialog({ dealId }: { dealId: string }) {
  const store = useStore();
  const state = useAppState();
  const exporting = useExport(store, () => findingFilterFromPage(state),
    (filter) => ({ name: 'ExportFindings', input: { dealId, ...filter } }));
  const { filter, change } = exporting;
  const { total, workstreams, workstream } = findingExportView(state, dealId, filter);
  return (
    <Modal onClose={exporting.close} label="Export findings" blur className="sdlg xdlg">
      <DialogHead title="Export Findings" onClose={exporting.close} disabled={exporting.busy} />
      <div class="srow"><div class="k">Status</div>
        <Segmented id="fx-status" options={FINDING_STATUSES} value={filter.status} disabled={exporting.busy}
          onPick={(status) => change(() => ({ status }))} />
      </div>
      <div class="srow"><div class="k">Workstream</div>
        <WorkstreamSelect id="fx-ws" value={workstream} choices={workstreams} disabled={exporting.busy}
          onPick={(ws) => change(() => ({ workstream: ws }))} />
      </div>
      <div class="srow"><div class="k">Reviewed</div><label class="xcheck">
        <input type="checkbox" id="fx-rev" checked={filter.reviewedOnly} disabled={exporting.busy}
          onChange={(e) => change(() => ({ reviewedOnly: checkedOf(e) }))} />
        <span>Reviewed findings only</span>
      </label></div>
      <ExportFoot countId="fx-count" goId="fx-go" word="finding" total={total} exporting={exporting} />
    </Modal>
  );
}

/**
 * Runs an export: the dialog closes with a toast when the file is written, stays as it was when the person cancels the
 * save, and shows the failure in its footer (with Retry) when the file could not be built. It can't close while it
 * runs.
 */
function useExport<Filter>(store: Store, initial: () => Filter, request: (filter: Filter) => WindowExportRequest) {
  const [session] = useState(() => exportSubmission(store, initial(), request));
  const [, redraw] = useState(0);
  const [error, setError] = useState('');
  const run = async () => {
    const pending = session.run();
    if (!pending) return;
    redraw((count) => count + 1);
    setError('');
    const written = await pending.finally(() => redraw((count) => count + 1));
    if (!written.ok) setError(written.error.message);
  };
  const change = (update: (filter: Filter) => Partial<Filter>) => {
    session.change(update);
    redraw((count) => count + 1);
  };
  return { busy: session.busy(), filter: session.current(), change, error, close: session.close, run };
}
type Exporting = Pick<ReturnType<typeof useExport>, 'busy' | 'error' | 'run'>;

/** The export's footer: how many rows it will hold (or why it failed), and the button that writes it */
function ExportFoot({ countId, goId, word, total, exporting }: {
  countId: string;
  goId: string;
  word: string;
  total: number;
  exporting: Exporting;
}) {
  const { error, busy, run } = exporting;
  return (
    <div class="xfoot">
      <span id={countId} class={error ? 'err' : ''} role={error ? 'alert' : undefined}>
        {error || plural(total, word)}
      </span>
      <span class="grow" />
      <button class="btn sm pri" type="button" id={goId} disabled={!total || busy} onClick={() => void run()}>
        {error ? 'Retry' : 'Export to Excel'}
      </button>
    </div>
  );
}

/** A row of buttons of which one is on, such as the status to export */
function Segmented<T extends string>({ id, options, value, disabled, onPick }: {
  id: string;
  options: readonly (readonly [T, string])[];
  value: T;
  disabled: boolean;
  onPick: (value: T) => void;
}) {
  return (
    <div class="seg" id={id}>
      {options.map(([key, label]) => (
        <button type="button" key={key} class={value === key ? 'on' : ''} disabled={disabled}
          onClick={() => onPick(key)}>{label}</button>
      ))}
    </div>
  );
}

/** The workstream to export, or all of them */
function WorkstreamSelect({ id, value, choices, disabled, onPick }: {
  id: string;
  value: string;
  choices: string[];
  disabled: boolean;
  onPick: (workstream: string) => void;
}) {
  const picked = (e: Event) => onPick(chosenOf(e));
  return (
    <select class="field" id={id} aria-label="Workstream" value={value} disabled={disabled} onChange={picked}>
      <option value="">All Workstreams</option>
      {choices.map((w) => <option key={w} value={w}>{w}</option>)}
    </select>
  );
}
