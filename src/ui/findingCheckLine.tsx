import { useContext, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { watchCheck } from '../app/checking';
import { checkLine } from '../app/dealCounts';
import { windowCatalog } from '../app/windowCatalog';
import { localYmd, type Deal } from '../domain/model';
import { ReadOnlyContext } from './editField';
import { fmtDate, useAppState, useStore } from './hooks';
import { hideTip, showTip } from './tip';

/**
 * Check again, shown on Overview under the three blocks only when a check is due: while one runs; when
 * the latest check did not finish, left something out, or its spot check disagreed with the quick results; and when
 * checklist items have not been checked yet. It names what a check covers (the checklist and the findings, not every
 * document). What the latest check left out stays until a later check clears it; after a spot check that disagreed,
 * the button runs the check in depth.
 */
export function CheckLine({ deal: d }: { deal: Deal }) {
  const store = useStore(); const s = useAppState(); const c = s.checks[d.id]; const ro = useContext(ReadOnlyContext);
  useEffect(() => {
    if (!s.dealCapabilities.checkAll) return;
    const dealId = d.id;
    return watchCheck({
      get: () => store.get(),
      subscribe: (update) => store.subscribe(update),
      poll: async () => {
        await windowCatalog(store).dispatch({ name: 'PollDealCheck', input: { dealId } });
      },
    }, dealId);
  }, [store, d.id, s.dealCapabilities.checkAll]);
  const on = (iso: string) => fmtDate(localYmd(iso));
  const count = (number: number, one: string, many: string) => `${number} ${number === 1 ? one : many}`;
  const items = c?.left?.items ? count(c.left.items, 'checklist item', 'checklist items') : '';
  const findings = c?.left?.findings ? count(c.left.findings, 'finding', 'findings') : '';
  const out = items && findings ? `${items} and ${findings}` : items || findings;
  const line = checkLine(s, d.id);
  const kind = line?.kind;
  const shared = line?.shared;
  // the names shown on hover go when the line no longer has them
  // the names go in the same frame as the line that named them, not a frame after it (#695)
  const lineRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!shared?.who && lineRef.current) hideTip(lineRef.current);
  }, [shared?.who]);
  const checking = `Checking the checklist and findings${c?.busy === 'deep' ? ' in depth' : ''}`;
  const spot = c?.at ? `${on(c.at)} spot` : 'Spot';
  const said = kind === 'running' ? shared?.text ?? checking
    : kind === 'failed' ? `The check on ${on(c!.failedAt!)} did not finish`
    : kind === 'left' ? `${on(c!.left!.at)} check left out ${out}`
    : kind === 'deep' ? `${spot} check disagreed with ${c!.offerDeep!.overturned} of its ${c!.offerDeep!.size} results`
    : kind === 'unchecked' ? `${count(line!.unchecked, 'checklist item', 'checklist items')} not checked yet` : '';
  // When the line goes, focus returns to the deal menu if the line held it.
  const had = useRef(false);
  useEffect(() => {
    if (said || !had.current) return;
    had.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      document.getElementById('deal-more')?.focus();
    }
  }, [!!said]);
  if (!s.dealCapabilities.checkAll || !said) return null;
  const { warn, deep, rest } = line!;
  return <div class="ovcheck" id="ov-check" onFocusIn={() => { had.current = true; }} onFocusOut={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) had.current = false;
  }}>
    <span ref={lineRef} class={`when ${warn ? 'warn' : ''}`} id="f-checked" role="status" {...whoTip(shared?.who)}>
      {warn && <i class="dot" aria-hidden="true" />}{said}
    </span>
    {/* A running check keeps the focused button in place. */}
    <span class="needs" title={ro ?? undefined}><button type="button" class="btn sm"
      id={deep ? 'f-check-deep' : rest ? 'f-check-left' : 'f-check'} disabled={!!ro}
      aria-disabled={c?.busy ? true : undefined} title={ro ?? undefined}
      onClick={() => void windowCatalog(store).dispatch({
        name: 'CheckEverything', input: { dealId: d.id, deep, onlyLeft: !!rest },
      })}>{c?.busy ? 'Checking' : deep
      ? 'Check Again in Depth' : rest ? `Check the ${rest} Left Out` : 'Check Again'}</button></span>
  </div>;
}


function whoTip(who: string | undefined) {
  if (!who) return {};
  return {
    tabIndex: 0,
    'aria-description': who,
    onMouseEnter: (event: MouseEvent) => showTip(event.currentTarget as HTMLElement, who),
    onMouseLeave: (event: MouseEvent) => hideTip(event.currentTarget as HTMLElement),
    onFocus: (event: FocusEvent) => showTip(event.currentTarget as HTMLElement, who, 0),
    onBlur: (event: FocusEvent) => hideTip(event.currentTarget as HTMLElement),
  };
}
