/**
 * Closing the questions the checklist has settled (decisions: "Close this question"; linking design, section 13). The app
 * never closes a question by itself: the Q&A page offers one line, which opens a preview, and a question whose item is
 * settled offers Close this question in its panel. Both are one change with Undo.
 */
import { useMemo, useState } from 'preact/hooks';
import { useAppState, useStore } from './hooks';
import { Icon } from './icons';
import { Modal } from './dialogs';
import {
  CloseSettledFooter, CloseSettledList, useCloseSettledReview, useCloseSettledSubmit,
} from './closeSettledParts';
import { setSettledPick, uncheckedSettledPicks } from '../app/closeSettledPicks';
import { closeThisSettledQuestion } from '../app/windowCloseSettledView';
import { settledChecklistAvailable, settledPreview, settledQuestionCount, settledQuestionIds, unreadChecklist }
  from '../app/settledView';
import type { Settled } from '../app/state';
import type { Question } from '../domain/model';

/** The line above the Q&A table, while any question not closed has its item settled. */
export function SettledLine({ dealId }: { dealId: string }) {
  const store = useStore(); const s = useAppState();
  const n = useMemo(() => settledQuestionCount(s, dealId),
    [s.questions, s.checklists[dealId], s.findings, s.conflicts, s.dealLoad[dealId], s.items]);
  if (!n) return null;
  return <p class="loadfail qnote" id="qa-settled" role="status">{n === 1 ? 'One open question is' : `${n.toLocaleString('en-US')} open questions are`} settled on the checklist. <button type="button" class="tundo" id="qa-settled-review" onClick={() => store.ui({ dialog: { kind: 'closeSettled', dealId } })}>Review</button></p>;
}

/**
 * The preview. It reads the checklist again first, so what it offers is how the items stand now; a question that was
 * offered and no longer is, and a question in two versions, are named under Left out. Each question can be unchecked.
 */
export function CloseSettledDialog({ dealId }: { dealId: string }) {
  const store = useStore();
  const s = useAppState();
  const [offered] = useState(() => settledQuestionIds(store.get(), dealId));
  const [off, setOff] = useState(() => uncheckedSettledPicks(store, dealId));
  const { receipt, error, retry } = useCloseSettledReview(store, dealId);
  const { submitted, outcome, submit, locked } = useCloseSettledSubmit(store, dealId, receipt);
  const busy = submitted !== undefined;
  const fresh = receipt !== undefined;
  const failure = error ?? (fresh && !busy && !settledChecklistAvailable(s, dealId)
    ? unreadChecklist(s, dealId) : undefined);
  const preview = useMemo(() => settledPreview(s, dealId, offered, off),
    [s.questions, s.checklists[dealId], s.findings, s.conflicts, s.dealLoad[dealId], s.items, offered, off]);
  const { close, out, pickedIds } = submitted ?? preview;
  const shut = () => { if (!locked.current) store.ui({ dialog: null }); };
  const failed = failure !== undefined;
  return (
    <Modal onClose={shut} label="Close settled questions" blur className={`sdlg xdlg lnkdlg ${!failed && (!fresh || close.length + out.length > 8) ? 'tall' : ''}`}>
      <div class="shead"><h2>Close Settled Questions</h2><button type="button" class="x" aria-label="Close"
        disabled={busy} onClick={shut}><Icon name="close" size={15} /></button></div>
      <CloseSettledList close={close} out={out} off={off} fresh={fresh} busy={busy}
        failure={failure} onRetry={retry} onPick={(id, checked) => {
          if (!locked.current) setOff(setSettledPick(store, dealId, id, checked));
        }} />
      {!failure && <CloseSettledFooter count={pickedIds.length}
        moved={outcome?.kind === 'changed' ? outcome.count : 0}
        error={outcome?.kind === 'failed' ? outcome.message : ''} fresh={fresh}
        busy={busy} onClose={() => void submit(preview)} />}
    </Modal>
  );
}

/**
 * Close this question, in the open question's panel beside Draft from documents, while its item is settled. What settled
 * it is the tooltip, after the button's full name (a short window shows "Close Q3"); the page number is kept with its "p."
 * so it never stands alone on a line.
 */
export function CloseThisQuestion({ q, ro, settled }: { q: Question; ro: string | null; settled: Settled }) {
  const store = useStore();
  const { item, where } = settled;
  const evidence = where === 'finding closed' ? 'its finding was closed'
    : `satisfied · ${where.replace(/ /g, (space, index) => (index > where.lastIndexOf(',') ? ' ' : space))}`;
  const tip = ro ?? `Close this question · ${item}: ${evidence}`;
  // why it is off, on a read-only deal, is on the wrapper: a disabled button takes no pointer
  return <span class="needs" id="q-close-wrap" title={ro ?? undefined}><button type="button" class="btn sm"
    id="q-close-settled" disabled={!!ro} title={tip} onClick={() => void closeThisSettledQuestion(store, q)}><span
    class="long">Close This Question</span><span class="short">Close Q{q.n}</span></button></span>;
}
