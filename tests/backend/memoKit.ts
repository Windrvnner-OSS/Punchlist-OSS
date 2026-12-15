import { finding as seedFinding } from './findingFixture';
import { callLog, wrapService } from '../../src/backend/callLog';
import { expectOk } from '../expectOk';
import { MemoryJournal } from '../adapters/memoryJournal';
import { withEvidenceDocs } from './evidenceDocsKit';
import type { Result } from '../../src/domain/result';
import { nodeAi, type AiDocs } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import type { Folder } from '../../src/backend/logRepository';
import { memRepo, type MemRepo } from '../adapters/memRepo';
import { MemoryFailures } from '../adapters/failures';
import { recordMatches } from './reviewKit';

export class Mem extends MemoryJournal implements Folder {
  files = new Map<string, string>();

  list() {
    return [...this.files.keys()];
  }

  size(name: string) {
    return this.files.get(name)?.length ?? -1;
  }

  read(name: string) {
    return this.files.get(name) ?? null;
  }

  append(name: string, text: string) {
    this.write(name, (this.read(name) ?? '') + text);
  }

  write(name: string, text: string) {
    this.files.set(name, text);
  }
}

export type Call = { model: string; prompt: string; schema?: object };
let tick = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 15, 9, 0, 0, tick++)).toISOString();
const isRate = (call: Call) => call.prompt.startsWith('Rate each of these open findings');
const isGroup = (call: Call) => call.prompt.startsWith('These are the open findings on a deal, each with')
  || call.prompt.startsWith('These are risk groups from parts');
const defaultSummary = () => ({ paragraphs: ['A solar project. The yield is above the advisor’s figure.'] });

/** A backend on a stand-in model, with separate scripts for each memo stage and no waits on retries. */
export function setup(
  rate: (call: Call, attempt: number) => unknown,
  sum: (call: Call, attempt: number) => unknown = defaultSummary,
  shared = new Mem(),
  repo: MemRepo = memRepo(clock),
  pc = 'pc1',
  group: (call: Call) => unknown = () => ({ risks: [] }),
  local?: Mem,
) {
  const rates: Call[] = [];
  const sums: Call[] = [];
  const groups: Call[] = [];
  const svc = new StandInService((call: Call) => {
    const [calls, reply] = isRate(call) ? [rates, rate] : isGroup(call) ? [groups, group] : [sums, sum];
    calls.push(call);
    const answer = reply(call, calls.length);
    return typeof answer === 'string' ? answer : JSON.stringify(answer);
  });
  const docs: AiDocs = withEvidenceDocs({
    attachedRoom: () => 'Attachments', records: () => [], wanted: async () => [],
  });
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const retry = { sleep: async () => {} };
  const failures = new MemoryFailures();
  const service = local ? wrapService(svc, undefined, callLog(local)) : svc;
  const ai = nodeAi({ service, local, docs, keeper, repo, shared, installId: pc, clock, retry, failures });
  return { ai, rates, sums, groups, repo, shared, svc, failures };
}

export function val<Value>(result: Result<Value>): Value {
  expectOk(result);
  return result.value;
}

export async function deal(repo: MemRepo) {
  const data = { id: 'd1', name: 'Project Southridge', counterparty: 'Southridge Solar', sector: 'Solar' };
  val(await repo.transaction({
    writes: [{ kind: 'deal', id: 'd1', data, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
  }));
}

export const finding = (repo: MemRepo, id: string, title: string, extra: object = {}, rev: number | null = null) =>
  seedFinding(repo, id, title, { workstream: 'Technical', ...extra }, rev);

/** Rate every finding the prompt lists, by id. */
export const by = (given: Record<string, string>) => ({ prompt }: Call) => ({
  ratings: recordMatches(prompt).map(([, id]) => ({ id, rating: given[id] })),
});
