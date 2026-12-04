/**
 * Import an issues list into a deal's Findings. The person chooses the list (a PDF, a Word file or an email) or pastes
 * its text; it is attached to the deal as a chat attachment is, and the model reads its points and says which repeat
 * a finding already raised (open or closed) or an earlier point. Those are listed under "Already raised", each saying
 * what it joins, unless the person checks "Keep separate". Every other point is listed under "New findings", read
 * only, with the title and workstream the model gave it. Nothing is recorded until Import.
 */
import { useRef, useState } from 'preact/hooks';
import { useStore } from './hooks';
import { Icon } from './icons';
import { Modal, LeaveFoot } from './dialogs';
import { num, plural } from './counts';
import { FileInput, PasteNext, PasteRow, PickFileRow } from './fileDrop';
import { showTip, hideTip } from './tip';
import { issuesListTitle, pointsByList } from '../app/issuesList';
import type { Finding, ListPoint } from '../domain/model';
import type { IssuesForm, IssuesIntent } from '../app/windowIssuesImport';
import { windowCatalog } from '../app/windowCatalog';
import { useImportForm } from './useImportForm';
import { useKeptImportsReady, useFreshOnCrash } from './keptImports';

/** the files a list comes as; pasted text is the other way in */
const ACCEPT = '.pdf,.docx,.msg,.eml';

/** "#3 on issues list", or "#3, #41 on issues list" for a finding more than one point is on */
export const onListText = (marks: ListPoint[]) => `${marks.map((m) => `#${m.n}`).join(', ')} on issues list`;
/** a point's words cut to one line of the tooltip, at a word, ending in an ellipsis */
const oneLine = (t: string, most = 78) => (t.length <= most ? t : `${t.slice(0, most).replace(/\s+\S*$/, '')}…`);
/**
 * The hover on the mark: the list's name, then the point's words. One point has the tooltip's six lines for its words;
 * several have a line each, under their list's name, so every point shows some of its words.
 */
export const onListTip = (marks: ListPoint[]) => {
  if (marks.length === 1) return `${issuesListTitle(marks[0].list)}\n#${marks[0].n} · ${marks[0].text}`;
  const lines = ({ title, points }: ReturnType<typeof pointsByList>[number]) =>
    [title, ...points.map((mark) => `#${mark.n} · ${oneLine(mark.text)}`)];
  return pointsByList(marks).flatMap(lines).join('\n');
};

/** The mark on a finding's page: its points, with the list and their words on hover or focus. Plain text, as the list row's. */
export function OnListMark({ f }: { f: Finding }) {
  if (!f.onLists?.length) return null;
  const tip = (e: Event) => showTip(e.currentTarget as HTMLElement, onListTip(f.onLists!));
  const off = (e: Event) => hideTip(e.currentTarget as HTMLElement);
  return <> · <span class="ilh" id="f-onlists" tabIndex={0} aria-description={onListTip(f.onLists)} onMouseEnter={tip} onMouseLeave={off} onFocus={tip} onBlur={off}>{onListText(f.onLists)}</span></>;
}

/** The issues list import picks up where it was left on this PC: it waits the moment it takes to read what was kept */
export function IssuesListDialog({ dealId }: { dealId: string }) {
  const ready = useKeptImportsReady();
  const fresh = useFreshOnCrash();
  return !ready || fresh === 'gone' ? null : <IssuesListImport key={JSON.stringify([dealId, fresh])}
    dealId={dealId} fresh={fresh} />;
}

type IssuesView = IssuesForm['current']['view'];
type Send = (change: IssuesIntent) => void;

function IssuesListImport({ dealId, fresh }: { dealId: string; fresh: boolean }) {
  const { dispatch } = windowCatalog(useStore());
  const request = (id: string, change: IssuesIntent) => dispatch({ name: 'IssuesImport', input: { id, change } });
  const form = useImportForm(async () => {
    const result = await dispatch({ name: 'MountIssuesImport', input: { dealId, fresh } });
    if (result.ok && result.value.kind === 'issuesImportForm') return result.value.form;
  }, (id) => void request(id, { kind: 'unmount' }));
  if (!form) return null;
  const send: Send = (change) => { void request(form.id, change); };
  return <IssuesListSteps {...form.current} send={send} />;
}

function IssuesListSteps({ view, version, send }: { view: IssuesView; version: number; send: Send }) {
  const [ask, setAsk] = useState<'' | 'swap' | 'restart'>('');
  const { list, review, busy, error } = view;
  const close = () => send({ kind: 'close' });
  const reset = (kind: 'change' | 'startOver') => {
    setAsk('');
    send({ kind });
  };
  if (!list || !review) return <PickStep {...view} send={send} onClose={close} />;
  return (
    <Modal onClose={close} label="Import an issues list" blur className="sdlg imdlg ilf">
      <Head onClose={close} disabled={busy === 'importing'} />
      <div class="ilf-body" style={{ '--nw': `calc(${review.numberWidth}ch + .7em)` }}>
        <ListFileRow file={list.doc.doc} points={list.points.length} busy={!!busy}
          onChange={() => review.hasKept ? setAsk('swap') : reset('change')}
          onRestart={() => setAsk('restart')} />
        <IssuesPreview view={view} version={version} send={send} />
      </div>
      {ask === 'swap' ? <LeaveFoot id="il-swap" ask="Choose another list?" go="Choose"
        keep={() => setAsk('')} leave={() => reset('change')} />
        : ask === 'restart' ? <LeaveFoot id="il-restart-ask" ask="Clear this import and start over?" go="Start Over"
          keep={() => setAsk('')} leave={() => reset('startOver')} />
        : <div class="xfoot">
          <span id="il-line" class={error ? 'err' : ''} role={error ? 'alert' : undefined}>
            {error || (busy === 'importing' ? 'Importing' : plural(review.fresh.length, 'new finding'))}
          </span>
          <span class="grow" />
          <button class="btn sm pri" type="button" id="il-go" disabled={!!busy}
            onClick={() => send({ kind: 'submit', version })}>Import</button>
        </div>}
    </Modal>
  );
}

function IssuesPreview({ view, version, send }: { view: IssuesView; version: number; send: Send }) {
  const { raised, fresh } = view.review!;
  return <>
    {raised.length > 0 && <div class="srow top">
      <div class="k">Already Raised<span class="cnt">{num(raised.length)}</span></div>
      <div id="il-raised">{raised.map(({ at, point, label, words }) => (
        <div class="rv-row ilr" key={at}>
          <span class="n" title={`#${point.n}`}>#{point.n}</span>
          <div><div class="pt">{point.text}</div>
            <div class={`was ${view.kept.has(at) ? 'off' : ''}`}><i>{label}</i>{words}</div>
          </div>
          <label class="keep">
            <input type="checkbox" aria-label={`Keep #${point.n} separate`} disabled={view.busy === 'importing'}
              checked={view.kept.has(at)} onChange={(e) => send({
                kind: 'keep', at, version, checked: e.currentTarget.checked,
              })} />Keep separate
          </label>
        </div>
      ))}</div>
    </div>}
    {fresh.length > 0 && <div class="srow top">
      <div class="k">New Findings<span class="cnt">{num(fresh.length)}</span></div>
      <div id="il-new">{fresh.map(({ at, point }) => <div class="iln" key={at}>
        <span class="n" title={`#${point.n}`}>#{point.n}</span>
        <span class="t">{point.title}</span><span class="ws">{point.workstream}</span>
      </div>)}</div>
    </div>}
  </>;
}

type PickProps = Pick<IssuesView, 'paste' | 'error' | 'busy' | 'lines' | 'pick'> & { send: Send; onClose: () => void };

/** Step 1: choose a file or paste the list. */
function PickStep({ paste, error, busy, lines, pick, send, onClose }: PickProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const onFile = (file: File) => send({ kind: 'readFile', file, pick });
  const reading = busy === 'reading';
  const line = reading ? 'Reading the list' : lines ? plural(lines, 'line') : '';
  return (
    <Modal onClose={onClose} label="Import an issues list" blur className="sdlg imdlg ilf">
      <Head onClose={onClose} />
      <PickFileRow dropId="il-drop" errorId="il-error" error={error} onFile={onFile}>
        Drop a file here, or{' '}
        <button type="button" class="linkb" id="il-browse" onClick={() => fileRef.current?.click()}>
          choose a file…</button>
        <FileInput id="il-file" accept={ACCEPT} inputRef={fileRef} onFile={onFile} />
      </PickFileRow>
      <PasteRow id="il-paste" value={paste} onInput={(text) => send({ kind: 'setPaste', text, pick })} />
      <div class="xfoot"><span id="il-line">{line}</span><span class="grow" />
        <PasteNext id="il-paste-next" lines={lines} busy={reading}
          onNext={() => send({ kind: 'readPaste', text: paste, pick })} />
      </div>
    </Modal>
  );
}

interface FileRowProps {
  file: string;
  points: number;
  busy: boolean;
  onChange: () => void;
  onRestart: () => void;
}

/** The list's file, its points, change and start over. The end of the name stays in sight when it is cut: lists from
 * one counsel differ by their date. */
function ListFileRow({ file, points, busy, onChange, onRestart }: FileRowProps) {
  const name = issuesListTitle(file);
  return (
    <div class="srow"><div class="k">File</div><div class="ilfile">
      <span class="fnw" title={file}><span class="fn">{name.slice(0, -9)}</span><span>{name.slice(-9)}</span></span>
      <span class="c" id="il-count">{plural(points, 'point')}</span>
      <button type="button" class="linkb" id="il-change" disabled={busy} onClick={onChange}>change</button>
      <button type="button" class="linkb" id="il-restart" disabled={busy} onClick={onRestart}>start over</button>
      <span class="grow" />
    </div></div>
  );
}

const Head = ({ onClose, disabled }: { onClose: () => void; disabled?: boolean }) => (
  <div class="shead"><h2>Import an Issues List</h2><button type="button" class="x" aria-label="Close"
    disabled={disabled} onClick={onClose}><Icon name="close" size={15} /></button></div>
);
