// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { overlongText } from '../../src/backend/overlongText';
import { MODEL_TEXT_MAX } from '../../src/domain/importExport';

const reply = (value: unknown) => JSON.stringify(value);
const over = 'x'.repeat(MODEL_TEXT_MAX + 1);
const exact = 'x'.repeat(MODEL_TEXT_MAX);

describe('a reply with text longer than the target cannot be used', () => {
  it('is false for a reply whose texts all fit, or that is not JSON', () => {
    expect(overlongText(reply({ text: exact, sources: [{ doc: 'a', quote: 'q' }] }))).toBe(false);
    expect(overlongText('I am sorry, I cannot')).toBe(false);
    expect(overlongText('')).toBe(false);
  });
  it('is true for any string in the reply, however deep', () => {
    expect(overlongText(reply({ text: over }))).toBe(true);
    expect(overlongText(reply({ items: [{ id: 'a', body: [over] }] }))).toBe(true);
    expect(overlongText(reply({ items: [{ id: 'a', nested: { more: over } }] }))).toBe(true);
  });
  it('is true when paragraphs that are saved into one cell together run over', () => {
    expect(overlongText(reply({ body: ['x'.repeat(20_000), 'y'.repeat(9_489)] }))).toBe(true);
    expect(overlongText(reply({ body: ['x'.repeat(20_000), 'y'.repeat(9_488)] }))).toBe(false);
    expect(overlongText(reply({ items: [{ need: ['x'.repeat(20_000), 'y'.repeat(20_000)] }] }))).toBe(true);
  });
  it('counts the strings of a list together as the app reads them, passing over entries that are not text', () => {
    expect(overlongText(reply({ body: ['x'.repeat(20_000), null, 'y'.repeat(20_000)] }))).toBe(true);
  });
  it('is true when the answer is over, whatever incidental object comes first in the reply', () => {
    const answer = reply({ items: [{ id: 'a', body: [over] }] });
    expect(overlongText(`I considered {"option": "a"}.\n${answer}`)).toBe(true);
  });
  it('reads a reply in a fence or with words around it, as the app reads every reply', () => {
    expect(overlongText(`Here it is:\n\`\`\`json\n${reply({ text: over })}\n\`\`\``)).toBe(true);
  });
});
