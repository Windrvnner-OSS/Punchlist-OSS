/**
 * "Add all unresolved to Q&A" (linking design, section 13; mock-up link-ck-add). The checklist is read again, the fast
 * model phrases one question for each gap and open finding not asked about yet, in parts sized to what the service lets
 * it reply, and the preview lists them checked; open questions that may already ask one of them follow, unchecked, to be linked instead (a point is asked anew or
 * linked, never both). Nothing is written until Add, which reads the checklist again first and is one change with one Undo.
 * Points that still got no question after the backend's retries are counted at the footer's left, beside the count, "3 points
 * could not be drafted", with Retry for just those; when no point got one, nothing is offered and the footer says why.
 */
import { useEffect, useState } from 'preact/hooks';
import { useStore } from './hooks';
import { Icon } from './icons';
import { Modal } from './dialogs';
import type { Unresolved } from '../app/state';
import {
  chooseUnresolvedDraft, chooseUnresolvedLink,
  pruneUnresolvedChoices, serializeUnresolvedChoices, unresolvedChoices,
} from '../app/addUnresolvedChoices';
import { windowCatalog } from '../app/windowCatalog';
import {
  changedSinceShown, isUnreadChecklist, narrowUnresolved, selectUnresolved,
  type UnresolvedPreview,
} from '../app/addUnresolved';

const plural = (n: number) => `${n.toLocaleString('en-US')} question${n === 1 ? '' : 's'}`;

type UnresolvedRowsProps = {
  preview: UnresolvedPreview;
  draftPoints: ReadonlySet<string>;
  linkedPoints: ReadonlySet<string>;
  checkPoint: (key: string, on: boolean) => void;
  checkLink: (link: UnresolvedPreview['links'][number], on: boolean) => void;
};
const label = (point: Unresolved) => `${point.kind === 'finding' ? 'Finding' : 'Gap'} · ${point.what}`;

/** Keep showing the saved choice until the window catalog accepts the requested change. */
function requestedCheck(input: HTMLInputElement, kept: boolean) {
  const requested = input.checked;
  input.checked = kept;
  return requested;
}

function UnresolvedRows({ preview, draftPoints, linkedPoints, checkPoint, checkLink }: UnresolvedRowsProps) {
  return <>
    {preview.points.length > 0 && <div
      class="lgrp">New Questions <span>{preview.points.length.toLocaleString('en-US')}</span></div>}
    {preview.points.map((point) => <label class="lrow" key={point.key}>
      <input type="checkbox" checked={draftPoints.has(point.key)}
        onChange={(event) => checkPoint(point.key, requestedCheck(event.currentTarget, draftPoints.has(point.key)))} />
      <span class="lq">{point.text}<span class="lfor" title={label(point)}>{label(point)}</span></span>
    </label>)}
    {preview.links.length > 0 && <><div
      class="lgrp">Already Asked? <span>{preview.links.length.toLocaleString('en-US')}</span></div>
      {preview.links.map((link) => <label class="lrow" key={link.q.id}>
        <input type="checkbox" checked={linkedPoints.has(link.point.key)}
          onChange={(event) => checkLink(link, requestedCheck(event.currentTarget, linkedPoints.has(link.point.key)))}
        />
        <span class="lq"><b>Q{link.q.n}</b>{link.q.text}
          <span class="lfor" title={`Link to ${label(link.point)}`}>Link to {label(link.point)}</span>
        </span>
      </label>)}
    </>}
  </>;
}

type RetryOut = {
  ready: UnresolvedPreview | null;
  busy: boolean;
  setReady: (update: (preview: UnresolvedPreview | null) => UnresolvedPreview | null) => void;
};

/** Retry for the points that got no question: whether it runs, and why the last try failed (#1643). */
function useRetryOut(store: ReturnType<typeof useStore>, dealId: string, retry: RetryOut) {
  const { ready, busy, setReady } = retry;
  const [redo, setRedo] = useState(false);
  const [outWhy, setOutWhy] = useState('');
  const retryOut = async () => {
    if (!ready || redo || busy || !store.get().can.phrase) return;
    setRedo(true);
    const update = await windowCatalog(store).dispatch({
      name: 'RetryUnresolved',
      input: {
        dealId, points: ready.points.map(({ key, text }) => ({ key, text })), keys: ready.out.map(({ key }) => key),
      },
    }).finally(() => setRedo(false));
    setOutWhy(update.ok ? '' : update.error.message);
    if (update.ok && update.value.kind === 'action') {
      const { points, out } = update.value.data as Pick<UnresolvedPreview, 'points' | 'out'>;
      setReady((preview) => preview && { ...preview, points, out });
    }
  };
  return { redo, outWhy, retryOut };
}

/** The failed Retry's text as a tooltip, never an alert, on a wrapper with no box of its own (ui.css #au-why). */
function RetryWhy({ why, children }: { why: string; children: preact.ComponentChildren }) {
  return <span id="au-why" title={why || undefined}>{children}</span>;
}

/**
 * The preview being prepared: the checklist is read and the points phrased again whenever the deal or a retry changes.
 * `unread` is the failure's message when the app says the checklist read is the cause, else nothing (#1645).
 */
function usePreparedUnresolved(
  store: ReturnType<typeof useStore>,
  dealId: string,
  onReady: (preview: UnresolvedPreview) => void,
) {
  const [ready, setReady] = useState<UnresolvedPreview | null>(null);
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [unread, setUnread] = useState<string | undefined>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const wait = new AbortController();
    setError('');
    setUnread(undefined);
    setReady(null);
    void windowCatalog(store).dispatch({
      name: 'PrepareUnresolved', input: { dealId, progress: { count: setCount, signal: wait.signal } },
    }).then((result) => {
      if (wait.signal.aborted) return;
      if (result.ok) {
        if (result.value.kind !== 'unresolvedPrepared') return;
        setReady(result.value.preview);
        onReady(result.value.preview);
      } else {
        setError(result.error.message);
        if (isUnreadChecklist(result.error)) setUnread(result.error.message);
      }
    });
    return () => wait.abort();
  }, [dealId, tries]);
  return { ready, setReady, count, error, setError, unread, tries, setTries };
}

/** What is unchecked and what is linked, kept per deal so a stray click outside loses none of it. */
function useUnresolvedChoices(store: ReturnType<typeof useStore>, dealId: string) {
  const [choices, setChoices] = useState(() => unresolvedChoices(dealId));
  const keep = async (next: typeof choices) => {
    const result = await windowCatalog(store).dispatch({
      name: 'KeepUnresolvedChoices', input: { dealId, ...serializeUnresolvedChoices(next) },
    });
    if (result.ok) setChoices(next);
  };
  const syncChoices = (preview: UnresolvedPreview) => {
    void keep(pruneUnresolvedChoices(preview, unresolvedChoices(dealId)));
  };
  const checkLink = (link: UnresolvedPreview['links'][number], on: boolean) => {
    void keep(chooseUnresolvedLink(choices, link, on));
  };
  const checkPoint = (key: string, on: boolean) => {
    void keep(chooseUnresolvedDraft(choices, key, on));
  };
  return { choices, syncChoices, checkLink, checkPoint };
}

export function AddUnresolvedDialog({ dealId }: { dealId: string }) {
  const store = useStore();
  const [busy, setBusy] = useState(false);
  const { choices, syncChoices, checkLink, checkPoint } = useUnresolvedChoices(store, dealId);
  const { ready, setReady, count, error, setError, unread, tries, setTries } = usePreparedUnresolved(
    store, dealId, syncChoices,
  );
  const shut = () => { if (!busy) store.ui({ dialog: null }); };
  const { redo, outWhy, retryOut } = useRetryOut(store, dealId, { ready, busy, setReady });
  const selected = selectUnresolved(ready, choices.off, choices.linked);
  const { points: kept, links, draftPoints, linkedPoints } = selected;
  const run = async () => {
    if (busy || !ready || (!kept.length && !links.length)) return;
    setBusy(true);
    setError('');
    const outcome = await windowCatalog(store).dispatch({
      name: 'SubmitUnresolvedReview', input: { dealId, points: kept, links },
    }).finally(() => setBusy(false));
    if (!outcome.ok) {
      setError(outcome.error.message);
      return;
    }
    if (outcome.value.kind !== 'unresolvedApplied') return;
    const { result } = outcome.value;
    if (result.kind === 'added') {
      store.ui({ dialog: null });
    } else if (result.kind === 'changed') {
      setReady((current) => narrowUnresolved(current, result));
      const remaining = narrowUnresolved(ready, result);
      if (remaining) syncChoices(remaining);
      setError(changedSinceShown(result.count).message);
    } else setError(result.error.message);
  };
  const unreadList = !ready && unread !== undefined;
  const go = kept.length ? `Add ${plural(kept.length)}` : links.length ? `Link ${plural(links.length)}` : 'Add questions';
  return (
    <Modal onClose={shut} label="Add all unresolved to Q&A" blur className={`sdlg xdlg lnkdlg ${(!ready && !error) || (ready && ready.points.length + ready.links.length > 8) ? 'tall' : ''}`}>
      <div class="shead"><h2>Add All Unresolved to Q&amp;A</h2><button type="button" class="x" aria-label="Close"
        disabled={busy} onClick={shut}><Icon name="close" size={15} /></button></div>
      <div class="llist" id="au-list">
        {unreadList ? <p class="loadfail" id="au-failed">{unread}{' '}
          <button type="button" class="tundo" id="au-retry" onClick={() => setTries(tries + 1)}>Retry</button></p>
          : !ready ? <>{!error && <div class="lgrp">New Questions{count !== null &&
            <span>{count.toLocaleString('en-US')}</span>}</div>}{!error
            && Array.from({ length: 9 }, (_, i) => <div class="phrow" key={i}><span
              class="bx" /><span><i /><i /></span></div>)}</>
          : !ready.points.length && !ready.out.length && !ready.links.length ? <p class="emptyline" id="au-none">Every gap and open finding has a question.</p>
          : <UnresolvedRows preview={ready} draftPoints={draftPoints} linkedPoints={linkedPoints}
              checkPoint={checkPoint} checkLink={checkLink} />}
      </div>
      {/* an unreadable checklist leaves only Retry, in the line above: no footer with a button that can do nothing */}
      {!(!ready && error === unread) && <div class="xfoot"><span id="au-count" class={error ? 'err' : ''} role={error ? 'alert' : undefined}>{(!ready && error === unread ? '' : error) || (!ready ? (count ? `Phrasing ${plural(count)}` : '') : [kept.length && plural(kept.length), links.length && `${links.length.toLocaleString('en-US')} linked`].filter(Boolean).join(' · '))}</span>
        {/* points with no question, beside the count, where it stays in view however long the list */}
        <RetryWhy why={outWhy}>
        {ready && !error && ready.out.length > 0 && <span id="au-out">{kept.length || links.length ? '· ' : ''}{redo ? `Drafting ${ready.out.length.toLocaleString('en-US')} more…` : <>{ready.out.length.toLocaleString('en-US')} point{ready.out.length === 1 ? '' : 's'} could not be drafted. <button type="button" class="tundo" id="au-retry-out" disabled={busy} onClick={() => void retryOut()}>Retry</button></>}</span>}<span class="grow" />
        </RetryWhy>
        {error && !ready && !unreadList
          ? <button class="btn sm pri" type="button" id="au-retry" onClick={() => setTries(tries + 1)}>Retry</button>
          : <button class="btn sm pri" type="button" id="au-go" disabled={!ready || busy || (!kept.length && !links.length)} onClick={() => void run()}>{go}</button>}</div>}
    </Modal>
  );
}
