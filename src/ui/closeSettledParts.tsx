import { useEffect, useState } from 'preact/hooks';
import type { settledPreview } from '../app/settledView';
import type { Store } from '../app/store';
import { windowCatalog } from '../app/windowCatalog';

export function useCloseSettledReview(store: Store, dealId: string) {
  const [receipt, setReceipt] = useState<string>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let mounted = true;
    setReceipt(undefined);
    void windowCatalog(store).dispatch({ name: 'ReviewCloseSettled', input: { dealId } }).then((result) => {
      if (mounted && result.ok && result.value.kind === 'closeSettledReview') setReceipt(result.value.receipt);
    });
    return () => { mounted = false; };
  }, [store, dealId, tries]);
  return { receipt, retry: () => setTries(tries + 1) };
}

type CloseSettledListProps = Pick<ReturnType<typeof settledPreview>, 'close' | 'out'> & {
  off: ReadonlySet<string>;
  fresh: boolean;
  failure?: string;
  onRetry(): void;
  onPick(id: string, checked: boolean): void;
};

export function CloseSettledList({ close, out, off, fresh, failure, onRetry, onPick }: CloseSettledListProps) {
  return <div class="llist" id="cs-list">
    {failure !== undefined ? <p class="loadfail" id="cs-failed">{failure}{' '}
      <button type="button" class="tundo" id="cs-retry" onClick={onRetry}>Retry</button></p>
      : !fresh ? <><div class="lgrp">To Close</div>{Array.from({ length: 6 }, (_, i) => <div class="phrow"
        key={i}><span class="bx" /><span><i /><i /></span></div>)}</>
      : <>
        {close.length > 0 && <div class="lgrp">To Close <span>{close.length.toLocaleString('en-US')}</span></div>}
        {close.map(({ q, item, where }) => <label class="lrow" key={q.id}>
          <input type="checkbox" checked={!off.has(q.id)} onChange={(event) =>
            onPick(q.id, (event.currentTarget as HTMLInputElement).checked)} />
          <span class="lq"><b>Q{q.n}</b>{q.text}
            <span class="lfor" title={`${item} · ${where}`}>{item} · {where}</span>
          </span>
        </label>)}
        {out.length > 0 && <div class="lgrp">Left Out <span>{out.length.toLocaleString('en-US')}</span></div>}
        {out.map(({ q, why }) => <div class="lout" key={q.id}><b>Q{q.n}</b>{why}</div>)}
        {!close.length && !out.length && <p class="emptyline">No question is settled on the checklist now.</p>}
      </>}
  </div>;
}

const plural = (n: number) => `${n.toLocaleString('en-US')} question${n === 1 ? '' : 's'}`;

export function CloseSettledFooter({ count, moved, error, fresh, busy, onClose }: {
  count: number; moved: number; error: string; fresh: boolean; busy: boolean; onClose(): void;
}) {
  return <div class="xfoot"><span id="cs-count" class={moved || error ? 'err' : ''}
    role={moved || error ? 'alert' : undefined}>{error || (moved
      ? `${plural(moved)} changed since, so nothing was closed` : fresh ? plural(count)
        : '')}</span><span class="grow" /><button class="btn sm pri" type="button" id="cs-go"
    disabled={!fresh || !count || busy} onClick={onClose}>{count
      ? `Close ${plural(count)}` : 'Close Questions'}</button></div>;
}
