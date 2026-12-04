import { useState } from 'preact/hooks';
import { useStore } from './hooks';
import { Modal } from './dialogs';
import { Icon } from './icons';
import { windowCatalog } from '../app/windowCatalog';
import type { KeptLogDialog } from '../app/windowKeptLog';
import {
  changedKeptCells, keptRowTaken, LEAVE_KEPT_OUT, NEW_KEPT_ROW, unplacedKeptCount,
} from '../app/qaLogFile';

const shown = (value: string) => value.trim() ? value : '—';

export function PlaceKeptDialog({ receipt, asks, many }: KeptLogDialog) {
  const store = useStore();
  const [chose, setChose] = useState<(number | undefined)[]>(() => asks.map(() => undefined));
  const pick = (edit: number, target: number) => setChose((current) =>
    current.map((choice, index) => index === edit ? target : choice));
  const answer = async (choices: number[] | null) => {
    const result = await windowCatalog(store).confirm(receipt, choices
      ? { kind: 'placeKept', choices } : { kind: 'cancel' });
    if (!result.ok) store.toast(result.error.message, 'warn');
  };
  const title = many ? 'Where do these edits go?' : 'Where does this edit go?';
  const left = unplacedKeptCount(chose);
  return (
    <Modal onClose={() => answer(null)} label={title} blur className="sdlg pkdlg">
      <div class="shead">
        <h2 title={'Saved while the Q&A log was being updated. The rows read alike and '
          + 'nothing tells which one was edited'}>{title}</h2>
        <button type="button" class="x" id="pk-x" aria-label="Close" title="Close (Esc)" onClick={() => answer(null)}>
          <Icon name="close" size={15} />
        </button>
      </div>
      <div class="pkbody">
        {asks.map((a, i) => {
          const edit = changedKeptCells(a.cells).map((c) => `${c.heading}: ${shown(c.theirs)}`).join(' · ');
          const name = `pk-${i}`;
          return (
            <div class="pkask" key={i} id={name}>
              <div class="srow"><div class="k">Question</div><div class="pkv" title={a.question}>{a.question}</div></div>
              <div class="srow"><div class="k">Their Edit</div><div class="pkv" title={edit}>{edit}</div></div>
              <div class="srow top"><div class="k">Goes In</div>
                <div class="xlist pklist" role="radiogroup" aria-label="Goes in">
                  {a.rows.map((r, k) => {
                    const cells = a.cells.map((c) => `${c.heading}: ${shown(c.rows[k])}`).join(' · ');
                    return <label key={r.row} title={`Row ${r.line} · ${cells}`}>
                      <input type="radio" name={name} checked={chose[i] === k}
                        disabled={keptRowTaken(asks, chose, i, k)} onChange={() => pick(i, k)} />
                      <span class="pkrow">Row {r.line.toLocaleString('en-US')}</span>
                      <span class="pkcells">{cells}</span>
                    </label>;
                  })}
                  <label><input type="radio" name={name} checked={chose[i] === NEW_KEPT_ROW}
                    onChange={() => pick(i, NEW_KEPT_ROW)} />
                    <span class="pkrow">New row</span></label>
                  <label title="Kept in the archive copy only">
                    <input type="radio" name={name} checked={chose[i] === LEAVE_KEPT_OUT}
                      onChange={() => pick(i, LEAVE_KEPT_OUT)} />
                    <span class="pkrow">Leave out</span></label>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div class="xfoot"><span
        id="pk-count">{many ? (left ? `${left} of ${asks.length} to place` : `${asks.length} placed`)
        : ''}</span><span class="grow" /><button class="btn sm pri" type="button" id="pk-go" disabled={left > 0}
        onClick={() => answer(chose as number[])}>Update Log</button></div>
    </Modal>
  );
}
