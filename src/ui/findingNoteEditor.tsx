import type { FindingNote } from '../app/findingNote';
import { TEXT_MAX } from '../domain/importExport';

export function FindingNoteEditor({ note, change, dismiss, cancel, save }: {
  note: FindingNote;
  change: (note: FindingNote) => void;
  dismiss: () => void;
  cancel: () => void;
  save: () => void;
}) {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    requestAnimationFrame(() => document.getElementById('f-status')?.focus());
  };
  const focus = (element: HTMLTextAreaElement | null) => {
    if (!element || element.dataset.f) return;
    element.dataset.f = '1';
    element.focus();
  };
  return <div class="fnote" data-holds-work onKeyDown={onKey}>
    <div class="lbl">{note.status === 'open' ? 'Reopen' : 'Mark closed'}</div>
    <textarea maxLength={TEXT_MAX} id="fnote-text" rows={2} placeholder="Note (optional)" aria-label="Note"
      ref={focus} value={note.text} onInput={(event) => change({ ...note, text: event.currentTarget.value })} />
    <div class="cacts">
      <button type="button" class="btn sm pri" id="fnote-save" onClick={save}>Save</button>
      <button type="button" class="btn sm" onClick={cancel}>Cancel</button>
    </div>
  </div>;
}
