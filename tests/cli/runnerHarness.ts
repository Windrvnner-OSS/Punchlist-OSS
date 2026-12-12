// Shared fixtures for the runner tests: a fake catalog client and the commands it knows.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ConfirmationAnswer } from '../../src/app/actionConfirmation';
import type { ActionOutcome, CatalogRequest } from '../../src/app/dispatchCatalog';
import type { EntryDescription } from '../../src/cli/help';
import { run, type CatalogClient } from '../../src/cli/main';
import type { TypedRow } from '../../src/cli/resolve';
import { ok, type Result } from '../../src/domain/result';

export const text = { type: 'string' };
export const entry = (name: string, properties: object, required: string[] = []): EntryDescription => ({
  name, description: `${name} does its work`, inputSchema: { type: 'object', properties, required },
});
export const descriptions = [
  entry('ListDeals', { page: { type: 'integer' } }),
  entry('GetDeal', { deal: text }, ['deal']),
  entry('ListQuestions', { deal: text, page: { type: 'integer' }, from: text }, ['deal']),
  entry('DeleteQuestion', { dealId: text, questionId: text }, ['dealId', 'questionId']),
  entry('DeleteDeal', { dealId: text }, ['dealId']),
  entry('GetNote', { deal: text, note: text }, ['deal', 'note']),
  entry('RankNotes', { deal: text, query: text }, ['deal', 'query']),
  entry('ListNotes', { deal: text }, ['deal']),
  entry('SignIn', {
    key: text, status: { type: 'boolean' }, sso: { type: 'boolean' }, callback: text, logout: { type: 'boolean' },
  }),
  entry('Join', { dealId: text, on: { type: 'boolean' } }, ['dealId']),
  entry('EditThing', { dealId: text, findingId: text, base: { type: 'object' } }, ['dealId', 'findingId']),
  entry('AttachSelectedFile', { dealId: text }, ['dealId']),
  entry('Undo', { opId: text }, ['opId']),
  { name: 'DealInAnyOf', description: 'x', inputSchema: { anyOf: [{ type: 'object', properties: { deal: text } }] } },
  entry('PreviewIssuesList', { path: text }, ['path']),
  entry('OptionalDeal', { dealId: text }),
  entry('DealStat', { dealId: text }, ['dealId']),
  entry('AppStat', {}),
  entry('AskThing', { dealId: text, allDeals: { type: 'boolean' }, chat: text, message: text }),
  entry('LogRetry', {}),
  entry('ElsewhereRetry', { retry: text }),
  entry('Chat', { dealId: text, allDeals: { type: 'boolean' }, message: text, attachments: { type: 'array' } }),
  entry('AttachChatFile', { dealId: text, allDeals: { type: 'boolean' } }),
  entry('Enable', { dealId: text, on: { type: 'array' } }, ['dealId']),
];
export const rows: TypedRow[] = [
  { name: 'deals', aliases: ['deal'], entries: ['ListDeals', 'GetDeal'] },
  { name: 'questions', aliases: ['question'], entries: ['ListQuestions'] },
  {
    name: 'questions by',
    aliases: [],
    entries: ['ListQuestions', 'DeleteQuestion'],
    by: [
      { entry: 'DeleteQuestion', when: { ids: 'one' } },
      { entry: 'ListQuestions', when: { flag: 'preview' } },
      { entry: 'ListQuestions' },
    ],
  },
  {
    name: 'notes', aliases: [], entries: ['ListNotes', 'RankNotes', 'GetNote'],
    by: [
      { entry: 'GetNote', when: { ids: 'one' } },
      { entry: 'RankNotes', when: { flag: 'query' } },
      { entry: 'ListNotes' },
    ],
  },
  { name: 'delete questions', aliases: ['delete question'], entries: ['DeleteQuestion'] },
  { name: 'delete deals', aliases: ['delete deal'], entries: ['DeleteDeal'] },
  { name: 'login', aliases: [], entries: ['SignIn'] },
  { name: 'join', aliases: [], entries: ['Join'] },
  { name: 'enable', aliases: [], entries: ['Enable'] },
  { name: 'tell', aliases: [], entries: ['Chat'] },
  {
    name: 'log', aliases: [], entries: ['AskThing', 'LogRetry'],
    by: [{ entry: 'LogRetry', when: { flag: 'retry' } }, { entry: 'AskThing' }],
  },
  {
    name: 'stat', aliases: [], entries: ['DealStat', 'AppStat'],
    by: [{ entry: 'DealStat', when: { flag: 'deal' } }, { entry: 'AppStat' }],
  },
  { name: 'ask', aliases: [], entries: ['AskThing'] },
  { name: 'import issues', aliases: [], entries: ['PreviewIssuesList'] },
  { name: 'optional', aliases: [], entries: ['OptionalDeal'] },
  { name: 'anyof', aliases: [], entries: ['DealInAnyOf'] },
  { name: 'undo', aliases: [], entries: ['Undo'] },
  { name: 'add docs', aliases: [], entries: ['AttachSelectedFile'] },
  { name: 'edit', aliases: [], entries: ['EditThing'] },
  { name: 'open', aliases: [], entries: [] },
];
export const positionals = {
  Undo: ['opId'],
  GetDeal: ['deal'],
  DeleteDeal: ['dealId'],
  DeleteQuestion: ['questionId'],
  GetNote: ['note'],
  RankNotes: ['query'],
};
export const deals = [
  { id: 'd_a', name: 'Project Atlas' }, { id: 'd_b', name: 'Project Atlas Holdings' },
  ...Array.from({ length: 58 }, (_, at) => ({ id: `d_${at}`, name: `Project ${at}` })),
];
export const action = (data: unknown): Result<ActionOutcome> => ok({ kind: 'action', data });
export const emptyPage = action({ items: [], page: 1, pages: 1, total: 0 });
export const dealPage = (page: number) => action({
  items: deals.slice((page - 1) * 25, page * 25), page, pages: 3, total: deals.length,
});

export interface Options {
  cwd?: string;
  onConnect?: () => void;
  pathStyle?: 'win32' | 'posix';
  rows?: readonly TypedRow[];
  descriptions?: readonly EntryDescription[];
  positionals?: Readonly<Record<string, readonly string[]>>;
  tty?: boolean;
  /** Override which output is a terminal: by default `tty` makes stderr one and stdout not. */
  stderrTty?: boolean;
  stdoutTty?: boolean;
  stdin?: string;
  reply?: (request: CatalogRequest) => Result<ActionOutcome> | Promise<Result<ActionOutcome>> | undefined;
  stageFile?: CatalogClient['stageFile'];
  confirm?: (receipt: string, answer: ConfirmationAnswer) => Result<ActionOutcome> | Promise<Result<ActionOutcome>>;
}

export function setup(options: Options = {}) {
  const calls: CatalogRequest[] = [];
  const staged: { name: string; size: number }[] = [];
  const confirms: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: options.tty ?? false, setRawMode: () => stdin });
  if (options.stdin !== undefined) stdin.end(options.stdin);
  const out: string[] = [];
  const err: string[] = [];
  const stdout = Object.assign(new PassThrough(), { isTTY: options.stdoutTty ?? false });
  const stderr = Object.assign(new PassThrough(), { isTTY: options.stderrTty ?? options.tty ?? false });
  stdout.on('data', (chunk) => out.push(String(chunk)));
  stderr.on('data', (chunk) => err.push(String(chunk)));
  const client: CatalogClient = {
    async dispatch(request) {
      calls.push(request);
      const given = await options.reply?.(request);
      if (given) return given;
      if (request.name === 'ListDeals') return dealPage((request.input as { page: number }).page);
      if (request.name === 'SignIn' && (request.input as { status?: boolean }).status) {
        return action({ signedIn: false, sso: false, apiKey: true });
      }
      return emptyPage;
    },
    async stageFile({ name, bytes }) {
      staged.push({ name, size: bytes.length });
      return options.stageFile?.({ name, bytes }) ?? ok({ fileGrant: 'grant_1' });
    },
    async confirm(receipt, answer) {
      confirms.push({ receipt, answer });
      return options.confirm?.(receipt, answer) ?? ok({ kind: 'command', opId: 'op_1' });
    },
  };
  const home = mkdtempSync(path.join(tmpdir(), 'cli-main-'));
  const go = (...argv: string[]) => run({
    argv, home, cwd: options.cwd, pathStyle: options.pathStyle, pageSize: 25,
    rows: options.rows ?? rows, descriptions: options.descriptions ?? descriptions,
    positionals: options.positionals ?? positionals,
    io: { stdin, stdout, stderr },
    connect: async () => {
      options.onConnect?.();
      return ok(client);
    },
  });
  const wrote = (name: string) => calls.filter((call) => call.name === name);
  return { go, calls, confirms, out, err, home, wrote, staged, stdin };
}

