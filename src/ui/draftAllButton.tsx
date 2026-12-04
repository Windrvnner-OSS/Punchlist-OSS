import { useContext } from 'preact/hooks';
import { windowCatalog } from '../app/windowCatalog';
import { ReadOnlyContext } from './editField';
import { useAppState, useStore } from './hooks';

export function DraftAllButton({ dealId, eligible }: { dealId: string; eligible: number }) {
  const store = useStore();
  const { ui } = useAppState();
  const ro = useContext(ReadOnlyContext);
  const batch = ui.batch;
  // every state in the same wrapper, so the button stays the same element and keeps the focus as its state changes
  // each state has a short label for a narrow window, so the controls stay on one row at 1024px with four-digit counts;
  // its name for a screen reader is the full sentence whatever the window
  if (batch && batch.dealId === dealId) return <span class="needs">
    <button class="btn sm pri" type="button" id="qa-draftall"
      aria-label={`Drafting ${batch.done} of ${batch.total}, ${batch.stopping ? 'stopping' : 'stop'}`}
      onClick={() => void windowCatalog(store).dispatch({ name: 'StopDraftAll', input: { dealId } })}>
      <span class="long">Drafting {batch.done} of {batch.total} · {batch.stopping ? 'Stopping' : 'Stop'}</span>
      <span class="short">{batch.stopping ? 'Stopping' : `${batch.done}/${batch.total} · Stop`}</span>
    </button>
  </span>;
  if (ui.confirmDraftAll) return <span class="needs">
    <button class="btn sm pri" type="button" id="qa-draftall"
      aria-label={`Draft ${eligible} question${eligible === 1 ? '' : 's'}, confirm`}
      onBlur={() => store.ui({ confirmDraftAll: false })}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        store.ui({ confirmDraftAll: false });
      }}
      onClick={() => void windowCatalog(store).dispatch({ name: 'ConfirmDraftAll', input: { dealId } })}>
      <span class="long">Draft {eligible} question{eligible === 1 ? '' : 's'} · confirm</span>
      <span class="short">Draft {eligible} · confirm</span>
    </button>
  </span>;
  // Disabled buttons explain why via their wrapper and to screen readers.
  const why = ro ?? (!eligible ? 'Nothing left to draft' : null);
  return <span class="needs" title={why ?? undefined}><button class="btn sm pri" type="button" id="qa-draftall"
    disabled={!!why} aria-description={why ?? undefined} onClick={() => store.ui({ confirmDraftAll: true })}><span
    class="long">Draft All Open</span><span class="short">Draft All</span></button></span>;
}
