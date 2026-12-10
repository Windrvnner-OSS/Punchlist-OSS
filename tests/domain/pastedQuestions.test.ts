// Pasted questions the chat model proposes: each text is taken only if it is exactly in what the person wrote, once for
// each time they wrote it. A paste is a couple of hundred questions; the log it lands in holds 2,000+ already.
import { expect, it } from 'vitest';
import { Claims, PastedQuestions } from '../../src/domain/pastedQuestions';
import { dealList } from '../backend/dealList';
import { processTimeout } from '../deadlines';

const { items } = dealList();
const pasted = items.slice(0, 250);                      // what a person pastes: a couple of hundred
const existing = items.slice(250);                       // what the deal's log already holds
const paste = pasted.join('\n');
const log = existing.map((text, k) => ({ id: `q_${k}`, n: k + 1, text, askedBy: 'Counterparty' }));

it('takes every one of 250 pasted lines, with nothing of the paste left over', () => {
  const claims = new Claims([paste]);
  for (const text of pasted) expect(claims.claim(text)).toBe(true);
  expect(claims.left()).toBe(0);
});

it('refuses a text the person did not write, however slightly it differs', () => {
  const claims = new Claims([paste]);
  const first = pasted[0];
  expect(claims.claim(pasted[1])).toBe(true);
  expect(claims.claim(first.replace(' has ', '  has '))).toBe(false);          // spacing changed
  expect(claims.claim(first.replace('An ', 'an '))).toBe(false);               // a capital changed
  expect(claims.claim(`${first} `)).toBe(false);                               // a space added
  expect(claims.claim('Please confirm the lock-up ratio.')).toBe(false);       // never said
  expect(claims.claim('')).toBe(false);
  expect(claims.claim('   ')).toBe(false);
  expect(new Claims(["Is the lender's consent needed?"]).claim('Is the lender’s consent needed?')).toBe(false);
  expect(claims.left()).toBeGreaterThan(0);
});

it('counts a repeated question as many times as the person wrote it', () => {
  const claims = new Claims(['Is the PPA in force?\nIs the PPA in force?\nQ3 2027 numbers?']);
  expect(claims.claim('Is the PPA in force?')).toBe(true);
  expect(claims.claim('Is the PPA in force?')).toBe(true);
  expect(claims.claim('Is the PPA in force?')).toBe(false);
  expect(claims.left()).toBe('Q32027numbers?'.length);
});

it('reports what of the paste no added question covers, and ignores messages nothing was taken from', () => {
  const claims = new Claims(['What did you mean by that?', paste]);
  for (const text of pasted.slice(0, 200)) claims.claim(text);
  const rest = pasted.slice(200).join('').replace(/\s/g, '').length;
  expect(claims.left()).toBe(rest);
});

it('says how many of a batch are already in the log, which it will not add again', () => {
  const again = existing[7];
  const adder = new PastedQuestions([`${again}\n${paste}`], log);
  const told = adder.add({ questions: [again, pasted[0], pasted[1]] });
  expect(told).toContain('accepted 3');
  expect(told).toMatch(/1 of them (is|are) already in the log/);
  expect(adder.taken).toEqual([again, pasted[0], pasted[1]]);
});

it('says where in the batch the refused entries stood, so the model can send them right', () => {
  const adder = new PastedQuestions([paste], log);
  const told = adder.add({ questions: [pasted[0], 'not written', pasted[1], 'nor this'] });
  expect(told).toContain('refused 2 (entries 2, 4)');
});

it('counts the latest message as the paste while nothing has been taken from any', () => {
  const claims = new Claims(['What is open?', paste]);
  expect(claims.claim('A text nobody wrote')).toBe(false);
  expect(claims.left()).toBe(paste.replace(/\s/g, '').length);
});

it('holds what it took, in the order taken, and tells the model counts, never the questions', () => {
  const adder = new PastedQuestions([paste], log);
  const told = adder.add({ questions: [pasted[0], 'A question nobody wrote', pasted[1]] });
  expect(adder.taken).toEqual([pasted[0], pasted[1]]);
  expect(told).toContain('accepted 2');
  expect(told).toContain('refused 1');
  expect(told).toMatch(/characters of the paste/);
  expect(told).not.toContain(pasted[0]);
  expect(adder.add('not a list')).toMatch(/list/);
  expect(adder.add({ questions: [pasted[0]] })).toContain('refused 1');         // the paste holds it once
});

it('keeps two identical questions of one paste apart, even when split across batches', () => {
  const twice = 'Please provide the executed PPA.';
  const adder = new PastedQuestions([`${twice}\n${twice}\nAnd the EPC contract.`], []);
  adder.add({ questions: [twice] });
  adder.add({ questions: [twice, 'And the EPC contract.'] });
  expect(adder.taken).toEqual([twice, twice, 'And the EPC contract.']);
});

it('takes 250 pasted questions in three batches against a log of 2,150', () => {
  const adder = new PastedQuestions([paste], log);
  for (const [from, to] of [[0, 100], [100, 200], [200, 250]]) {
    expect(adder.add({ questions: pasted.slice(from, to) })).toMatch(/accepted (100|50)/);
  }
  expect(adder.taken).toEqual(pasted);
});

it('counts what the log already holds across batches, as the one import will match them together', () => {
  const same = existing[3];
  const adder = new PastedQuestions([`${same}\n${same}`], log);
  expect(adder.add({ questions: [same] })).toMatch(/1 of them is already in the log/);
  expect(adder.add({ questions: [same] })).not.toContain('already in the log');   // the log has the one; this makes a new question
});

it('takes a text from the latest message that holds it, so an earlier repeat never hides what is left of the paste', () => {
  const claims = new Claims([pasted[0], `${pasted[0]}\n${pasted[1]}`]);
  expect(claims.claim(pasted[0])).toBe(true);
  expect(claims.left()).toBe(pasted[1].replace(/\s/g, '').length);
});

it('keeps a batch of 1,100,000 accepted entries in order', () => {
  const question = 'Why?';
  const tail = 'Where is the signed copy?';
  const questions = Array<string>(1_099_999).fill(question).concat(tail);
  const adder = new PastedQuestions([questions.join('\n')], []);
  expect(adder.add({ questions })).toContain('accepted 1100000');
  expect(adder.taken).toHaveLength(1_100_000);
  expect(adder.taken.every((text, index) => text === questions[index])).toBe(true);
}, processTimeout);
