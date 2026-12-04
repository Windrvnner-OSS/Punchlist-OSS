import type { HeadingRowDraft } from '../app/listRead';
import { num } from './counts';

type HeadingView = HeadingRowDraft['view'];

export function headingRowHint(id: string, { max, headerRow, reason: unused }: HeadingView) {
  const range = max === undefined ? 'Enter a whole row from 1' : `Enter a whole row from 1 to ${num(max)}`;
  const preview = `The preview uses row ${num(headerRow)}`;
  const reason = unused === 'range' ? range : unused === 'preview' ? preview : undefined;
  return { min: 1, reason, noteId: `${id}-unused` };
}

export function HeadingRowNote({ reason, noteId }: { reason?: string; noteId: string }) {
  return reason ? <span id={noteId} class="efstate fail" role="alert" title={reason}
    style={{ color: 'light-dark(var(--ink), var(--high))', cursor: 'default' }}>Not used</span> : null;
}

export function HeadingRowInput({ id, view, onInput }: {
  id: string;
  view: HeadingView;
  onInput: (value: string) => void;
}) {
  const { text, max } = view;
  const { min, reason, noteId } = headingRowHint(id, view);
  return (
    <label><span>Row</span>
      <input class="field" id={id} type="number" aria-label="Heading row" min={min} value={text}
        max={max} onInput={(event) => onInput(event.currentTarget.value)}
        aria-invalid={!!reason || undefined} aria-describedby={reason ? noteId : undefined} title={reason} />
      <HeadingRowNote reason={reason} noteId={noteId} />
    </label>
  );
}
