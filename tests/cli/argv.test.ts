// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { expect, test } from 'vitest';
import { expectOk } from '../expectOk';
import { asksVersion, flagWord, parseArgv } from '../../src/cli/argv';

const options = { booleans: new Set(['preview', 'all-deals']), short: { m: 'model', f: 'file', c: 'continue' } };
const parse = (...argv: string[]) => {
  const result = parseArgv(argv, options);
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
};

test('words come before flags and flag values may be quoted text', () => {
  const parsed = parse('questions', '--from', 'Lender A', '--status', 'open');
  expect(parsed.words).toEqual(['questions']);
  expect(parsed.flags.get('from')).toEqual(['Lender A']);
  expect(parsed.flags.get('status')).toEqual(['open']);
});

test('--name=value and short flags map to the long name', () => {
  const parsed = parse('ask', '--from=Lender A', '-m', 'haiku');
  expect(parsed.flags.get('from')).toEqual(['Lender A']);
  expect(parsed.flags.get('model')).toEqual(['haiku']);
});

test('a repeated flag keeps every value in order', () => {
  expect(parse('ask', '-f', 'a.pdf', '-f', 'b.pdf').flags.get('file')).toEqual(['a.pdf', 'b.pdf']);
});

test('a boolean flag takes no value and is recorded as present', () => {
  const parsed = parse('import', 'questions', '--preview', 'x');
  expect(parsed.booleans.has('preview')).toBe(true);
  expect(parsed.words).toEqual(['import', 'questions', 'x']);
});

test('text after -- is a word even when it looks like a flag', () => {
  expect(parse('answer', 'questions', '12', '--', '--oops').words).toEqual(['answer', 'questions', '12', '--oops']);
});

test('a flag with no value is an error naming the flag', () => {
  const result = parseArgv(['questions', '--from'], options);
  expect(result).toMatchObject({ ok: false, error: { kind: 'invalid', message: expect.stringContaining('--from') } });
});

test('a valued flag does not take the next flag as its value', () => {
  expect(parseArgv(['questions', '--from', '--status', 'open'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--from') },
  });
});

test('a value that looks like a flag is accepted when it is joined with =', () => {
  expect(parse('questions', '--text=--odd').flags.get('text')).toEqual(['--odd']);
});

test('a boolean flag can be switched off with =false and anything else is refused', () => {
  expect(parse('import', '--preview=false').booleans.has('preview')).toBe(false);
  expect(parse('import', '--preview=true').booleans.has('preview')).toBe(true);
  expect(parseArgv(['import', '--preview=maybe'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--preview') },
  });
});

test('a boolean flag followed by true or false takes it as its value (--ask-same false)', () => {
  const parsed = parse('import', '--preview', 'false', '--all-deals', 'true', 'x');
  expect(parsed.flags.get('preview')).toEqual(['false']);
  expect(parsed.booleans.has('all-deals')).toBe(true);
  expect(parsed.words).toEqual(['import', 'x']);
});

test('the last word about a boolean flag wins, whichever way it was given', () => {
  expect(parse('x', '--preview', '--preview', 'false').flags.get('preview')).toEqual(['false']);
  const on = parse('x', '--preview=false', '--preview');
  expect(on.booleans.has('preview')).toBe(true);
  expect(on.flags.has('preview')).toBe(false);
});

test.each(['-format', '-hx', '-f=x'])('a single dash before letters (%s) is refused', (token) => {
  expect(parseArgv(['deals', token, 'json'], options)).toMatchObject({
    ok: false, error: { kind: 'invalid', message: expect.stringContaining(`${token} is not a flag`) },
  });
});

test('the refusal of a single-dash word points to the two-dash form', () => {
  expect(parseArgv(['deals', '-format', 'json'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('(--format)') },
  });
});

test('an unknown flag typed last is unknown, not a flag that needs a value', () => {
  const known = (name: string) => ['from', 'preview', 'model'].includes(name);
  expect(parseArgv(['deals', '--bogus'], { ...options, known })).toMatchObject({
    ok: false, error: { message: expect.stringContaining('Unknown flag --bogus') },
  });
  expect(parseArgv(['deals', '-V'], { ...options, known })).toMatchObject({
    ok: false, error: { message: expect.stringContaining('Unknown flag -V') },
  });
  expect(parseArgv(['deals', '--from'], { ...options, known })).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--from needs a value') },
  });
});

test('asksVersion finds --version anywhere before --', () => {
  expect(asksVersion(['--version'])).toBe(true);
  expect(asksVersion(['deals', '--version', '--format', 'json'])).toBe(true);
  expect(asksVersion(['answer', '--', '--version'])).toBe(false);
  expect(asksVersion(['deals'])).toBe(false);
});

test('-f=x tells how to give a short flag its value, not a nonsense long name', () => {
  expect(parseArgv(['deals', '-f=x'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('-f <value>') },
  });
});

test('a flag with no value is named as it was typed', () => {
  expect(parseArgv(['questions', '-f'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('-f needs a value') },
  });
  expect(parseArgv(['questions', '--from'], options)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--from needs a value') },
  });
});

test('a flag typed twice is named by the spelling typed first', () => {
  const parsed = parseArgv(['import', '-f', 'a.xlsx', '--file', 'b.xlsx'], options);
  expect(parsed.ok && flagWord(parsed.value, 'file')).toBe('-f');
});

test('a short flag with "=" is told how to be typed: alone if it takes no value, with a value if it does', () => {
  const withHelp = {
    booleans: new Set([...options.booleans, 'help']),
    short: { ...options.short, h: 'help' },
  };
  const alone = parseArgv(['deals', '-h=true'], withHelp);
  expect(alone).toMatchObject({ ok: false, error: { message: expect.stringContaining('type -h alone') } });
  expect(!alone.ok && alone.error.message).not.toContain('<value>');
  expect(parseArgv(['deals', '-f=x'], withHelp)).toMatchObject({
    ok: false, error: { message: expect.stringContaining('-f <value>') },
  });
});

test('keeps 1,100,000 literal words after the flag terminator', () => {
  const count = 1_100_000;
  const args = ['ask', '--', ...Array<string>(count - 1).fill('-literal'), '--tail'];
  const result = parseArgv(args, options);
  expectOk(result);
  expect(result.value.words).toHaveLength(count + 1);
  expect(result.value.words.every((word, index) => word === args[index === 0 ? 0 : index + 1])).toBe(true);
});
