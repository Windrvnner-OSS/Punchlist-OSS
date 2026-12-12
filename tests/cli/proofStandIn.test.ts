import { indexWords } from '../../src/domain/words';
import { evidenceOf } from '../../src/backend/familyEvidence';
import { familyComponents } from '../../src/backend/familyRound';
import { readFamilyPairs, settleFamilies } from '../../src/backend/familySettlement';
import { pdfPageTexts } from '../../src/backend/pdfText';
import { expect, test } from 'vitest';
import { sha256 } from '../../src/domain/sha256';
import { docIdFor } from '../../src/domain/documentId';
import {
  FIRST_REVISION, SECOND_REVISION, FIRST_REVISION_BYTES, FIRST_REVISION_ID, SECOND_REVISION_BYTES, SECOND_REVISION_ID,
} from './proof/documentScenario';
import { standInScript } from './proof/standIn';
import { hostModel } from '../../src/host/hostModel';
import { tokenHolder } from '../../src/backend/signInToken';

test('the proof revision IDs match the app IDs of the fixture PDFs', () => {
  expect(FIRST_REVISION_ID).toBe(docIdFor(sha256(FIRST_REVISION_BYTES)));
  expect(SECOND_REVISION_ID).toBe(docIdFor(sha256(SECOND_REVISION_BYTES)));
});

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

test('the proof describes only attached arrivals in the combined impact reply', () => {
  const attached = 'doc_111111111111111111111111';
  const unattached = 'doc_222222222222222222222222';
  const prompt = `BEGIN DOCUMENT TEXT ${unattached}\nOther.pdf\nEND DOCUMENT TEXT ${unattached}\n\n`
    + `Attached documents:\n${attached}: Finance/Credit Agreement.pdf (3 pages)\n\n`
    + 'Describe each attached document, by its document id, in the same reply.\n'
    + 'Which of them could the new documents change?';

  expect(JSON.parse(standInScript({ prompt }))).toEqual({
    affected: [],
    descriptions: [{
      docId: attached, summary: expect.any(String), keywords: ['lock-up'], version: null, date: null,
    }],
  });
});

test('concurrent draft searches each read the folder they opened', async () => {
  const holder = tokenHolder({});
  holder.set('proof');
  const model = hostModel(holder);
  model.script = standInScript;
  const system = 'You are checking a batch of due-diligence checklist items';
  const ask = (prompt: string, conversation?: string) => model.converse({
    model: 'standard', system, prompt, conversation,
  });
  const begin = (question: string) => 'Find the documents that answer the request below.\n\n'
    + `BEGIN DOCUMENT TEXT read\n${question}\nEND DOCUMENT TEXT read\n\nThis is turn 1 of at most 5.`;
  const [first, second] = await Promise.all([ask(begin('First question')), ask(begin('Second question'))]);
  const root = 'Subfolders:\n  Finance — 1 document\n\nThis is turn 2 of at most 5.';
  for (const run of [first, second]) {
    const reply = await ask(root, run.conversation);
    expect(JSON.parse(reply.text)).toEqual({ tool: 'open_folder', folder: 'Finance' });
  }
  const file = 'Finance/Credit Agreement.pdf';
  const folder = `Files:\n  ${file} — Credit agreement\n\nThis is turn 3 of at most 5.`;
  for (const run of [first, second]) {
    const reply = await ask(folder, run.conversation);
    expect(JSON.parse(reply.text)).toEqual({ tool: 'read', docs: [file] });
  }
});

test('the proof PDFs are nominated from paths and page text and, stating no version, go to the model', async () => {
  const pages = await Promise.all([FIRST_REVISION_BYTES, SECOND_REVISION_BYTES].map(pdfPageTexts));
  const docs = [FIRST_REVISION, SECOND_REVISION].map((name, index) => evidenceOf({
    docId: String(index), name, hash: String(index), folder: 'Room', rel: '02 Drafts/' + name,
    size: 1, pages: pages[index].length, words: indexWords(pages[index].join(' ')),
  }, { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!);
  const components = familyComponents(docs);
  expect(components).toHaveLength(1);
  const checked = await readFamilyPairs(docs, components[0].pairs, {
    text: async (id) => ({ text: pages[Number(id)].join(' '), pages: pages[Number(id)] }),
    markup: async () => null,
  });
  expect(settleFamilies(docs, checked, new Map()).groups[0].status).toBe('unclear');
});
