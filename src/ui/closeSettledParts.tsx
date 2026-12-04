import { useEffect, useRef, useState } from 'preact/hooks';
import { closeSettledAdmission } from '../app/closeSettledAdmission';
import type { settledPreview } from '../app/settledView';
import type { Store } from '../app/store';
import { submitWindowCloseSettled } from '../app/windowCloseSettledView';
import { windowCatalog } from '../app/windowCatalog';

export function useCloseSettledReview(store: Store, dealId: string) {
  const [review, setReview] = useState<{ receipt?: string; error?: string }>({});
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let mounted = true;
    setReview({});
    void windowCatalog(store).dispatch({ name: 'ReviewCloseSettled', input: { dealId } }).then((result) => {
      if (!mounted) return;
      if (!result.ok) setReview({ error: result.error.message });
      else if (result.value.kind === 'closeSettledReview') setReview({ receipt: result.value.receipt });
    });
    return () => { mounted = false; };
  }, [store, dealId, tries]);
  return { ...review, retry: () => setTries((count) => count + 1) };
}

export function useCloseSettledSubmit(store: Store, dealId: string, receipt: string | undefined) {
  const locked = useRef(false);
  const [submitted, setSubmitted] = useState<ReturnType<typeof settledPreview>>();
  const [outcome, setOutcome] = useState<Awaited<ReturnType<typeof submitWindowCloseSettled>>>();
  const submit = async (shown: ReturnType<typeof settledPreview>) => {
    if (locked.current || !receipt) return;
    const preview = closeSettledAdmission(store, dealId, shown);
    if (!preview.pickedIds.length) return;
    locked.current = true;
    setSubmitted(preview);
    setOutcome(undefined);
    try {
      setOutcome(await submitWindowCloseSettled(store, {
        name: 'SubmitCloseSettled', input: { receipt, questionIds: preview.pickedIds },
      }));
    } finally {
      locked.current = false;
      setSubmitted(undefined);
    }
  };
  return { submitted, outcome, submit, locked };
}

type CloseSettledListProps = Pick<ReturnType<typeof settledPreview>, 'close' | 'out'> & {
  off: ReadonlySet<string>;
  fresh: boolean;
  busy: boolean;
  failure?: string;
  onRetry(): void;
  onPick(id: string, checked: boolean): void;
};

export function CloseSettledList({ close, out, off, fresh, busy, failure, onRetry, onPick }: CloseSettledListProps) {
  return <div class="llist" id="cs-list">
    {failure !== undefined ? <p class="loadfail" id="cs-failed">{failure}{' '}
      <button type="button" class="tundo" id="cs-retry" onClick={onRetry}>Retry</button></p>
      : !fresh ? <><div class="lgrp">To Close</div>{Array.from({ length: 6 }, (_, i) => <div class="phrow"
        key={i}><span class="bx" /><span><i /><i /></span></div>)}</>
      : <>
        {close.length > 0 && <div class="lgrp">To Close <span>{close.length.toLocaleString('en-US')}</span></div>}
        {close.map(({ q, item, where }) => <label class="lrow" key={q.id}>
          <input type="checkbox" disabled={busy} checked={!off.has(q.id)} onChange={(event) =>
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
