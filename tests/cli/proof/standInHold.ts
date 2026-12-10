// The proof's scripted model with holds (#2009): while the file named by PUNCHLIST_PROOF_HOLD_<KIND> exists, the asks
// of that kind do not answer, as a service that has stopped responding would not. A held ask is noted in the file as an
// `asked` line, so a test knows the command reached the model. A file whose first line is `pass N` lets the first N
// asks of its kind answer (each noted as `passed`) before it holds the rest. A held ask answers once its file is taken
// away, and honours the call's stop as a connector does: once the request's stop or the call's time limit fires, it
// fails as the service not reached (noted as `ended`).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { control } from '../../../src/control';
import { callSignal, currentStopSignal } from '../../../src/backend/signInToken';
import { endedForStop, markCut } from '../../../src/backend/stopCut';
import { standInScript as scripted } from './standIn';

type Call = Parameters<typeof scripted>[0];

/** Each kind of ask a test can hold, by the words its prompt (or its system text) carries. */
const KINDS: Record<string, (call: Call) => boolean> = {
  MEMO: (call) => call.prompt.includes('Write the summary of a deal memo'),
  BRIEF: (call) => call.prompt.includes('These are the open findings on a deal.'),
  CHAT: (call) => Boolean(call.system?.includes('You are researching a question about a project-finance deal')),
  CHECK: (call) => call.prompt.includes('Check each of these checklist items against the documents.'),
  // Only the first search turn counts as a draft submission. Later turns repeat the same request.
  DRAFT: (call) => call.prompt.includes('Find the documents that answer the request below')
    && /This is turn 1 of/.test(call.prompt) && !call.prompt.includes('What has been read does not settle it.'),
  // new documents in a deal are weighed against its open findings
  AFFECTS: (call) => call.prompt.includes('Which of them could the new documents change?'),
  CHECKLIST: (call) => call.prompt.includes('due diligence checklist for project-finance deals was pasted or imported'),
  ISSUES: (call) => call.prompt.includes('is an issues list: the points one party raises'),
  // an issues list's points are each given a workstream as the list is previewed
  POINTS: (call) => call.prompt.includes('{"points": [{"p": 1, "workstream"'),
  UNRESOLVED: (call) => call.prompt.includes('These are unresolved points in the due diligence of a project-finance'),
  VERDICT: (call) => call.prompt.includes('{"verdict": "yes" | "partly" | "no"'),
  // a key-information lookup, whether it reads the documents whole or searches them as an agent
  KEYINFO: (call) => call.prompt.includes('Find the sponsor, the buyer, the seller, the target,'),
};

/** The hold file for a call, if a test set one for its kind and the file is there. */
function holdFor(call: Call): string | undefined {
  for (const [kind, matches] of Object.entries(KINDS)) {
    const file = process.env[`PUNCHLIST_PROOF_HOLD_${kind}`];
    if (file && existsSync(file) && matches(call)) return file;
  }
  return undefined;
}

/** Whether this ask is one of the first `pass N` of its hold, which answer as usual (and are counted). */
function passes(file: string): boolean {
  const lines = readFileSync(file, 'utf8').split('\n');
  const allowed = Number(/^pass (\d+)$/.exec(lines[0] ?? '')?.[1] ?? 0);
  if (lines.filter((line) => line === 'passed').length >= allowed) return false;
  appendFileSync(file, 'passed\n');
  return true;
}

/** How often a held ask looks whether its hold was taken away. */
const LOOK_EVERY_MS = 100;

/**
 * An ask that does not answer while its hold file is there: it answers as usual once the test takes the file away (the
 * service is back), and fails as a connector's does once its call's stop or time limit fires.
 */
function held(file: string, call: Call): Promise<string> {
  appendFileSync(file, 'asked\n');
  const signal = callSignal(control.timings.modelCall);
  // the stop this call runs under, read now: the abort listener below runs outside the call's scope
  const stop = currentStopSignal();
  return new Promise<string>((resolve, reject) => {
    const look = setInterval(() => {
      if (existsSync(file)) return;
      clearInterval(look);
      signal.removeEventListener('abort', end);
      resolve(scripted(call));
    }, LOOK_EVERY_MS);
    const end = () => {
      clearInterval(look);
      const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason);
      // a hold the test has taken away stays away (appending would make the file again)
      if (existsSync(file)) appendFileSync(file, 'ended\n');
      const away = Object.assign(new Error(`The stand-in could not be reached: ${reason}`), { code: 'unreachable' });
      // as a connector does, a call whose own signal ended for the stop is marked as the stop's cut
      reject(endedForStop(signal, stop) ? markCut(away) : away);
    };
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  });
}

// The model gets question text, not question identifiers. The proof maps the exact text back to CLI IDs.
function recordDraftSubmission(call: Call): void {
  const trace = process.env.PUNCHLIST_PROOF_DRAFT_SUBMISSIONS;
  if (!trace || !KINDS.DRAFT(call)) {
    return;
  }
  const request = /^BEGIN DOCUMENT TEXT read\n([\s\S]*?)\nEND DOCUMENT TEXT read$/m.exec(call.prompt)?.[1];
  if (!request) {
    throw new Error('The first draft call did not contain its question');
  }
  appendFileSync(trace, `${JSON.stringify(request)}\n`);
}

export function standInScript(call: Call): string | Promise<string> {
  recordDraftSubmission(call);
  const file = holdFor(call);
  if (!file || passes(file)) return scripted(call);
  return held(file, call);
}

/** The kinds of ask a test can hold, each through its own PUNCHLIST_PROOF_HOLD_<KIND> file. */
export const HOLD_KINDS = Object.keys(KINDS);
