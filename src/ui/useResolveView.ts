import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { responseMergeView, watchResponseMerges } from '../app/drafting';
import { logOf, type VersionPick } from '../app/qaLog';
import { logVersionQueue } from '../app/qaView';
import {
  editResolveMerge, keptMergeSelection, mergeReply, showRequestedMerge,
  type resolveKeepRequest,
} from '../app/resolveSelection';
import { resolveReviewSelection } from '../app/resolveReviewSelection';
import { openResolve } from '../app/resolveWorkflow';
import { windowCatalog } from '../app/windowCatalog';
import { useAppState, useStore } from './hooks';

function useMergeDisplay(questionId: string) {
  const [value, setValue] = useState(() => keptMergeSelection(questionId));
  useEffect(() => {
    setValue(keptMergeSelection(questionId));
    return watchResponseMerges((id, error) => {
      if (id === questionId) setValue((before) => mergeReply(id, before, error));
    });
  }, [questionId]);
  return [value, setValue] as const;
}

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
  const [merged, setDisplay] = useMergeDisplay(questionId);
  const keptMerge = responseMergeView(questionId);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const pick = choices.pick(review);
  const setPick = (side: VersionPick) => {
    if (saving.current) return;
    choices.choose(review, side);
    redraw((count) => count + 1);
  };
  const merge = async (again = false) => {
    if (!review || saving.current) return;
    const result = await windowCatalog(store).dispatch({
      name: 'SelectResolveMerge', input: { dealId, ...review, again },
    });
    if (!result.ok || result.value.kind !== 'resolveMerge' || !result.value.choice) return;
    const selected = result.value.choice;
    setPick('merged');
    setDisplay((before) => showRequestedMerge(before, selected));
  };
  const edit = (text: string) => {
    if (!saving.current) setDisplay(editResolveMerge(questionId, merged, text));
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
    selection: { pick, setPick, merged, edit, side: choices.side, setSide, busy },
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
