/**
 * What the check line says while other PCs share a check with this one (docs/architecture.md, Checks, and how PCs share
 * them). Another PC is named by the person signed in at it, as whoami gives it
 * ("jdoe@example.com"); when two PCs in the check have the same person name (two people of that name, or one person on
 * two PCs), the device id is added: "jdoe@example.com (LAPTOP-7Q4M)".
 * For several peers, the summary gives the count and `who` contains their names.
 */
import { PROVIDER } from '../control';
import type { CheckState, CheckSummary, Someone } from '../ports';
import type { Store } from './store';

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const count = (n: number) => WORDS[n] ?? String(n);
/** a PC as the person is told of it: the person, with the device id when it is needed to tell two apart; the device id alone when no person is known */
const nameOf = (x: Someone) => (!x.who ? x.pc : x.same ? `${x.who} (${x.pc})` : x.who);
/** names in a sentence: "A", "A and B", "A, B and C" */
export const listOf = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
/** "2:05 PM", with a no-break space so a wrapped line never leaves "PM" on its own */
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s(?=[AP]M$)/, '\u00a0');

/** Use the configured delay without shortening or rounding it in the waiting line (#450). */
const retryEvery = (ms: number) => {
  const minutes = ms % 60_000 === 0;
  const unit = minutes ? 'minute' : 'second';
  return new Intl.NumberFormat('en-US', { style: 'unit', unit, unitDisplay: 'long' })
    .format(ms / (minutes ? 60_000 : 1_000));
};

// #457: name the failed check part without blaming either the folder or the service.
function failureWaiting(why: NonNullable<NonNullable<CheckState['checking']>['why']>, until?: string) {
  const message = why.reason === 'other' ? `A check part failed. ${why.message}` : why.message;
  const stop = /[.!?]$/.test(message) ? '' : '.';
  const when = until ? `until ${time(until)}` : `every ${retryEvery(why.everyMs)}`;
  return { text: `${message}${stop} Retrying ${when}` };
}

/**
 * The summary and any peer names, or null when there is nothing to add to "Checking …".
 * In order: waiting for sign-in, retrying after a failure, a PC that stopped responding, waiting behind another PC's check,
 * checking with others. A part that waits names why, so the line never says the service is out of reach when it is the
 * sign-in that is missing.
 */
export function checkingSays(c: CheckState['checking'] | undefined, deep = false): { text: string; who?: string } | null {
  if (!c) return null;
  if (c.signIn) return { text: `Waiting for ${PROVIDER} sign-in. The check resumes once someone signs in` };
  if (c.why) return failureWaiting(c.why, c.retryUntil);
  if (c.retryUntil) return { text: `${PROVIDER} can’t be reached. Retrying until ${time(c.retryUntil)}` };
  if (c.away) return { text: `${PROVIDER} can’t be reached. The check resumes once ${PROVIDER} is back` };
  if (c.quiet.length === 1) { const q = c.quiet[0]; return { text: `${!q.who ? q.pc : q.same ? `${q.who}’s PC ${q.pc}` : `${q.who}’s PC`} stopped responding at ${time(q.since)}. This PC is taking over its share` }; }
  if (c.quiet.length > 1) { const n = count(c.quiet.length); return { text: `${n.charAt(0).toUpperCase()}${n.slice(1)} other PCs stopped responding. This PC is taking over their share`, who: listOf(c.quiet.map(nameOf)) }; }
  if (c.waitingFor) { const w = c.waitingFor; return { text: !w.who ? `Waiting for the check on ${w.pc} to finish` : w.same ? `Waiting for ${w.who}’s check on ${w.pc} to finish` : `Waiting for ${w.who}’s check to finish` }; }
  const what = `Checking the checklist and findings${deep ? ' in depth' : ''}`;
  if (c.with.length === 1) return { text: `${what} with ${nameOf(c.with[0])}` };
  if (c.with.length > 1) return { text: `${what} with ${count(c.with.length)} others`, who: listOf(c.with.map(nameOf)) };
  return null;
}


export const CHECK_UNFINISHED = 'The check did not finish. Findings already marked stay marked';

function checkCounts({ toReassess, newFindings }: CheckSummary): string {
  const bits = [toReassess ? `${toReassess} to update` : 'nothing to update'];
  if (newFindings) bits.push(`${newFindings} new ${newFindings === 1 ? 'finding' : 'findings'}`);
  return bits.join(', ');
}

function uncheckedWork(unchecked: CheckSummary['unchecked']): string {
  if (!unchecked) return '';
  const omitted: string[] = [];
  if (unchecked.items > 0) {
    omitted.push(`${unchecked.items} checklist ${unchecked.items === 1 ? 'item' : 'items'}`);
  }
  if (unchecked.findings > 0) {
    omitted.push(`${unchecked.findings} ${unchecked.findings === 1 ? 'finding' : 'findings'}`);
  }
  return omitted.join(' and ');
}

/** The incomplete check message used by the action and the unread-folder toast. */
export function incompleteCheckMessage(summary: CheckSummary): string | undefined {
  const unread = summary.unread ?? [];
  const omitted = uncheckedWork(summary.unchecked);
  if (!unread.length && !omitted) return undefined;
  const counts = checkCounts(summary);
  if (!unread.length) return `Not complete: ${omitted} could not be checked: ${counts}`;
  const shown = unread.slice(0, 5).map(({ noticePath }) => noticePath);
  const names = unread.length > 5 ? `${shown.join(', ')} and ${unread.length - 5} more` : listOf(shown);
  const these = `the folder${unread.length > 1 ? 's' : ''} ${names}`;
  const after = omitted ? `${omitted} could not be checked: ${counts}` : counts;
  return `Not complete: ${these} could not be opened. ${after[0].toUpperCase()}${after.slice(1)}`;
}

export function showCheckSummary(store: Pick<Store, 'toast'>, summary: CheckSummary) {
  const unread = summary.unread ?? [];
  if (unread.length) {
    const own = unread[0].noticePath.split('/').pop()!;
    const multiple = unread.length > 1;
    const folders = multiple ? `${unread.length} folders` : own;
    store.toast(`Not complete · ${folders} could not be opened`, 'warn', undefined, false,
      incompleteCheckMessage(summary), multiple ? undefined : own);
    return;
  }
  // Decision: an incomplete check shows the CLI's own result text, not a success line with an exception
  const incomplete = incompleteCheckMessage(summary);
  const text = incomplete ?? `Checklist and findings checked: ${checkCounts(summary)}`;
  store.toast(text, incomplete ? 'warn' : 'done');
}
