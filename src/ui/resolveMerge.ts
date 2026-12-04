import { useEffect, useRef, useState } from 'preact/hooks';
import { responseMergeView, watchResponseMerges } from '../app/drafting';
import type { VersionPick } from '../app/qaLog';
import type { Store } from '../app/store';
import { windowCatalog } from '../app/windowCatalog';
import type { MergeSelection } from '../app/windowResponseMerge';

type ShownMerge = Omit<MergeSelection, 'again' | 'rev'> & { rev?: number };
type ShownConflict = Pick<ShownMerge, 'questionId' | 'seen' | 'rev'>;

function sameConflict(first: ShownConflict, second: ShownConflict) {
  return first.questionId === second.questionId && first.seen === second.seen && first.rev === second.rev;
}

export function useResolveMerge(
  store: Store, { dealId, questionId, seen, rev }: ShownMerge, onPick?: (pick: VersionPick | null) => void,
) {
  const [pick, select] = useState<VersionPick | null>(null);
  const [merged, setMerged] = useState({ text: '', busy: false, error: '' });
  const intent = useRef(0);
  const terminal = useRef(0);
  const conflict = useRef({ questionId, seen, rev });
  conflict.current = { questionId, seen, rev };

  const setPick = (next: VersionPick | null) => {
    intent.current++;
    select(next);
    onPick?.(next);
  };
  useEffect(() => {
    const view = responseMergeView(questionId);
    setMerged({ text: view.hasDraft ? view.draft!.text : '', busy: view.busy, error: '' });
    return watchResponseMerges((id, error) => {
      if (id !== conflict.current.questionId) return;
      terminal.current++;
      setMerged((previous) => ({
        text: responseMergeView(id).draft?.text ?? previous.text,
        busy: false,
        error: error === undefined ? '' : `No merged draft: ${error}`,
      }));
    });
  }, [questionId]);
  useEffect(() => () => { intent.current++; }, []);

  const mergeIt = async (again = false) => {
    if (rev === undefined) return;
    const selection = ++intent.current;
    const before = terminal.current;
    const result = await windowCatalog(store).dispatch({
      name: 'SelectResponseMerge', input: { dealId, questionId, seen, rev, again },
    });
    if (selection !== intent.current || !sameConflict(conflict.current, { questionId, seen, rev })) return;
    if (!result.ok || result.value.kind !== 'responseMerge') return;
    setPick('merged');
    // A model reply can arrive before the selection acknowledgment.
    if (before !== terminal.current) return;
    const outcome = result.value;
    setMerged((previous) => outcome.outcome === 'reuse'
      ? { text: outcome.text ?? previous.text, busy: outcome.busy, error: '' }
      : { ...previous, busy: true, error: '' });
  };
  const editMerged = (next: typeof merged) => {
    intent.current++;
    setMerged(next);
  };
  return { pick, setPick, merged, setMerged: editMerged, mergeIt };
}
