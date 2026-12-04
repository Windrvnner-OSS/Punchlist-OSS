import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type { keptFieldKeys } from '../app/conflictView';
import type { responseMergeView } from '../app/drafting';
import { typedResponse } from '../app/fieldDrafts';
import type { VersionPick } from '../app/qaLog';
import type { DisplayedMerge } from '../app/resolveSelection';
import type { qaKept } from '../app/state';
import { AI_LABEL } from '../control';
import { IMPORT_FIELDS, TEXT_MAX } from '../domain/importExport';
import { cellValue } from '../domain/logWrite';
import type { Question } from '../domain/model';
import { ChoiceHead, Stepper } from './choiceCards';
import { Modal } from './dialogs';
import { Icon } from './icons';
import type { useResolveView } from './useResolveView';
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

function LogVersionFields({ q, kept, others, which }: {
  q: Question; kept: KeptFields; others: KeptKeys; which: VersionSide;
}) {
  if (!others.length) return null;
  return <dl class="rsv-f">{others.map((key) => <div key={key}>
    <dt>{LABEL[key]}</dt><dd>{(which === 'app' ? cellValue(q, key) : kept[key]) || '—'}</dd>
  </div>)}</dl>;
}

function MergedLogFields({ q, kept, others, side, setSide, busy }: {
  busy: boolean; q: Question; kept: KeptFields; others: KeptKeys;
  side: (key: string) => VersionSide; setSide: (key: string, side: VersionSide) => void;
}) {
  if (!others.length) return null;
  return <div class="rsv-keep">{others.map((key) => <div key={key} class="rsv-kf">
    <span>{LABEL[key]}</span>
    <span class="seg">{(['app', 'log'] as const).map((value) => <button type="button" key={value} disabled={busy}
      class={side(key) === value ? 'on' : ''} aria-pressed={side(key) === value}
      title={value === 'app' ? 'As in the app' : 'As in the Q&A log'} onClick={() => setSide(key, value)}>
      {(value === 'app' ? cellValue(q, key) : kept[key]) || '—'}</button>)}</span>
  </div>)}</div>;
}

function mergedHeadingProps(picked: boolean) {
  return picked ? MERGED_RADIO : {};
}

function resolvedLogTip(question: Question) {
  return typedResponse(question) ? HANDED_TIP : undefined;
}

function MergedLogEditor({ picked, merged, busy, onInput }: {
  picked: boolean; busy: boolean; merged: DisplayedMerge; onInput: (text: string) => void;
}) {
  if (!picked) return null;
  return <>
    {merged.error && <p class="emptyline" role="alert">{merged.error}</p>}
    {/* Existing text stays visible under an error so the text Keep Selected would use remains in view. */}
    {(!merged.error || merged.text) && <textarea class={`rsv-r draftbox${limitClass(merged.text)}`}
      id="rsv-merged" aria-label="Merged response" dir="auto" disabled={busy || merged.busy} value={merged.text}
      maxLength={TEXT_MAX} title={limitTitle(merged.text)} onInput={(event) => onInput(event.currentTarget.value)} />}
  </>;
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
  }, [setPick, merge]);
  const lost = useMergedLogFocus(pick, merged);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.closest('.dlg')?.querySelector('.rsv-body')?.scrollTo({ top: 0 }); }, [questionId]);
  return { lost, ref };
}

export function LogVersionChoice({ q, kept, others, which, on, resp, text, setPick, busy }: {
  q: Question; kept: KeptFields; others: KeptKeys; which: VersionSide; on: boolean;
  resp: boolean; text: string; busy: boolean; setPick: (which: VersionSide) => void;
}) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    setPick(which);
  };
  const n = which === 'app' ? 1 : 2;
  return <div class="rsv-r" role="radio" tabIndex={0} aria-checked={on} aria-disabled={busy} data-pick={which}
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

type ResolveSelection = ReturnType<typeof useResolveView>['selection'];

export function MergeLogChoice({ selection, keptMerge, children }: {
  selection: ResolveSelection; keptMerge: ReturnType<typeof responseMergeView>;
  children?: ComponentChildren;
}) {
  const { pick, merged, edit, busy } = selection;
  const { draft, hasDraft } = keptMerge;
  const picked = pick === 'merged';
  return <>
    <ChoiceHead id="rsv-mhead" picked={picked} name="Merged" meta={mergeAttribution(merged.busy, draft, hasDraft)}
      {...mergedHeadingProps(picked)} />
    {children}
    <MergedLogEditor picked={picked} merged={merged} busy={busy} onInput={edit} />
  </>;
}

export function SelectedMergeFields({ q, kept, others, selection }: {
  q: Question; kept: KeptFields; others: KeptKeys; selection: ResolveSelection;
}) {
  const { pick, side, setSide, busy } = selection;
  if (pick !== 'merged') return null;
  return <MergedLogFields q={q} kept={kept} others={others} side={side} setSide={setSide} busy={busy} />;
}

export function ResolvedLog({ q }: { q: Question }) {
  return <p class="emptyline" id="rsv-done" title={resolvedLogTip(q)}>Resolved</p>;
}
