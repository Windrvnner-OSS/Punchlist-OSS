import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { keptFieldKeys, queuePosition } from '../app/conflictView';
import { editResponseMerge, responseMergeView, setResponseMergeSide, watchResponseMerges } from '../app/drafting';
import { typedResponse } from '../app/fieldDrafts';
import { logOf, type VersionPick } from '../app/qaLog';
import { logVersionQueue, nextLogVersion } from '../app/qaView';
import { qaKept } from '../app/state';
import { windowCatalog } from '../app/windowCatalog';
import { AI_LABEL } from '../control';
import { IMPORT_FIELDS, TEXT_MAX } from '../domain/importExport';
import { cellValue } from '../domain/logWrite';
import type { Question } from '../domain/model';
import { ChoiceHead, Stepper } from './choiceCards';
import { Modal } from './dialogs';
import { Icon } from './icons';
import { useAppState, useStore } from './hooks';
import { limitClass, limitTitle } from './limit';
import { titleStyle } from './titleStyle';

/** the cells' labels, in title style (labels are Title Case) */
const LABEL = Object.fromEntries(IMPORT_FIELDS.map(([k, label]) => [k, titleStyle(label)]));
LABEL.responded = 'Response Date';

/** resolved elsewhere: the merged response the person typed waits, not saved, in the response box (#939) */
const HANDED_TIP = 'Unsaved text is kept in the response box';
/** the merged response's heading, once picked: it is then the choice (its card is the box to edit) */
const MERGED_RADIO = { role: 'radio', 'aria-checked': true, tabIndex: 0, 'aria-label': 'Merged response' } as const;

type MergeCardProps = { drafted: string; busy: boolean; onMerge: (byKey: boolean) => void };

/** the third choice, unpicked: the offer to merge with the AI mark, or the merged response already drafted */
export function MergeCard({ drafted, busy, onMerge }: MergeCardProps) {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    onMerge(true);
  };
  const tip = drafted ? 'Pick the merged response (3)' : `The ${AI_LABEL} writes one response from both versions (3)`;
  return (
    <div class={`rsv-r ${drafted ? 'rsv-draft' : 'rsv-offer'}`} id="rsv-merge" role="radio" tabIndex={0}
      aria-checked={false} aria-disabled={busy} data-pick="merged" aria-keyshortcuts="3"
      aria-label={drafted ? 'Merged response' : 'Merge Both Versions'} title={tip}
      onClick={() => onMerge(false)} onKeyDown={onKey}>
      {drafted ? <div class="rsv-t" dir="auto">{drafted}</div> : <><b class="aim">{AI_LABEL}</b>Merge Both Versions</>}
    </div>
  );
}

type ResolveFootProps = {
  at: number; total: number; onStep: (by: number) => void;
  /** still to resolve on the deal, as it stands now: the position's tip */
  left: number;
  /** Draft Again, when the merged response is picked and the AI can merge */
  again: (() => void) | null; againOff: boolean;
  canKeep: boolean; picked: boolean; onKeep: () => void;
};

/** the foot: stepping beside Keep Selected, which steps on too (design B) */
export function ResolveFoot({ at, total, onStep, left, again, againOff, canKeep, picked, onKeep }: ResolveFootProps) {
  return (
    <div class="xfoot">
      <Stepper prefix="rsv" at={at} total={total} onStep={onStep}
        prevLabel="Previous" nextLabel="Next" posTitle={`${left.toLocaleString('en-US')} left to resolve`} />
      <span class="grow" />
      {again && <button type="button" class="btn sm" id="rsv-again" disabled={againOff} onClick={again}>
        Draft Again</button>}
      <button type="button" class="btn sm pri" id="rsv-keep" disabled={!canKeep}
        title={picked ? undefined : 'Pick a version (1 or 2)'} onClick={onKeep}>Keep Selected</button>
    </div>
  );
}

/** Show replies for the question on screen, including those requested before this dialog opened. */
function useDisplayedMerge(questionId: string) {
  const [merged, setMerged] = useState({ text: '', busy: false, error: '' });
  const current = useRef(questionId);
  current.current = questionId;
  useEffect(() => watchResponseMerges((id, error) => {
    if (id !== current.current) return;
    setMerged((m) => ({
      text: responseMergeView(id).draft?.text ?? m.text, busy: false,
      error: error === undefined ? '' : `No merged draft: ${error}`,
    }));
  }), []);
  return [merged, setMerged] as const;
}

function mergedResponseReady({ busy, text }: { busy: boolean; text: string }) {
  return !busy && !!text.trim();
}

type KeepInput = Extract<import('../app/windowQaLog').WindowQaLogRequest, { name: 'KeepQaLogVersion' }>['input'];

async function keepShownVersion(
  store: ReturnType<typeof useStore>, input: KeepInput, number: number,
  setBusy: (busy: boolean) => void, advance: () => void,
) {
  setBusy(true);
  const result = await windowCatalog(store).dispatch({ name: 'KeepQaLogVersion', input })
    .finally(() => setBusy(false));
  if (!result.ok) {
    store.toast(result.error.message, 'warn');
    return;
  }
  if (result.value.kind !== 'command') return;
  const description = {
    app: 'the app’s version kept', log: 'the log’s version taken', merged: 'merged response used',
  }[input.pick];
  store.toast(`Q${number}: ${description}`, 'done', { label: 'Undo', opId: result.value.opId });
  advance();
}

type DisplayedMerge = ReturnType<typeof useDisplayedMerge>[0];
type KeptFields = ReturnType<typeof qaKept>;
type KeptKeys = ReturnType<typeof keptFieldKeys>['others'];
type VersionSide = 'app' | 'log';

function useMergedLogFocus(pick: VersionPick | null, merged: DisplayedMerge) {
  // At 1024x640 the merged draft is below the two versions.
  useEffect(() => {
    if (pick === 'merged' && merged.text && !merged.busy) {
      document.querySelector('.rsv-m')?.scrollIntoView({ block: 'nearest' });
    }
  }, [merged.busy]);
  const lost = useRef(false);
  useEffect(() => {
    const active = document.activeElement;
    if (pick === 'merged' && (lost.current || !active || active === document.body)) {
      document.querySelector<HTMLElement>('#rsv-mhead')?.focus();
    }
    lost.current = false;
  }, [pick]);
  return lost;
}

function ignoreResolveShortcut(event: KeyboardEvent) {
  const typing = (event.target as HTMLElement | null)?.closest?.('textarea,input');
  return typing || event.ctrlKey || event.metaKey || event.altKey;
}

function pickResolveShortcut(event: KeyboardEvent, pick: (side: VersionSide) => void) {
  if (event.key !== '1' && event.key !== '2') return;
  event.preventDefault();
  pick(event.key === '1' ? 'app' : 'log');
}

export function isLogSide(value?: string): value is VersionSide {
  return value === 'app' || value === 'log';
}

export function canPickMergedSide(value: string | undefined, hasDraft: boolean) {
  return value === 'merged' && hasDraft;
}

function mergeAttribution(busy: boolean, draft: ReturnType<typeof responseMergeView>['draft'], has: boolean) {
  if (busy) return 'Drafting';
  if (!has) return '';
  const edited = !!draft?.ai && draft.text !== draft.ai;
  return `Drafted by ${AI_LABEL}${edited ? ', edited' : ''}`;
}

export function canKeepVersion(pick: VersionPick | null, busy: boolean, merged: DisplayedMerge, kept: KeptFields) {
  return !!pick && !busy && (pick !== 'merged' || mergedResponseReady(merged)) && Object.keys(kept).length > 0;
}

function LogVersionFields({ q, kept, others, which }: {
  q: Question; kept: KeptFields; others: KeptKeys; which: VersionSide;
}) {
  if (!others.length) return null;
  return <dl class="rsv-f">{others.map((key) => <div key={key}>
    <dt>{LABEL[key]}</dt><dd>{(which === 'app' ? cellValue(q, key) : kept[key]) || '—'}</dd>
  </div>)}</dl>;
}

function MergedLogFields({ q, kept, others, side, setSide }: {
  q: Question; kept: KeptFields; others: KeptKeys;
  side: (key: string) => VersionSide; setSide: (key: string, side: VersionSide) => void;
}) {
  if (!others.length) return null;
  return <div class="rsv-keep">{others.map((key) => <div key={key} class="rsv-kf">
    <span>{LABEL[key]}</span>
    <span class="seg">{(['app', 'log'] as const).map((value) => <button type="button" key={value}
      class={side(key) === value ? 'on' : ''} aria-pressed={side(key) === value}
      title={value === 'app' ? 'As in the app' : 'As in the Q&A log'} onClick={() => setSide(key, value)}>
      {(value === 'app' ? cellValue(q, key) : kept[key]) || '—'}</button>)}</span>
  </div>)}</div>;
}

function useResolveSelection(
  store: ReturnType<typeof useStore>, dealId: string, questionId: string, logAt?: KeepInput['seen'],
) {
  const [pick, setPick] = useState<VersionPick | null>(null);
  const [merged, setMerged] = useDisplayedMerge(questionId);
  const [fields, setFields] = useState<Record<string, 'app' | 'log'>>({});
  // a merged response drafted or typed for a question stays with it, so stepping on, Escape or closing never loses it:
  // the question opens with nothing picked (a choice is always the person's, made here and now), its merged response on
  // its card and the sides they set for it as they left them, until it is used
  // Another log update clears the pick so the person can review the newly shown versions.
  const seen = useRef(logAt);
  useEffect(() => {
    if (seen.current === logAt) return;
    seen.current = logAt;
    setPick(null);
  }, [logAt]);
  useEffect(() => {
    seen.current = logOf(store, dealId)?.last?.at;
    const { draft, hasDraft, busy, fields } = responseMergeView(questionId);
    setPick(null);
    setMerged({ text: hasDraft ? draft!.text : '', busy, error: '' });
    setFields(fields);
  }, [questionId]);
  return { pick, setPick, merged, setMerged, fields, setFields, seen };
}

function readKeptLogFields(state: Parameters<typeof qaKept>[0], question?: Question) {
  return question ? qaKept(state, question) : {};
}

function shownLogResponses(question: Question | undefined, kept: KeptFields) {
  return { appText: question?.response ?? '', logText: kept.response ?? '' };
}

function mergedHeadingProps(picked: boolean) {
  return picked ? MERGED_RADIO : {};
}

function resolvedLogTip(question: Question) {
  return typedResponse(question) ? HANDED_TIP : undefined;
}

function MergedLogEditor({ picked, merged, onInput }: {
  picked: boolean; merged: DisplayedMerge; onInput: (text: string) => void;
}) {
  if (!picked) return null;
  return <>
    {merged.error && <p class="emptyline" role="alert">{merged.error}</p>}
    {/* Existing text stays visible under an error so the text Keep Selected would use remains in view. */}
    {(!merged.error || merged.text) && <textarea class={`rsv-r draftbox${limitClass(merged.text)}`}
      id="rsv-merged" aria-label="Merged response" dir="auto" disabled={merged.busy} value={merged.text}
      maxLength={TEXT_MAX} title={limitTitle(merged.text)} onInput={(event) => onInput(event.currentTarget.value)} />}
  </>;
}

function selectedLogVersion(
  question: Question | undefined, pick: VersionPick | null, busy: boolean, merged: DisplayedMerge,
) {
  if (!question || !pick || busy || (pick === 'merged' && !mergedResponseReady(merged))) return null;
  return { question, pick };
}

export function useResolveView(dealId: string, questionId: string) {
  const store = useStore();
  const s = useAppState();
  const close = () => store.ui({ dialog: null });
  // the ones to step through, as they were when Resolve opened: one resolved keeps its place, so "3 of 112" holds still
  const [queue] = useState(() => logVersionQueue(store.get(), dealId, questionId));
  const at = queuePosition(queue, questionId, 0);
  const q = s.questions[questionId] as Question | undefined;
  const kept = readKeptLogFields(s, q);
  const log = logOf(store, dealId);
  const selection = useResolveSelection(
    store, dealId, questionId, log?.last?.at,
  );
  const [busy, setBusy] = useState(false);
  const go = (id: string | undefined) => {
    if (id) store.ui({ selectedQuestion: id, dialog: { kind: 'resolveQa', dealId, questionId: id } });
  };
  const { hasResponse: resp, others } = keptFieldKeys(kept);
  const { appText, logText } = shownLogResponses(q, kept);
  const hasKept = Object.keys(kept).length > 0;
  return {
    store, s, close, queue, at, q, kept, log, selection, busy, setBusy, go, resp, others, appText, logText, hasKept,
  };
}

export function keepSelectedVersion(
  view: ReturnType<typeof useResolveView>, dealId: string,
) {
  const { store, q, queue, at, close, go, busy, setBusy, selection } = view;
  const { pick, merged, fields, seen } = selection;
  const selected = selectedLogVersion(q, pick, busy, merged);
  if (!selected) return;
  const input = { dealId, questionId: selected.question.id, pick: selected.pick,
    merged: merged.text, fields, seen: seen.current };
  return keepShownVersion(store, input, selected.question.n, setBusy, () => {
    // Focus the next question's first version so the same shortcuts keep working.
    const next = nextLogVersion(store.get(), queue, at);
    if (!next) return close();
    go(next);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.rsvdlg [data-pick="app"]')?.focus());
  });
}

export function useResolveFocus(
  pick: VersionPick | null, merged: DisplayedMerge, questionId: string,
  setPick: (pick: VersionPick) => void, merge: () => void,
) {
  // 1 and 2 pick a version and 3 merges them, outside the merged text
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (ignoreResolveShortcut(e)) return;
      pickResolveShortcut(e, setPick);
      if (e.key === '3' && document.querySelector('#rsv-merge')) {
        e.preventDefault();
        merge();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  const lost = useMergedLogFocus(pick, merged);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.closest('.dlg')?.querySelector('.rsv-body')?.scrollTo({ top: 0 }); }, [questionId]);
  return { lost, ref };
}

export function LogVersionChoice({ q, kept, others, which, on, resp, text, setPick }: {
  q: Question; kept: KeptFields; others: KeptKeys; which: VersionSide; on: boolean;
  resp: boolean; text: string; setPick: (which: VersionSide) => void;
}) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    setPick(which);
  };
  const n = which === 'app' ? 1 : 2;
  return <div class="rsv-r" role="radio" tabIndex={0} aria-checked={on} data-pick={which}
    title={`Pick this version (${n})`} aria-keyshortcuts={String(n)}
    onClick={() => setPick(which)} onKeyDown={onKeyDown}>
    {resp && <div class="rsv-t" dir="auto">{text}</div>}
    <LogVersionFields q={q} kept={kept} others={others} which={which} />
  </div>;
}

export function ResolveShell({ q, close, heading, footer, children }: {
  q: Question; close: () => void; heading: RefObject<HTMLDivElement | null>;
  footer: ComponentChildren; children: ComponentChildren;
}) {
  return <Modal onClose={close} label={`Q${q.n}, two versions`} blur className="sdlg rsvdlg">
    <div class="shead" ref={heading}>
      <h2>Resolve Two Versions</h2>
      <button type="button" class="x" aria-label="Close" onClick={close}><Icon name="close" size={15} /></button>
    </div>
    <div class="rsv-body" onScroll={(event) => {
      event.currentTarget.classList.toggle('scrolled', event.currentTarget.scrollTop > 0);
    }}>
      <div class="rsv-q"><div class="rsv-k">Q{q.n}</div><div class="rsv-qt" dir="auto">{q.text}</div></div>
      {children}
    </div>
    {footer}
  </Modal>;
}

type ResolveSelection = ReturnType<typeof useResolveSelection>;

export function MergeLogChoice({ q, selection, keptMerge, children }: {
  q: Question; selection: ResolveSelection; keptMerge: ReturnType<typeof responseMergeView>;
  children?: ComponentChildren;
}) {
  const { pick, merged, setMerged } = selection;
  const { draft, hasDraft } = keptMerge;
  const picked = pick === 'merged';
  return <>
    <ChoiceHead id="rsv-mhead" picked={picked} name="Merged" meta={mergeAttribution(merged.busy, draft, hasDraft)}
      {...mergedHeadingProps(picked)} />
    {children}
    <MergedLogEditor picked={picked} merged={merged} onInput={(text) => {
      setMerged({ ...merged, text });
      editResponseMerge(q.id, text);
    }} />
  </>;
}

export function SelectedMergeFields({ q, kept, others, selection }: {
  q: Question; kept: KeptFields; others: KeptKeys; selection: ResolveSelection;
}) {
  const { pick, fields, setFields } = selection;
  if (pick !== 'merged') return null;
  return <MergedLogFields q={q} kept={kept} others={others} side={(key) => fields[key] ?? 'app'}
    setSide={(key, value) => setFields(setResponseMergeSide(q.id, fields, key, value))} />;
}

export function ResolvedLog({ q }: { q: Question }) {
  return <p class="emptyline" id="rsv-done" title={resolvedLogTip(q)}>Resolved</p>;
}
