/** The firm's checklist shelf. */
import { useState } from 'preact/hooks';
import { versionsWord } from '../app/state';
import { useAppState, useStore, fmtDateTime } from './hooks';
import { Modal } from './dialogs';
import { ConflictView } from './conflict';
import { LAYER_NAMES } from '../domain/checklist';
import { checklistShelf } from '../app/checklistImport';
import { plural } from './counts';
import { Icon } from './icons';

export function FirmChecklistDialog() {
  const store = useStore();
  const state = useAppState();
  // each list is a record of its own: one in two versions is chosen between here, and the others carry on
  const [choosing, setChoosing] = useState<string | null>(null);
  const { sections, totals } = checklistShelf(state);
  const clash = choosing ? state.conflicts[choosing] : undefined;
  const close = () => store.ui({ firmChecklist: false });
  return (
    <Modal onClose={close} label="Firm’s checklist" blur className="sdlg imdlg">
      <div class="shead"><h2>Firm’s Checklist</h2>
        <button type="button" class="x" aria-label="Close" title="Close (Esc)" onClick={close}>
          <Icon name="close" size={15} />
        </button>
      </div>
      {clash ? <ConflictView conflict={clash} />
        : sections.map((section) => layerSection(setChoosing, section))}
      {clash ? <div class="xfoot" key="back"><span class="grow" />
        <button class="btn sm" type="button" id="fl-back" onClick={() => setChoosing(null)}>Back</button>
      </div> : <div class="xfoot" key="lists">
        {totals.lists > 0 && <span id="fl-count">{plural(totals.lists, 'list')} · {plural(totals.items, 'item')}</span>}
      </div>}
    </Modal>
  );
}

type ShelfSection = ReturnType<typeof checklistShelf>['sections'][number];

function layerSection(choose: (id: string) => void, { layer, rows, count }: ShelfSection) {
  const noneTip = layer === 'broad'
    ? 'Deals are checked against their own lists only'
    : `A deal with a ${LAYER_NAMES[layer].one.toLowerCase()} is checked without one`;
  return (
    <div class="fl-sec" key={layer} data-layer={layer}>
      <div class="fl-h"><b>{LAYER_NAMES[layer].many}</b>
        {layer !== 'broad' && count > 0 && <span class="c">{count}</span>}
      </div>
      {count ? rows.map((row) => firmListRow(choose, row)) : <div class="fl-none" title={noneTip}>None yet</div>}
    </div>
  );
}

/** One list: its items, who brought it in and when, or that it is in two versions and waits for a choice */
function firmListRow(choose: (id: string) => void, { list, items, clash, versions }: ShelfSection['rows'][number]) {
  const shown = list.layer === 'broad' ? 'General' : list.name;
  return (
    <div class="fl-row" key={list.name} data-list={list.name}>
      <span class="nm" title={shown}>{shown}</span>
      {clash ? <>
        <span class="meta"><span class="cf">{versionsWord(versions)}</span></span>
        <button type="button" class="linkb" data-choose={list.name}
          onClick={() => choose(clash.id)}>Choose…</button>
      </> : <>
        <span class="meta">{plural(items, 'item')} · {list.by}, {fmtDateTime(list.at)}</span>
      </>}
    </div>
  );
}
