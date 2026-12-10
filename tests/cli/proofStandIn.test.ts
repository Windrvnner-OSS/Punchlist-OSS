import { expect, test } from 'vitest';
import { standInScript } from './proof/standIn';

test('a key-information search does not replace an in-flight checklist search in the proof', () => {
  const system = 'You are checking a batch of due-diligence checklist items';
  const checklist = 'Check the checklist.\n\nBEGIN DOCUMENT TEXT i_one\n'
    + 'Does the contract name the target?\nEND DOCUMENT TEXT i_one';
  const keyInformation = 'Find the documents.\n\nBEGIN DOCUMENT TEXT read\n'
    + 'Find the sponsor, the buyer, the seller, the target, '
    + 'the lenders and advisers, and the deal details.\nEND DOCUMENT TEXT read';
  const ask = (prompt: string) => JSON.parse(standInScript({ system, prompt }));
  ask(`${checklist}\n\nThis is turn 1 of at most 5.`);
  ask(`${keyInformation}\n\nThis is turn 1 of at most 5.`);
  expect(ask(`${checklist}\n\nThis is turn 2 of at most 5.`)).toEqual({
    items: [{ id: 'i_one', result: 'gap', where: [] }],
  });
});

test('the proof read cites the purchase agreement rather than a different listed document', () => {
  const unrelated = 'doc_111111111111111111111111';
  const agreement = 'doc_222222222222222222222222';
  const prompt = `Documents:\n${unrelated}: Lunch menu.pdf\n${agreement}: Legal/Purchase agreement.pdf (1 pages)\n\n`
    + "Identify the deal's key information from these documents.";

  expect(JSON.parse(standInScript({ prompt }))).toEqual({
    parties: [{
      role: 'Target',
      name: 'Proseware Holdings',
      sources: [{ doc: agreement, page: 1, quote: 'The target is Proseware Holdings.' }],
    }],
    details: '',
  });
});

test('the proof sorts ordinary PDFs without recording a rejected report reply', () => {
  const prompt = 'These are files in the data room of a project-finance deal, each by its id and path:\n'
    + 'doc_111111111111111111111111: Credit Agreement.pdf\n\n'
    + 'Reply as JSON: {"reports": ["an id", "another id"], "unsure": ["an id"]}';

  expect(JSON.parse(standInScript({ prompt }))).toEqual({ reports: [], unsure: [] });
});
