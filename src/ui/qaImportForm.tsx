/**
 * The Q&A import once a file is read: one row per choice (where the table is, which column holds what, what happens to
 * questions the deal already has), a preview of the first rows, what the import will overwrite, and the footer that
 * says what Import will do.
 */
import { fmtDate } from './hooks';
import { LeaveFoot } from './dialogs';
import { checkedOf, chosenOf } from './fieldValue';
import { showTip, hideTip } from './tip';
import { num, plural } from './counts';
import { titleStyle } from './titleStyle';
import { HeadingRowField } from './headingRowField';
import { IMPORT_FIELDS, type Mapping, type ImportField } from '../domain/importExport';
import type { ImportMode, QaPreviewRow } from '../app/qaImport';
import type { QaImportView } from '../app/qaImportFormSession';
import { SERVICE, AI_LABEL } from '../control';
import type { ImportChange } from '../app/transfer';
import type { Suggestion } from '../domain/qaMatch';
import type { SendQaIntent } from './qaImport';

const MERGE_TIP = 'Matched by wording, then by number';

type Table = NonNullable<QaImportView['table']>;
type ReadQa = QaImportView & { table: Table; mapping: Mapping };
type ImportPlan = QaImportView['plan'];

export function QaImportForm({ qa, send, restart, setRestart }: {
  qa: ReadQa;
  send: SendQaIntent;
  restart: boolean;
  setRestart: (value: boolean) => void;
}) {
  const { table, mapping, busy, mode, plan } = qa;
  const importing = busy === 'importing';
  const accept = ({ line, questionId }: Suggestion) => send({ kind: 'accept', line, questionId });
  return (
    <>
      <FileRow table={table} importing={importing} onChange={() => {
        setRestart(false);
        send({ kind: 'change' });
      }} onStartOver={() => setRestart(true)} />
      {qa.offerMakeLog && (
        <MakeLogRow makeLog={qa.makeLog} importing={importing}
          onPick={(checked) => send({ kind: 'makeLog', checked })} />
      )}
      <HeadingsRow qa={qa} send={send} />
      <ColumnsRow table={table} mapping={mapping} unapplied={qa.unapplied}
        importing={importing} onMap={(field, value) => send({ kind: 'column', field, value })} />
      <PreviewRow mapping={mapping} rows={plan.previewRows} shown={plan.fields} />
      <ModeRow mode={mode} importing={importing} onPick={(mode) => send({ kind: 'mode', mode })} />
      {mapping.response != null && (
        <AnsweredRow answered={qa.answered} importing={importing}
          onPick={(checked) => send({ kind: 'answered', checked })} />
      )}
      {mode === 'merge' && !!plan.preview?.changes.length && <ChangesRow changes={plan.preview.changes} />}
      {mode === 'merge' && !!plan.preview?.suggestions.length && (
        <SuggestionsRow disabled={importing} accept={accept} suggestions={plan.preview.suggestions}
          label="Could Match" id="im-suggest"
          heads={['Row', 'In the file', 'Could be']} button="Accept" />
      )}
      {mode === 'append' && !!plan.preview?.duplicates.length && (
        <SuggestionsRow disabled={importing} accept={accept} suggestions={plan.preview.duplicates}
          label="Already There" id="im-duplicates"
          heads={['Row', 'In the file', 'Same as']} button="Add Anyway" />
      )}
      {restart
        ? <LeaveFoot id="im-restart-ask" ask="Clear this import and start over?" go="Start Over"
          keep={() => setRestart(false)} leave={() => {
            setRestart(false);
            send({ kind: 'startOver' });
          }} />
        : <ImportFoot qa={qa} plan={plan} onImport={() => send({ kind: 'submit' })} />}
    </>
  );
}

/** The file's name and size, whether the model proposed its layout, and the "change" and "start over" links */
function FileRow({ table, importing, onChange, onStartOver }: {
  table: Table;
  importing: boolean;
  onChange: () => void;
  onStartOver: () => void;
}) {
  return (
    <div class="srow"><div class="k">File</div><div class="imfile">
      {table.name} · {plural(table.rowCount, 'row')}
      {table.proposedByAi ? ` · layout proposed by ${AI_LABEL}` : ''}{' '}
      <button type="button" class="linkb" id="im-back" disabled={importing} onClick={onChange}>change</button>{' '}
      <button type="button" class="linkb" id="im-restart" disabled={importing} onClick={onStartOver}>start over</button>
    </div></div>
  );
}

function MakeLogRow({ makeLog, importing, onPick }: {
  makeLog: boolean;
  importing: boolean;
  onPick: (on: boolean) => void;
}) {
  return (
    <div class="srow"><div class="k">Q&A log</div><label class="xcheck">
      <input type="checkbox" id="im-makelog" checked={makeLog} disabled={importing}
        onChange={(e) => onPick(checkedOf(e))} />
      <span>Make this the deal’s Q&A log</span>
    </label></div>
  );
}

/** Where the table is: its sheet and heading row, which the person can change or ask the model to find */
function HeadingsRow({ qa, send }: { qa: ReadQa; send: SendQaIntent }) {
  const { table, busy, wantedSheet, heading, canAsk } = qa;
  const importing = busy === 'importing';
  const sheet = (busy === 'reading' && wantedSheet) || table.sheet;
  return (
    <div class="srow"><div class="k">Headings</div><div class="imwhere">
      {table.offersSheet && <label><span>Sheet</span>
        <select class="field" id="im-sheet" aria-label="Sheet" value={sheet} disabled={importing}
          onChange={(e) => send({ kind: 'sheet', sheet: chosenOf(e) })}>
          {table.sheets.map((sheet) => <option key={sheet} value={sheet}>{sheet}</option>)}
        </select>
      </label>}
      {heading && <HeadingRowField id="im-header" view={heading} disabled={importing}
        onInput={(text) => send({ kind: 'heading', text })} />}
      {canAsk && (
        <button type="button" class="linkb" id="im-ask" disabled={!!busy} onClick={() => send({ kind: 'ask' })}>
          {busy === 'asking' ? `Asking ${SERVICE}` : `Ask ${SERVICE} to Find the Table`}
        </button>
      )}
    </div></div>
  );
}

/** Which of the file's columns holds each field. The question must have one; any other can be "not in file" */
function ColumnsRow({ table, mapping, unapplied, importing, onMap }: {
  table: Table;
  mapping: Mapping;
  unapplied: ImportField[];
  importing: boolean;
  onMap: (field: ImportField, column: number | null) => void;
}) {
  return (
    <div class="srow top"><div class="k">Columns</div><div class="immap">
      {IMPORT_FIELDS.map(([field, label]) => (
        <ColumnPick key={field} field={field} label={label} columns={table.columns} value={mapping[field]}
          unapplied={unapplied.includes(field)} importing={importing} onMap={onMap} />))}
    </div></div>
  );
}

function ColumnPick({ field, label, columns, value, unapplied, importing, onMap }: {
  field: ImportField;
  label: string;
  columns: string[];
  value: number | null;
  unapplied: boolean;
  importing: boolean;
  onMap: (field: ImportField, column: number | null) => void;
}) {
  const chosen = unapplied ? 'unapplied' : value == null ? '' : String(value);
  return (
    <label><span>{label}</span>
      <select class="field" aria-label={label} data-immap={field} disabled={importing}
        value={chosen} aria-invalid={unapplied || undefined} aria-describedby={unapplied ? 'im-line' : undefined}
        onChange={(event) => {
          const option = chosenOf(event);
          if (option !== 'unapplied') onMap(field, option === '' ? null : +option);
        }}>
        {unapplied && <option value="unapplied" disabled>Choose a Column</option>}
        {field === 'text' && !unapplied && <option value="">Choose a Column</option>}
        {/* Columns stay in file order, with “not in file” last. */}
        {columns.map((name, i) => <option key={i} value={String(i)}>{name || `(column ${i + 1})`}</option>)}
        {field !== 'text' && <option value="">— not in file —</option>}
      </select>
    </label>
  );
}

/** The first rows with a question, in the mapped columns */
function PreviewRow({ mapping, rows, shown }: {
  mapping: Mapping; rows: QaPreviewRow[]; shown: ImportPlan['fields'];
}) {
  return (
    <div class="srow top"><div class="k">Preview</div><div class="imprev"><table>
      <thead><tr>{shown.map(([field, label]) => <th key={field} data-k={field}>{titleStyle(label)}</th>)}</tr></thead>
      <tbody>{rows.length
        ? rows.map((row, i) => <tr key={i}>
          {shown.map(([field]) => {
            const value = previewCell(field, row, mapping);
            return <td key={field} title={value}>{value}</td>;
          })}
        </tr>)
        : <tr><td colSpan={shown.length || 1} class="emptyline" style="margin:0;padding:10px">
          No rows with a question
        </td></tr>}
      </tbody>
    </table></div></div>
  );
}

/**
 * A preview cell's words. A date shows as the import will read it, so one valid both ways shows the reading its
 * context chose; one that can't be read shows a dash.
 */
function previewCell(field: ImportField, row: QaPreviewRow, mapping: Mapping) {
  const value = String(row.cells[mapping[field]!] ?? '');
  if (field !== 'received' && field !== 'responded') return value;
  const iso = row.dates[field];
  if (iso) return fmtDate(iso);
  return value.trim() ? '—' : '';
}

/** What happens to questions the deal already has: merged, or added again as new */
function ModeRow({ mode, importing, onPick }: {
  mode: ImportMode;
  importing: boolean;
  onPick: (mode: ImportMode) => void;
}) {
  const tip = (e: Event) => showTip(e.currentTarget as HTMLElement, MERGE_TIP);
  const untip = (e: Event) => hideTip(e.currentTarget as HTMLElement);
  return (
    <div class="srow"><div class="k">Existing Questions</div><div class="seg">
      <button type="button" data-immode="merge" disabled={importing} class={mode === 'merge' ? 'on' : ''}
        aria-description={MERGE_TIP} onMouseEnter={tip} onMouseLeave={untip} onClick={() => onPick('merge')}>
        Merge
      </button>
      <button type="button" data-immode="append" disabled={importing} class={mode === 'append' ? 'on' : ''}
        onClick={() => onPick('append')}>Append as New</button>
    </div></div>
  );
}

function AnsweredRow({ answered, importing, onPick }: {
  answered: boolean;
  importing: boolean;
  onPick: (on: boolean) => void;
}) {
  return (
    <div class="srow"><div class="k">Responses</div><label class="xcheck">
      <input type="checkbox" id="im-answered" checked={answered} disabled={importing}
        onChange={(e) => onPick(checkedOf(e))} />
      <span>Mark questions that have a response as Answered</span>
    </label></div>
  );
}

/**
 * Rows listed with the question each is or could be, and one button each. Rows that matched no question could slot in
 * as a question (nothing is applied until the person accepts it; a row left alone is added as a new question). In an
 * append, rows that repeat a question are left out until the person adds them (#1676).
 */
function SuggestionsRow({ accept, suggestions, label, id, heads, button, disabled }: {
  accept: (suggestion: Suggestion) => void;
  suggestions: Suggestion[];
  label: string;
  id: string;
  heads: [string, string, string];
  button: string;
  disabled: boolean;
}) {
  return (
    <div class="srow top"><div class="k">{label}</div><div class="imprev imsug" id={id}><table>
      <thead><tr><th>{heads[0]}</th><th>{heads[1]}</th><th>{heads[2]}</th><th /></tr></thead>
      <tbody>
        {suggestions.map((s) => <tr key={s.line}>
          <td>{s.line}</td>
          <td title={s.text}>{s.text}</td>
          <td title={s.questionText}>Q{s.n}: {s.questionText}</td>
          <td><button class="btn sm" type="button" data-accept={s.line} disabled={disabled}
            onClick={() => accept(s)}>{button}</button></td>
        </tr>)}
      </tbody>
    </table></div></div>
  );
}

/** Every field a merge will overwrite, in the existing scrollable preview. */
function ChangesRow({ changes }: { changes: ImportChange[] }) {
  return (
    <div class="srow top"><div class="k">Will Overwrite</div><div class="imprev imchg" id="im-changes"><table>
      <thead><tr><th>Q</th><th>Field</th><th>Now</th><th>After Import</th></tr></thead>
      <tbody>
        {changes.map((change, i) => <tr key={i}>
          <td>{change.n}</td>
          <td>{change.field}{change.spacing ? ' (only spaces or line breaks)' : ''}</td>
          <td title={change.from}>{changeText(change, change.from)}</td>
          <td title={change.to}>{changeText(change, change.to)}</td>
        </tr>)}
      </tbody>
    </table></div></div>
  );
}

/** A value in the changes table as the Q&A page shows it: dates formatted, the status capitalized, a dash for none */
function changeText(change: { field: string }, value: string) {
  if (!value) return '—';
  if (change.field === 'Received' || change.field === 'Date') return fmtDate(value);
  if (change.field === 'Status') return value.charAt(0).toUpperCase() + value.slice(1);
  return value;
}

/** The footer: what Import will do (or why it can't), and the Import button */
function ImportFoot({ qa, plan, onImport }: { qa: ReadQa; plan: ImportPlan; onImport: () => void }) {
  const { error, warning, busy, canSubmit } = qa;
  const { dryError } = plan;
  const failed = !!(error || warning || dryError);
  const unread = !failed && !busy ? plan.unread : '';
  return (
    <div class="xfoot">
      <span id="im-line" class={failed ? 'err' : ''} role={failed ? 'alert' : undefined} {...unreadTipProps(unread)}>
        {footLine(qa, plan)}
      </span>
      <span class="grow" />
      <button class="btn sm pri" type="button" id="im-go" disabled={!canSubmit} onClick={onImport}>Import</button>
    </div>
  );
}

/** The footer line takes the focus and shows the unread dates and values on hover or focus, when there are some */
function unreadTipProps(unread: string) {
  if (!unread) return {};
  const off = (e: Event) => hideTip(e.currentTarget as HTMLElement);
  return {
    tabIndex: 0,
    'aria-description': unread,
    onMouseEnter: (e: MouseEvent) => showTip(e.currentTarget as HTMLElement, unread),
    onMouseLeave: off,
    onFocus: (e: FocusEvent) => showTip(e.currentTarget as HTMLElement, unread, 0),
    onBlur: off,
  };
}

/** The footer's words: what the dialog is doing, why it can't import, or what Import will do */
function footLine(qa: ReadQa, plan: ImportPlan) {
  if (qa.busy === 'asking') return `Asking ${SERVICE} where the table is`;
  if (qa.busy === 'reading') return 'Reading the file';
  if (qa.error) return qa.error;
  if (qa.warning) return qa.warning;
  if (qa.busy === 'importing') return 'Importing';
  if (qa.mapping.text == null) return 'Choose the question column';
  if (plan.dryError) return `Can’t import this file: ${plan.dryError}`;
  if (!plan.total) return 'No rows with a question';
  return importSummary(qa.mode, plan).join(' · ');
}

/** "Import 2,000 questions · 1,950 new · 50 existing will change", then what was left out or not read */
function importSummary(mode: ImportMode, plan: ImportPlan) {
  const { preview, total } = plan;
  return [
    `Import ${plural(total, 'question')}`,
    preview ? `${num(preview.created)} new` : '',
    preview && mode === 'merge' ? `${num(preview.updated)} existing will change` : '',
    preview?.restored ? `${num(preview.restored)} deleted brought back` : '',
    preview?.duplicates.length ? `${plural(preview.duplicates.length, 'row')} already there left out` : '',
    ...leftOutNotes(plan.leftOut),
  ].filter(Boolean);
}

/** The rows, dates and values the file holds that the import leaves out or could not read */
function leftOutNotes(prepared: ImportPlan['leftOut']): string[] {
  if (!prepared) return [];
  return [
    prepared.skipped ? `${plural(prepared.skipped, 'row')} without a question left out` : '',
    prepared.badDates ? `${plural(prepared.badDates, 'date')} not read` : '',
    prepared.unknownValues ? `${plural(prepared.unknownValues, 'value')} not recognized` : '',
  ].filter(Boolean);
}
