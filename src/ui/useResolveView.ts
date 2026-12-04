import { useEffect, useRef, useState } from 'preact/hooks';
import { responseMergeView, setResponseMergeSide, watchResponseMerges } from '../app/drafting';
import { logOf, type VersionPick } from '../app/qaLog';
import { logVersionQueue } from '../app/qaView';
import {
  chooseShownVersion, editResolveMerge, keptMergeSelection, mergeReply, showRequestedMerge,
  resolveKeepRequest, shownVersionPick,
} from '../app/resolveSelection';
import { openResolve } from '../app/resolveWorkflow';
import { windowCatalog } from '../app/windowCatalog';
import { useAppState, useStore } from './hooks';

function useMergeDisplay(questionId: string) {
  const [value, setValue] = useState(() => keptMergeSelection(questionId));
  useEffect(() => {
    setValue(keptMergeSelection(questionId));
    return watchResponseMerges((id, error) => {
      if (id === questionId) setValue((before) => ({ ...before, merged: mergeReply(id, before.merged, error) }));
    });
  }, [questionId]);
  return [value, setValue] as const;
}

export function useResolveView(dealId: string, questionId: string) {
  const store = useStore();
  const s = useAppState();
  const [queue] = useState(() => logVersionQueue(store.get(), dealId, questionId));
  const log = logOf(store, dealId);
  const seen = log?.last?.at;
  const view = windowCatalog(store).resolveView(s, dealId, questionId, queue, seen);
  const { review } = view;
  const [choice, setChoice] = useState<ReturnType<typeof chooseShownVersion>>();
  useEffect(() => setChoice(undefined), [questionId, seen]);
  const [{ merged, fields }, setDisplay] = useMergeDisplay(questionId);
  const keptMerge = responseMergeView(questionId);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const pick = shownVersionPick(review, choice);
  const request = resolveKeepRequest(dealId, queue, review, choice, merged, fields);
  const setPick = (side: VersionPick) => {
    if (!saving.current) setChoice(chooseShownVersion(review, side));
  };
  const merge = async (again = false) => {
    if (!review || saving.current) return;
    const result = await windowCatalog(store).dispatch({
      name: 'SelectResolveMerge', input: { dealId, ...review, again },
    });
    if (!result.ok || result.value.kind !== 'resolveMerge' || !result.value.choice) return;
    const selected = result.value.choice;
    setPick('merged');
    setDisplay((before) => ({ ...before, merged: showRequestedMerge(before.merged, selected) }));
  };
  const edit = (text: string) => {
    if (!saving.current) setDisplay({ merged: editResolveMerge(questionId, merged, text), fields });
  };
  const setSide = (key: string, side: 'app' | 'log') => {
    if (!saving.current) setDisplay({ merged, fields: setResponseMergeSide(questionId, fields, key, side) });
  };
  const go = (id: string | undefined) => { if (id) openResolve(store, dealId, id); };
  const close = () => store.ui({ dialog: null });
  const keep = useKeepReviewedVersion(store, request, saving, setBusy);
  return {
    ...view, store, log, queue, close, go, keptMerge, merge, busy, keep, canKeep: !!request && !busy,
    selection: { pick, setPick, merged, edit, side: (key: string) => fields[key] ?? 'app', setSide, busy },
  };
}

function useKeepReviewedVersion(
  store: ReturnType<typeof useStore>, request: ReturnType<typeof resolveKeepRequest>,
  saving: { current: boolean }, setBusy: (busy: boolean) => void,
) {
  return async () => {
    if (saving.current || !request) return;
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
