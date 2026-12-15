// @vitest-environment node
import { expect, test } from 'vitest';
import { fail, notFound, ok, signedOut, type Failure } from '../../src/domain/result';
import { render, type DealLabel } from '../../src/cli/output';

const deal: DealLabel = { number: 2, name: 'Project Atlas', id: 'd_1' };
const json = (outcome: Parameters<typeof render>[2], label: DealLabel | null = deal) =>
  JSON.parse(render('questions', label, outcome, 'json').text);

test('a success is the envelope with command, deal and data', () => {
  const outcome = ok({ kind: 'action' as const, data: { items: [{ number: 1 }], page: 1, pages: 3, total: 60 } });
  expect(json(outcome)).toEqual({
    ok: true, command: 'questions', deal,
    data: { items: [{ number: 1 }], page: 1, pages: 3, total: 60 },
  });
});

test('a write returns the Undo handle inside data', () => {
  expect(json(ok({ kind: 'command' as const, opId: 'op_1' })).data).toEqual({
    opId: 'op_1', undo: { command: 'undo', handle: 'op_1' },
  });
});

test('no Undo handle is offered for a write that has none or changed nothing', () => {
  const written = ok({ kind: 'command' as const, opId: 'op_1' });
  const body = JSON.parse(render('delete deals', deal, written, 'json', { undoable: false }).text);
  expect(body.data).toEqual({ opId: 'op_1' });
  const unchanged = ok({ kind: 'command' as const, opId: 'op_2', unchanged: true });
  expect(json(unchanged).data).toEqual({ opId: 'op_2', unchanged: true });
});

test('a write shows every record it affected, with revisions, in the JSON data', () => {
  const affected = [
    { kind: 'finding' as const, id: 'f_1', rev: 3 },
    { kind: 'question' as const, id: 'q_1', rev: null, removed: true as const },
  ];
  const written = ok({ kind: 'command' as const, opId: 'op_1', affected });
  expect(json(written).data).toMatchObject({ opId: 'op_1', affected });
});

test('text keeps nested values of a row as JSON instead of dropping them', () => {
  const data = { items: [{ id: 'c_1', alternatives: [{ by: 'A' }, { by: 'B' }] }], page: 1, pages: 1, total: 1 };
  const text = render('conflicts', deal, ok({ kind: 'action' as const, data }), 'text').text;
  expect(text).toContain('alternatives=[{"by":"A"},{"by":"B"}]');
});

test('a fix given by the caller replaces the table fix', () => {
  const failure = fail(notFound('Confirmation is no longer available'));
  const text = render('delete questions', deal, failure, 'text', { fix: 'Run the command again.' }).text;
  expect(text).toContain('Run the command again.');
});

test('a usage failure is an error envelope with exit 2', () => {
  const rendered = render('questions', null, fail({ kind: 'invalid', message: 'Unknown flag --x' }), 'json', {
    code: 2,
  });
  expect(rendered.code).toBe(2);
  expect(JSON.parse(rendered.text)).toMatchObject({ ok: false, error: { code: 'invalid' } });
});

test('a confirmation carries the receipt, every affected record and how to approve, and needs exit 3', () => {
  const affected = [{ kind: 'question' as const, id: 'q_1', label: 'Q1', rev: 1 }];
  const preview = { kind: 'confirmation' as const, receipt: 'R1', stage: 'approve' as const, affected };
  const rendered = render('delete questions', deal, ok(preview), 'json');
  const body = JSON.parse(rendered.text);
  expect(body.data).toMatchObject({ kind: 'confirmation', receipt: 'R1', affected });
  expect(body.data.fix).toContain('--approve R1');
  expect(rendered.code).toBe(3);
});

test('a failure says what went wrong and what to pass instead, in JSON and in text', () => {
  const failure = fail(notFound('Deal not found'));
  const body = json(failure);
  expect(body).toMatchObject({ ok: false, error: { code: 'notFound', message: 'Deal not found' } });
  expect(body.error.fix).toContain('punchlist deals');
  const text = render('questions', null, failure, 'text');
  expect(text.text).toContain('Deal not found');
  expect(text.text).toContain(body.error.fix);
  expect(text.code).toBe(1);
});

test('an ambiguous deal lists its matches', () => {
  const failure: Failure = {
    kind: 'rejected', reason: 'ambiguous', message: 'More than one deal', matches: [{ id: 'd_1', name: 'Atlas' }],
  };
  const body = json(fail(failure));
  expect(body.error.matches).toEqual([{ id: 'd_1', name: 'Atlas' }]);
  expect(body.error.fix).toContain('number');
});

test('signed out points to login', () => {
  expect(json(fail(signedOut('Signed out'))).error.fix).toContain('punchlist login');
});

test('a document-ranking failure preserves its index coverage in JSON', () => {
  const meaningIndex = { serving: null, indexed: 0, total: 1, unembedded: 1 };
  const error = fail({ kind: 'failed', message: 'Meaning search could not encode the query', meaningIndex });
  expect(JSON.parse(render('docs', deal, error, 'json').text).error.meaningIndex).toEqual(meaningIndex);
});

test('text output starts with the deal number and name and a page says where it is', () => {
  const data = { items: [{ number: 7, text: 'Lease' }], page: 2, pages: 3, total: 60 };
  const outcome = ok({ kind: 'action' as const, data });
  const lines = render('questions', deal, outcome, 'text').text.split('\n');
  expect(lines[0]).toBe('Deal 2: Project Atlas');
  expect(lines).toContain('Page 2 of 3 (60 in all)');
  expect(lines).toContain('number=7 text=Lease');
});

test('page-level data beyond the rows, such as an indexing status, is kept in the text', () => {
  const data = { items: [], page: 1, pages: 1, total: 0, meaningIndex: { state: 'building' } };
  const { text } = render('docs', null, ok({ kind: 'action', data }), 'text');
  expect(text).toContain('Also: {"meaningIndex":{"state":"building"}}');
});

test('a deal heading and record each stay on one line without losing text', () => {
  const label = { ...deal, name: 'Project\n\tAtlas' };
  const data = { items: [{ ['record\u0007name']: 'Signed\r\nCopy' }], page: 1, pages: 1, total: 1 };
  const outcome = ok({ kind: 'action' as const, data });
  expect(render('docs', label, outcome, 'text').text).toBe(
    'Deal 2: Project\\n\\tAtlas\nrecord\\u0007name=Signed\\r\\nCopy\nPage 1 of 1 (1 in all)',
  );
  expect(json(outcome, label)).toMatchObject({ deal: label, data });
});

test('plain action text stays on one line without losing text', () => {
  const data = 'Read\u2028\tthis\u0007now';
  const outcome = ok({ kind: 'action' as const, data });
  expect(render('docs', null, outcome, 'text').text).toBe('Read\\u2028\\tthis\\u0007now');
  expect(json(outcome, null).data).toBe(data);
});

test('a refusal message, code and fix each occupy their own line', () => {
  const message = 'Not found:\u0085\nContracts';
  const fix = 'Try\tFinance';
  const failure = fail(notFound(message));
  const [shownMessage, code, shownFix] = render('docs', null, failure, 'text', { fix }).text.split('\n');
  expect([shownMessage, code, shownFix]).toEqual(['Not found:\\u0085\\nContracts', 'code: notFound', 'Try\\tFinance']);
  expect(JSON.parse('"' + shownMessage + '"')).toBe(message);
  expect(JSON.parse('"' + shownFix + '"')).toBe(fix);
  expect(JSON.parse(render('docs', null, failure, 'json', { fix }).text).error).toMatchObject({ message, fix });
});

const nested = { ['file\u0085name']: ['Notes\u007f\u2028\tCopy\u2029'] };
const rawSeparators = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029]/u;

test('nested rows and page extras show lossless JSON without raw separators', () => {
  const data = { items: [{ copies: nested }], page: 1, pages: 1, total: 1, scope: nested };
  const outcome = ok({ kind: 'action' as const, data });
  const shown = render('docs', null, outcome, 'text').text;
  expect(shown).not.toMatch(rawSeparators);
  const [row, page, extra] = shown.split('\n');
  expect(JSON.parse(row.slice('copies='.length))).toEqual(nested);
  expect(page).toBe('Page 1 of 1 (1 in all)');
  expect(JSON.parse(extra.slice('Also: '.length))).toEqual({ scope: nested });
  expect(json(outcome, null).data).toEqual(data);
});

test('standalone JSON keeps its indentation and round-trips even when values include separators', () => {
  const outcome = ok({ kind: 'action' as const, data: nested });
  const shown = render('docs', null, outcome, 'text').text;
  expect(shown).not.toMatch(rawSeparators);
  expect(shown.split('\n')).toHaveLength(5);
  expect(JSON.parse(shown)).toEqual(nested);
  expect(json(outcome, null).data).toEqual(nested);
});

test('text pages print unread import cells as whole lines', () => {
  const data = { items: ['Row 42 Status: Answered'], page: 1, pages: 1, total: 1 };
  const text = render('import questions', deal, ok({ kind: 'action' as const, data }), 'text').text;
  expect(text.split('\n')).toContain('Row 42 Status: Answered');
});

test('a failure shows its cause, in JSON and in text, and none when it has none', () => {
  const cause = 'claude (claude-haiku-5-5): HTTP 400: prompt is too long';
  const failed = fail({ kind: 'failed', message: 'The documents could not be read', cause });
  expect(json(failed).error).toMatchObject({ code: 'failed', message: 'The documents could not be read', cause });
  const lines = render('draft', deal, failed, 'text').text.split('\n');
  expect(lines).toContain(`Cause: ${cause}`);
  expect(lines.indexOf(`Cause: ${cause}`)).toBe(lines.indexOf('The documents could not be read') + 1);
  const plain = fail({ kind: 'failed', message: 'It failed' });
  expect(json(plain).error).not.toHaveProperty('cause');
  expect(render('draft', deal, plain, 'text').text).not.toContain('Cause:');
});

test('the fix line for a bad input names the command that was run, never a placeholder', () => {
  const failure = fail({ kind: 'invalid', message: 'The key was not accepted.' });
  const named = render('login', null, failure, 'text').text;
  expect(named).toContain('punchlist login --help');
  expect(named).not.toContain('<command>');
  const bare = render('', null, failure, 'text').text;
  expect(bare).toContain('punchlist --help');
  expect(bare).not.toContain('<command>');
});

test('a failure cause stays recoverable without emitting its control characters', () => {
  const cause = 'Provider (model): refused\r\nPath C:\\notes\u001b';
  const failed = fail({ kind: 'failed', message: 'Could not read', cause });
  const shown = render('draft', null, failed, 'text').text;
  expect(shown).not.toMatch(rawSeparators);
  const [, causeLine] = shown.split('\n');
  expect(causeLine).toBe('Cause: Provider (model): refused\\r\\nPath C:\\\\notes\\u001b');
  expect(JSON.parse('"' + causeLine.slice('Cause: '.length) + '"')).toBe(cause);
});

test('memory topics and numbered lines stay recoverable without emitting their control characters', () => {
  const topic = 'Deal\tterms';
  const line = 'Filed\\copy\u0007';
  const data = { rev: 2, memory: [{ topic, text: line + '\r\nNext' }] };
  const shown = render('memory', null, ok({ kind: 'action', data }), 'text').text;
  expect(shown).not.toMatch(rawSeparators);
  const lines = shown.split('\n');
  expect(lines).toEqual(['rev=2', 'Deal\\tterms', '1  Filed\\\\copy\\u0007', '2  Next']);
  expect(JSON.parse('"' + lines[1] + '"')).toBe(topic);
  expect(JSON.parse('"' + lines[2].slice('1  '.length) + '"')).toBe(line);
});

// #2451: text output names who else has the Q&A log open while a save waits.
const logText = (data: unknown) => render('log', deal, ok({ kind: 'action' as const, data }), 'text').text;
const WAITING = 'The Q&A log is locked for editing by Lender A. Punchlist saves again by itself when it is free.';

test('log text names the editor a waiting save is blocked by', () => {
  expect(logText({ state: 'waiting', waitingBy: 'Lender A' }).split('\n')).toContain(WAITING);
});

test('log --retry text names the editor that holds the log', () => {
  expect(logText({ kind: 'retrying', reason: 'busy', by: 'Lender A' }).split('\n')).toContain(WAITING);
});

test('log text names the editor while a retry is running', () => {
  expect(logText({ state: 'updating', waitingBy: 'Lender A' }).split('\n')).toContain(WAITING);
});

test('log text keeps a name with a line break on one line', () => {
  const lines = logText({ state: 'waiting', waitingBy: 'A\nB' }).split('\n');
  expect(lines.filter((line) => line.startsWith('The Q&A log is locked'))).toHaveLength(1);
  expect(lines.some((line) => line === 'B. Punchlist saves again by itself when it is free.')).toBe(false);
});

test('log text has no sentence when no editor is named', () => {
  expect(logText({ state: 'waiting' })).not.toContain('locked for editing');
  expect(logText({ kind: 'retrying', reason: 'conflict' })).not.toContain('locked for editing');
});

test('log JSON carries the name unchanged', () => {
  const data = { state: 'waiting', waitingBy: 'Lender A' };
  const outcome = ok({ kind: 'action' as const, data });
  expect(JSON.parse(render('log', deal, outcome, 'json').text).data).toEqual(data);
});
