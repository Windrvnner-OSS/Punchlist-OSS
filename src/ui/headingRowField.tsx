import type { HeadingRowDraft } from '../app/listRead';
import { headingRowHint, HeadingRowNote } from './headingRowInput';

// #1739: The catalog owns the heading draft and returns the text and validation state to the input.
export function HeadingRowField({ id, view, disabled, onInput }: {
  id: string;
  view: HeadingRowDraft['view'];
  disabled: boolean;
  onInput: (value: string) => void;
}) {
  const { text, max } = view;
  const { reason, noteId } = headingRowHint(id, view);
  return (
    <label><span>Row</span>
      <input class="field" id={id} type="number" aria-label="Heading row" min={1} step={1} value={text}
        max={max} disabled={disabled} onInput={(e) => onInput(e.currentTarget.value)}
        aria-invalid={!!reason || undefined} aria-describedby={reason ? noteId : undefined} title={reason} />
      <HeadingRowNote reason={reason} noteId={noteId} />
    </label>
  );
}
