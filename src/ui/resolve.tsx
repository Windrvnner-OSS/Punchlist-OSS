/**
 * Resolve: a question in two versions with the Q&A log, side by side (the conflict-screen design). The
 * app's version and the log's; a person picks one (a click, or 1 and 2), or has a merged response drafted (Merge
 * Both Versions, or 3), and keeps the one selected. It steps on to the next one, with Undo, and through all of
 * them from one place. Cells other than the response (Status, Priority) are shown as fields in each version; picking a
 * version picks its fields too, and a merged response says per field which side it keeps.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { inTwoVersions } from '../app/qaView';
import { lastQuestionEditor, responseMergeView, selectResponseMerge } from '../app/drafting';
import { fmtDateTime, type useStore } from './hooks';
import { ChoiceHead } from './choiceCards';
import {
  canKeepVersion, canPickMergedSide, isLogSide, keepSelectedVersion, LogVersionChoice, MergeCard,
  MergeLogChoice, ResolveFoot, ResolveShell, ResolvedLog, SelectedMergeFields, useResolveFocus, useResolveView,
} from './resolveParts';

/** opens Resolve at a question, or at the first one */
export const openResolve = (store: ReturnType<typeof useStore>, dealId: string, questionId?: string) => {
  const first = questionId ?? inTwoVersions(store.get(), dealId)[0]?.id;
  if (!first) return;
  store.ui({ selectedQuestion: first, dialog: { kind: 'resolveQa', dealId, questionId: first } });
};

/** The log shows when it was read, and the app side shows who last edited the question. */
function useLastQuestionEditor(store: ReturnType<typeof useStore>, questionId: string, rev: number | undefined) {
  const [editor, setEditor] = useState('');
  useEffect(() => {
    let live = true;
    setEditor('');
    void lastQuestionEditor(store, questionId).then((actor) => {
      if (live) setEditor(actor);
    });
    return () => { live = false; };
  }, [questionId, rev]);
  return editor;
}

function focusResolveChoice(event: KeyboardEvent) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  const from = (event.target as HTMLElement).closest('[role="radio"]');
  if (!step || !from || event.ctrlKey || event.metaKey || event.altKey) return;
  const radios = (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="radio"]');
  let index = -1;
  const all = Array.from(radios, (radio, position) => {
    if (radio === from) index = position;
    return radio;
  });
  const to = all[(index + step + all.length) % all.length];
  if (!to) return;
  event.preventDefault();
  to.focus();
  return to.dataset.pick;
}

export function ResolveDialog({ dealId, questionId }: { dealId: string; questionId: string }) {
  const view = useResolveView(dealId, questionId);
  const { store, s, q, log, close, queue, at, go, busy, selection, kept, resp, others, appText, logText } = view;
  const { pick, setPick, merged, setMerged } = selection;
  const editor = useLastQuestionEditor(store, questionId, q?.rev);
  const mergeIt = (again = false) => {
    if (busy || !q) return;
    const choice = selectResponseMerge(store, q, logText, again);
    if (!choice) return;
    setPick('merged');
    setMerged((m) => ({ text: choice.busy ? m.text : choice.text, busy: choice.busy, error: '' }));
  };
  const mergeRef = useRef(mergeIt); mergeRef.current = mergeIt;
  const { lost, ref } = useResolveFocus(pick, merged, questionId, setPick, () => mergeRef.current());
  if (!q || !log?.last) return null;
  const keptMerge = responseMergeView(q.id);
  const { draft, hasDraft: has } = keptMerge;
  const arrows = (event: KeyboardEvent) => {
    const side = focusResolveChoice(event);
    if (isLogSide(side)) setPick(side);
    else if (canPickMergedSide(side, keptMerge.hasDraft)) {
      lost.current = true;
      mergeIt();
    }
  };
  const appWhen = [editor, fmtDateTime(q.updatedAt)].filter(Boolean).join(' · ');
  const version = (which: 'app' | 'log') => {
    const on = pick === which;
    return <div class="rsv-c" key={which}>
        <ChoiceHead picked={on} name={which === 'app' ? 'In the App' : 'In the Q&A Log'}
          meta={which === 'app' ? appWhen : fmtDateTime(log.last!.at)}
          metaTitle={which === 'app' ? 'When the question was last changed in the app'
            : 'When the Q&A log was last read'}
        />
        <LogVersionChoice q={q} kept={kept} others={others} which={which} on={on} resp={resp}
          text={which === 'app' ? appText : logText} setPick={setPick} />
    </div>;
  };
  return <ResolveShell q={q} close={close} heading={ref} footer={
      <ResolveFoot at={at} total={queue.length} left={inTwoVersions(s, dealId).length}
        onStep={(by) => go(queue[at + by])}
        again={pick === 'merged' && s.can.merge && Object.keys(kept).length ? () => mergeIt(true) : null}
        againOff={merged.busy || busy} canKeep={canKeepVersion(pick, busy, merged, kept)} picked={!!pick}
        onKeep={() => void keepSelectedVersion(view, dealId)} />
  }>
    {view.hasKept ? <>
          <div role="radiogroup" aria-label="Versions" onKeyDown={arrows}>
          <div class="rsv-two">{version('app')}{version('log')}</div>
          {(pick === 'merged' || has || (resp && s.can.merge)) && <div class="rsv-m">
            <MergeLogChoice q={q} selection={selection} keptMerge={keptMerge}>
            {pick !== 'merged' && <MergeCard drafted={has ? draft!.text : ''} busy={busy}
              onMerge={(byKey) => { lost.current = byKey; void mergeIt(); }} />}
            </MergeLogChoice>
          </div>}
          </div>
      <SelectedMergeFields q={q} kept={kept} others={others} selection={selection} />
    </> : <ResolvedLog q={q} />}
  </ResolveShell>;
}
