/**
 * The reading-mode document list: the documents under review (see conversationDocs), each once, with its
 * cited pages. Up to three pages sit beside the name; more flow on a line beneath, so a document cited
 * at many pages never squeezes its own name. Headings appear only when there is more than one group:
 * a deal conversation is grouped by the question asked, and a document opened from a follow-up answer
 * sits in its own group under that question.
 */
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { DocRef } from '../app/conversations';
import { readingMenu, type ReadingMenuGroup } from '../app/citations';
import { DocName } from './docName';
import { CachedMark } from './cached';
import { ChoiceCheck } from './moreMenu';

type RowProps = { g: ReadingMenuGroup; current: number; pick: (i: number) => void };
function DocRow({ g, current, pick }: RowProps) {
  const { selected, pickIndex, singlePage: single } = g;
  const pages = g.pages;
  const many = pages.length > 3;
  const buttons = pages.map((it) => <button type="button" role="menuitem" key={it.x.loc} class={`dm-p ${it.i === current ? 'on' : ''}`} aria-current={it.i === current ? 'page' : undefined} aria-label={`${g.ref.doc}, ${it.x.loc}`} onClick={(e) => { e.stopPropagation(); pick(it.i); }}>{it.x.loc || '—'}</button>);
  return (
    <div class={`dm-r ${selected ? 'on' : ''} ${many ? 'many' : ''} ${single ? 'single' : ''}`}
      onClick={() => pick(pickIndex)}>
      <span class="nm"><DocName name={g.ref.doc} /><CachedMark doc={g.ref} /></span>
      {!many && <span class="pgs">{buttons}</span>}
      <span class="dtk"><ChoiceCheck on={selected} /></span>
      {many && <span class="flow">{buttons}</span>}
    </div>);
}

type MenuProps = {
  docs: DocRef[]; index: number | null; aside: DocRef | null; headed: boolean; pick: (i: number) => void;
};
export function DocMenu({ docs, index, aside, headed, pick }: MenuProps) {
  const root = useRef<HTMLDivElement>(null);
  // open with the page being read in view, however long the list is
  useLayoutEffect(() => { root.current?.querySelector('.dm-r.on')?.scrollIntoView({ block: 'nearest' }); }, []);
  const { sections: secs, current, multipleSections } = readingMenu(docs, index, aside);
  const titled = headed || multipleSections;
  return (
    <div class="docmenu dm" role="menu" ref={root}>{secs.map((sec) => (
      <div class="dm-sec" key={sec.key} role="group" aria-label={sec.title}>
        {titled && <div class="dm-h">{sec.title}</div>}
        {sec.groups.map((g) => <DocRow key={g.key} g={g} current={current} pick={pick} />)}
      </div>))}</div>);
}
