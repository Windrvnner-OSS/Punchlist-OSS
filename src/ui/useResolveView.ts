import { useMemo, useRef, useState } from 'preact/hooks';
import { responseMergeView } from '../app/drafting';
import { logOf, type VersionPick } from '../app/qaLog';
import { logVersionQueue } from '../app/qaView';
import { editResolveMerge, type resolveKeepRequest } from '../app/resolveSelection';
import { resolveReviewSelection } from '../app/resolveReviewSelection';
import { openResolve } from '../app/resolveWorkflow';
import { windowCatalog } from '../app/windowCatalog';
import { useAppState, useStore } from './hooks';
import { useResolveMerge } from './resolveMerge';

export function useResolveView(dealId: string, questionId: string) {
  const store = useStore();
  const s = useAppState();
  const [queue] = useState(() => logVersionQueue(store.get(), dealId, questionId));
  const log = logOf(store, dealId);
  const view = windowCatalog(store).resolveView(s, dealId, questionId, queue);
  const { review } = view;
  const choices = useMemo(() => resolveReviewSelection(dealId, questionId, queue),
    [dealId, questionId, queue]);
  const [, redraw] = useState(0);
  const keptMerge = responseMergeView(questionId);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const pick = choices.pick(review);
  const { merged, setMerged, setPick, mergeIt } = useResolveMerge(store, {
    dealId, questionId, seen: review?.seen ?? null, rev: view.q?.rev,
  }, (side) => {
    if (side && !saving.current) {
      choices.choose(review, side);
      redraw((count) => count + 1);
    }
  });
  const choose = (side: VersionPick) => {
    if (!saving.current) setPick(side);
  };
  const merge = (again = false) => {
    if (review && !saving.current) void mergeIt(again);
  };
  const edit = (text: string) => {
    if (!saving.current) setMerged(editResolveMerge(questionId, merged, text));
  };
  const setSide = (key: string, side: 'app' | 'log') => {
    if (saving.current) return;
    choices.setSide(key, side);
    redraw((count) => count + 1);
  };
  const go = (id: string | undefined) => { if (id) openResolve(store, dealId, id); };
  const close = () => store.ui({ dialog: null });
  const keep = useKeepReviewedVersion(store, () => choices.request(review), saving, setBusy);
  return {
    ...view, store, log, queue, close, go, keptMerge, merge, busy, keep, canKeep: !!choices.request(review) && !busy,
    selection: { pick, setPick: choose, merged, edit, side: choices.side, setSide, busy },
  };
}

function useKeepReviewedVersion(
  store: ReturnType<typeof useStore>, readRequest: () => ReturnType<typeof resolveKeepRequest>,
  saving: { current: boolean }, setBusy: (busy: boolean) => void,
) {
  return async () => {
    if (saving.current) return;
    const request = readRequest();
    if (!request) return;
    saving.current = true;
    setBusy(true);
    try {
      const result = await windowCatalog(store).dispatch(request);
      if (result.ok && result.value.kind === 'command' && result.value.nextQuestionId) {
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.rsvdlg [data-pick="app"]')?.focus());
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
}
