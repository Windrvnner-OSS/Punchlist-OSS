import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Question } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { composeBackend } from '../../src/backend/compose';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { startHost } from '../../src/host/lifecycle';
import { resolveInstall } from '../../src/host/install';
import { hostServices } from '../../src/host/runtime';
import { pdf } from '../backend/docsKit';
import type { Backend } from '../../src/backend/compose';
import { base, type fixture, seed } from './hostLifecycleHarness';

export async function seedChatAttachment(options: ReturnType<typeof fixture>, dealId: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    return resultValue(await backend.docs.attach(dealId, {
      name: 'Operating agreement.pdf', bytes: pdf('Agreement covering operating costs.'),
    }));
  } finally {
    await backend.close();
  }
}

export async function durableQuestion(options: ReturnType<typeof fixture>, id: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const row = resultValue(await backend.repo.get('question', id));
    if (!row) throw new Error('Fixture question disappeared');
    return { ...row.envelope.data as Question, rev: row.rev };
  } finally {
    await backend.close();
  }
}

export async function durableQuestions(options: ReturnType<typeof fixture>, dealId: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const rows = resultValue(await backend.repo.list('question', dealId));
    return rows.map((row) => ({ ...row.envelope.data as Question, rev: row.rev }));
  } finally {
    await backend.close();
  }
}

// #1739: The host fixtures find LibreOffice the way the app does, on Windows too. A plain run skips the workbook
// cases when it is missing; check:all requires it, so they run there (docs/development.md).
export const hasHostOffice = process.env.PUNCHLIST_OFFICE === 'required'
  || resolveInstall({ appData: os.tmpdir() }).soffice() !== null;

export async function seedWorkbook(options: ReturnType<typeof fixture>) {
  const seedBegan = Date.now();
  try { return await seedWorkbookTimed(options); } finally { process.stderr.write(`[soffice-trace] seedWorkbook total ${Date.now() - seedBegan} ms` + "\n"); }
}

async function seedWorkbookTimed(options: ReturnType<typeof fixture>) {
  const input = await seed(options, undefined, undefined, ['What obligations remain outstanding?']);
  const soffice = options.install.soffice();
  if (!soffice) throw new Error('The host workbook fixture requires LibreOffice');
  const convert = libreOfficeConverter({ soffice, profile: path.join(options.home, 'workbook-profile') });
  const folder = path.join(options.home, 'log');
  const sheet = 'Lender log';
  const columns = ['No.', 'Question', 'Response'];
  mkdirSync(folder);
  const rows = [columns, ['1', 'Original', ''],
    ['2', 'What obligations remain outstanding?', 'The lender confirmed the remaining obligations.']];
  const workbook = resultValue(await libreOfficeSheets(convert).write(sheet, rows));
  const file = `Lender log.${workbook.ext}`;
  writeFileSync(path.join(folder, file), workbook.bytes);
  const env = { PUNCHLIST_FIXTURE_WORK: 'log', PUNCHLIST_FIXTURE_SOFFICE: soffice };
  const log = { name: sheet, folder, file, sheet, headerRow: 1, mapping: { n: 0, text: 1, response: 2 },
    headers: columns.map((label, column) => ({ label, column })) };
  const storeHost = resultValue(await startHost({ ...options, storeServices: hostServices }));
  let lenderQuestion = '';
  try {
    await storeHost.accept(async ({ store }) => {
      await store.loadDeal(input.dealId, { gaps: false });
      const questions = Object.values(store.get().questions);
      lenderQuestion = questions.find((question) => question.n === 2)!.id;
      const sent = Object.fromEntries(questions.map((question) => [
        question.id, { n: String(question.n), text: question.text, response: '' },
      ]));
      resultValue(await store.dispatch(store.commandNamed('KeepQaLog')!, { dealId: input.dealId, log }));
      resultValue(await store.dispatch(store.commandNamed('RecordQaLogExport')!, {
        dealId: input.dealId, name: log.name,
        last: { archive: '', at: new Date(base).toISOString(), by: '', sent, kept: {}, changed: {} },
      }));
      return store.dispatch(store.commandNamed('SetResponse')!, { ...input, response: 'App response' });
    }).then(resultValue);
  } finally {
    await storeHost.close();
  }
  const logs = nodeQaLogs({ convert });
  return { input, log, env, lenderQuestion, logs, read: () => logs.read(log, { sheet, headerRow: 1 }) };
}


export async function draftRecoveryHost(
  options: ReturnType<typeof fixture>, requested: () => void, returning: Promise<void>,
) {
  return resultValue(await startHost({
    ...options,
    storeServices(backend) {
      backend.ai.draft = async () => {
        requested();
        await returning;
        return ok({ status: 'found', text: 'Returned answer', sources: [] });
      };
      return hostServices(backend);
    },
  }));
}

export async function gatedRecoveryHost(options: ReturnType<typeof fixture>, hooks: {
  pause: Promise<void>;
  reading: () => void;
  gaps: Backend['ai']['gaps'];
  responses: Backend['ai']['responses'];
  listQuestions: (kind: string, dealId?: string) => void;
}) {
  return resultValue(await startHost({
    ...options,
    storeServices(backend) {
      const list = backend.repo.list.bind(backend.repo);
      let journalReads = 0;
      backend.repo.list = async (...args) => {
        if (args[0] === 'question') hooks.listQuestions(...args);
        if (args[0] === 'op' && ++journalReads === 2) {
          hooks.reading();
          await hooks.pause;
        }
        return list(...args);
      };
      return { ...hostServices(backend), ai: { ...backend.ai, gaps: hooks.gaps, responses: hooks.responses } };
    },
  }));
}
