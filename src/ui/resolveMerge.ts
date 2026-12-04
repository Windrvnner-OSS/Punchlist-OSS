import { useEffect, useRef, useState } from 'preact/hooks';
import { responseMergeView, watchResponseMerges } from '../app/drafting';
import type { VersionPick } from '../app/qaLog';
import type { Store } from '../app/store';
import { windowCatalog } from '../app/windowCatalog';
import type { MergeSelection } from '../app/windowResponseMerge';

type ShownMerge = Omit<MergeSelection, 'again' | 'rev'> & { rev?: number; canMerge: boolean };
type ShownConflict = Pick<ShownMerge, 'questionId' | 'seen' | 'rev'>;

function sameConflict(first: ShownConflict, second: ShownConflict) {
  return first.questionId === second.questionId && first.seen === second.seen && first.rev === second.rev;
}

export function useResolveMerge(store: Store, { dealId, questionId, seen, rev, canMerge }: ShownMerge) {
  const [pick, select] = useState<VersionPick | null>(null);
  const [merged, setMerged] = useState({ text: '', busy: false, error: '' });
  const intent = useRef(0);
  const conflict = useRef({ questionId, seen, rev });
  conflict.current = { questionId, seen, rev };

  const setPick = (next: VersionPick | null) => {
    intent.current++;
    select(next);
  };
  useEffect(() => {
    const view = responseMergeView(questionId);
    setMerged({ text: view.hasDraft ? view.draft!.text : '', busy: view.busy, error: '' });
    return watchResponseMerges((id, error) => {
      if (id !== conflict.current.questionId) return;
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
    const view = responseMergeView(questionId);
    if (!again && (view.hasDraft || view.busy)) {
      setPick('merged');
      setMerged((previous) => ({
        text: view.draft?.text ?? previous.text, busy: view.busy, error: '',
      }));
      return;
    }
    if (!canMerge || view.busy) return;
    const selection = ++intent.current;
    setMerged((previous) => ({ ...previous, busy: true, error: '' }));
    const result = await windowCatalog(store).dispatch({
      name: 'SelectResponseMerge', input: { dealId, questionId, seen, rev, again },
    });
    if (!sameConflict(conflict.current, { questionId, seen, rev })) return;
    if (!result.ok) {
      setMerged((previous) => ({ ...previous, busy: false }));
      return;
    }
    if (selection === intent.current) select('merged');
  };
  const editMerged = (next: typeof merged) => {
    intent.current++;
    setMerged(next);
  };
  return { pick, setPick, merged, setMerged: editMerged, mergeIt };
}
