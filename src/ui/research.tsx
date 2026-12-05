import { Icon } from './icons';
import { useStore } from './hooks';
import { AI_LABEL } from '../control';
import { DocName } from './docName';
import { useDrafts } from './drafts';
import { currentDraft, draftDate, newerThan, sourceChips } from '../app/citations';
import { docKey, type Source } from '../domain/model';

/** an earlier draft's date beside its citation, the newest named in the tooltip */
function DraftOf({ dealId, docId }: { dealId: string; docId: string }) {
  const drafts = useDrafts(dealId, docId);
  const newer = newerThan(drafts, docId);
  const me = currentDraft(drafts, docId);
  return newer && me ? <span class="dr" title={`An earlier draft; the newest is ${draftDate(newer, true)}`}>{draftDate(me)}</span> : null;
}

/** a page read from a blackline: the AI's reading of its markup, not the text itself */
const READING_TIP = `From a blackline: the ${AI_LABEL}'s reading of its markup. Check this page.`;

/**
 * The sources as compact one-line chips, one per page cited, in their order: under an answer, and above a finding's
 * or a question's text so every chat shows its sources the same way.
 */
export function SourceChips({ sources, onOpen, dealId }: {
  sources: Source[]; onOpen?: (s: Source) => void; dealId?: string;
}) {
  const chips = sourceChips(sources);
  if (!chips.length) return null;
  return (
    <div class="rsch-chips">
      {chips.map((s) => (
        <button type="button" class="rsch-chip" key={`${docKey(s)}|${s.loc}`} onClick={() => onOpen?.(s)}
          aria-label={`Open ${s.doc}${s.loc ? `, ${s.loc}` : ''}`}>
          <Icon name="doc" size={13} /><DocName name={s.doc} />{s.loc && <em>{s.loc}</em>}
          {s.reading && <span class="rdg" title={READING_TIP}>reading</span>}
          {(s.dealId ?? dealId) && <DraftOf dealId={(s.dealId ?? dealId)!} docId={s.docId} />}
        </button>
      ))}
    </div>
  );
}
