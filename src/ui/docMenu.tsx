/**
 * The reading-mode document list: the documents under review (see conversationDocs), each once, with its
 * cited pages. Up to three pages sit beside the name; more flow on a line beneath, so a document cited
 * at many pages never squeezes its own name. Headings appear only when there is more than one group:
 * a deal conversation is grouped by the question asked, and a document opened from a follow-up answer
 * sits in its own group under that question.
 */
import { windowCatalog } from '../app/windowCatalog';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import type { DocRef } from '../app/conversations';
import { alternateDocumentPlaces, readingMenu, type ReadingMenuGroup } from '../app/citations';
import { DocName } from './docName';
import { CachedMark } from './cached';
import { ChoiceCheck } from './moreMenu';
import { useAppState, useStore } from './hooks';
import type { DocPlaceRef } from '../ports';

/**
 * Where else the same file sits, from its other places: each named by its folder, or by its own name when it
 * is in the document's own folder. The full paths are the tooltip.
 */
export function alsoIn(all: DocPlaceRef[]): { text: string; title: string } | null {
  const places = alternateDocumentPlaces(all);
  if (!places) return null;
  const { count, names, singleName, paths } = places;
  const text = singleName === null ? `Also in ${count} more folders: ${names.join(', ')}` : `Also in ${singleName}`;
  return { text, title: paths.map((path) => path.join(' › ')).join('\n') };
}

type RowProps = { g: ReadingMenuGroup; current: number; pick: (i: number) => void; dealId: string };
function DocRow({ g, current, pick, dealId }: RowProps) {
  const store = useStore(); const s = useAppState(); const deal = g.ref.dealId ?? dealId;
  useEffect(() => {
    void windowCatalog(store).dispatch({ name: 'LoadDocumentPlaces', input: { dealId: deal, docId: g.ref.docId } });
  }, [deal, g.ref.docId]);
  const also = alsoIn(s.places[`${deal}|${g.ref.docId}`] ?? []);
  const { selected, pickIndex, singlePage: single } = g;
  const pages = g.pages;
  const many = pages.length > 3;
  const buttons = pages.map((it) => <button type="button" role="menuitem" key={it.x.loc} class={`dm-p ${it.i === current ? 'on' : ''}`} aria-current={it.i === current ? 'page' : undefined} aria-label={`${g.ref.doc}, ${it.x.loc}`} onClick={(e) => { e.stopPropagation(); pick(it.i); }}>{it.x.loc || '—'}</button>);
  return (
    <div class={`dm-r ${selected ? 'on' : ''} ${many ? 'many' : ''} ${single ? 'single' : ''} ${also ? 'also' : ''}`}
      onClick={() => pick(pickIndex)}>
      {also ? <span class="nmw"><span class="nm"><DocName name={g.ref.doc} /><CachedMark doc={g.ref} /></span><span class="alsoat" title={also.title}>{also.text}</span></span>
        : <span class="nm"><DocName name={g.ref.doc} /><CachedMark doc={g.ref} /></span>}
      {!many && <span class="pgs">{buttons}</span>}
      <span class="dtk"><ChoiceCheck on={selected} /></span>
      {many && <span class="flow">{buttons}</span>}
    </div>);
}

export function DocMenu({ docs, index, aside, headed, pick, dealId }: { docs: DocRef[]; index: number | null; aside: DocRef | null; headed: boolean; pick: (i: number) => void; dealId: string }) {
  const root = useRef<HTMLDivElement>(null);
  // open with the page being read in view, however long the list is
  useLayoutEffect(() => { root.current?.querySelector('.dm-r.on')?.scrollIntoView({ block: 'nearest' }); }, []);
  const { sections: secs, current, multipleSections } = readingMenu(docs, index, aside);
  const titled = headed || multipleSections;
  return (
    <div class="docmenu dm" role="menu" ref={root}>{secs.map((sec) => (
      <div class="dm-sec" key={sec.key} role="group" aria-label={sec.title}>
        {titled && <div class="dm-h">{sec.title}</div>}
        {sec.groups.map((g) => <DocRow key={g.key} g={g} current={current} pick={pick} dealId={dealId} />)}
      </div>))}</div>);
}
