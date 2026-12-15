// @vitest-environment node
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { chained } from '../../src/domain/errors';
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { readZip, partText, setPart, writeZip } from '../../src/backend/zipParts';
import { trackPaths } from './openedPaths';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { datedWorkbookNames } from './qaLogWorkingFiles';
import { libreOfficeConverter } from '../../src/backend/convert';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { exportDocument } from '../../src/domain/sheets';
import { hasOffice, soffice } from './officePrerequisites';
import { cachedWorkbook } from './workbookCache';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const at = new Date(2026, 10, 15, 16, 12);
const scope = 'Environmental permits and commercial approval conditions for project financing ';
const stem = scope.repeat(3).slice(0, 228).trimEnd().padEnd(228, 'A');
const file = `${stem}.xlsx`;
const foreign = `${stem}環.xlsx`;
const draft = 'No amendment recorded in the working draft';
const final = 'Signed amendment filed in the final document set';
const currentAnswer = 'The updated filing confirms compliance';
const keptAnswer = 'The updated filing remains outstanding';
const addedAnswer = 'The executed amendment is in the interconnection records';
const folders: string[] = [];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-base-lo-'));
const converter = libreOfficeConverter({ soffice, profile });

/** one real workbook of 2,100 questions with empty answers, converted once and edited into each version */
let emptyLog: Uint8Array | undefined;
async function emptyWorkbook(): Promise<Uint8Array> {
  if (emptyLog) return emptyLog;
  const facilities = ['battery installation', 'wind installation', 'solar array', 'interconnector'];
  const topics = ['interconnection agreement', 'discharge permit', 'completion bond', 'access easement',
    'energy purchase agreement', 'equipment warranty', 'habitat assessment', 'insurance policy',
    'construction schedule', 'tax equity contribution'];
  const requests = ['When was approval received under the', 'Please identify the renewal requirements of the',
    'Where is the current version of the', 'Which assignments require consent under the',
    'How does the lender verify compliance under the'];
  const rows: string[][] = Array.from({ length: 2100 }, (_, index) => {
    const phase = 1 + Math.floor(index / 200);
    const location = facilities[index % facilities.length];
    const topic = topics[Math.floor(index / 4) % topics.length];
    const request = requests[Math.floor(index / 40) % requests.length];
    return [String(index + 1), `${request} ${topic} for phase ${phase} of the ${location}?`, ''];
  });
  emptyLog = await cachedWorkbook(converter)(exportDocument('Sheet1', [['No.', 'Question', 'Response'], ...rows]));
  return emptyLog;
}

/** the workbook with each row's response set by `answer` (an empty answer is left as it is) */
function logBytes(empty: Uint8Array, answer: (index: number) => string): Buffer {
  const steps = Array.from({ length: 2100 }, (_, index) => {
    return { kind: 'cell' as const, row: index + 1, col: 2, value: answer(index) };
  }).filter((step) => step.value !== '');
  return Buffer.from(editXlsx(empty, 'Sheet1', steps));
}

function saveWithArchiveCollision(folder: string, foreignHoldsEdit: boolean, empty: Uint8Array) {
  const original = path.join(folder, file);
  const base = logBytes(empty, (index) => index < 120 ? draft : '');
  const current = logBytes(empty, (index) => index < 120 ? final : index < 240 ? currentAnswer : '');
  const kept = logBytes(empty, (index) => {
    if (index < 120) return draft;
    return index < 240 ? keptAnswer : index === 240 ? addedAnswer : '';
  });
  const foreignBase = foreignHoldsEdit ? kept : logBytes(empty, (index) => index < 120 ? final : '');
  fs.writeFileSync(original, base);
  fs.writeFileSync(path.join(folder, foreign), foreignBase);
  const rename = fs.renameSync;
  const write = fs.writeFileSync;
  let aside = '';
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== original) {
      rename(from, to);
      if (from === aside) aside = String(to);
      return;
    }
    const update = saveLog({ folder, file: foreign, bytes: foreignBase, was: sha256(foreignBase), at });
    expect(update.status).toBe('written');
    write(original, kept);
    rename(from, to);
    aside = String(to);
    write(original, current);
  });
  const where = trackPaths();
  vi.spyOn(fs, 'writeFileSync').mockImplementation((target, bytes, options) => {
    if (where(target).includes(' saved meanwhile')) throw new Error('Archive copy is unavailable');
    write(target, bytes, options);
  });
  expect(() => saveLog({ folder, file, bytes: base, was: sha256(base), at })).toThrow('Archive copy is unavailable');
  vi.restoreAllMocks();

  const savedArchive = path.join(folder, '01. Archive');
  const competingBase = path.join(savedArchive, `${stem} 2026-11-15 1612.xlsx`);
  const expectedBase = path.join(savedArchive, `${stem} 2026-11-15 1612 (2).xlsx`);
  expect(sha256(fs.readFileSync(expectedBase))).toBe(sha256(base));
  expect(sha256(fs.readFileSync(competingBase))).toBe(sha256(foreignBase));
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((name: fs.PathLike, options?: never) => {
    const result = stat(name, options) as fs.Stats;
    if (name === expectedBase) result.ctimeMs -= 135_000;
    if (name === competingBase) result.ctimeMs -= 130_000;
    if (name === aside) result.ctimeMs -= 125_000;
    return result;
  }) as typeof fs.statSync);
  return { expectedBase, competingBase, kept };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const cases = [
  'unchanged', 'changed before read', 'changed during copy', 'removed during copy', 'copied by another log',
];

it.skipIf(!hasOffice).each(cases)('uses a verified base (%s)', async (change) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-base-'));
  folders.push(folder);
  const foreignHoldsEdit = change === 'copied by another log';
  const empty = await emptyWorkbook();
  const { expectedBase, competingBase, kept } = saveWithArchiveCollision(folder, foreignHoldsEdit, empty);
  const changed = change !== 'unchanged' && !foreignHoldsEdit;
  const copy = fs.copyFileSync;
  if (change === 'changed before read') copy(competingBase, expectedBase);
  if (change === 'changed during copy' || change === 'removed during copy') {
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (from === expectedBase && change === 'changed during copy') copy(competingBase, expectedBase);
      if (from === expectedBase && change === 'removed during copy') fs.rmSync(expectedBase);
      copy(from, to, mode);
    });
  }
  const logs = nodeQaLogs({ convert: converter });
  const opts = { sheet: 'Sheet1', headerRow: 1 };
  const read = await logs.read({ folder, file }, { ...opts, kept: { n: 0, text: 1 } });
  if (!read.ok || !read.value.kept) throw new Error('The kept log was not read');
  const { steps, files, clashes } = read.value.kept;
  expect(clashes).toHaveLength(changed ? 0 : 120);
  expect(steps).toEqual(changed ? [] : [{ kind: 'cell', col: 2, row: 241, value: addedAnswer }]);
  const result = await logs.save({ folder, file, sheet: opts.sheet, steps, stamp: read.value.stamp });
  expect(result.ok && result.value.status).toBe('written');
  const settled = await logs.settle!({ folder, file, kept: files });
  expect(settled.ok && settled.value.gone).toHaveLength(1);
  expect(files[0]).toMatchObject(changed ? { left: true } : { clashes: expect.any(Array) });
  const saved = await logs.read({ folder, file }, opts);
  if (!saved.ok) throw chained(saved.error.message, saved.error);
  expect(saved.value.rows).toHaveLength(2100);
  expect(saved.value.rows.slice(0, 120).every((row) => row[2] === final)).toBe(true);
  expect(saved.value.rows.slice(120, 240).every((row) => row[2] === currentAnswer)).toBe(true);
  expect(saved.value.rows[240][2]).toBe(changed ? '' : addedAnswer);
  const archive = path.join(folder, '01. Archive');
  const filed = fs.readdirSync(archive).find((name) => name.includes(' saved meanwhile'));
  expect(filed && sha256(fs.readFileSync(path.join(archive, filed)))).toBe(sha256(kept));
}, processTimeout);

function workbookVersion(note: string): Buffer {
  const zip = readZip(fs.readFileSync(path.resolve('tests/fixtures/excel-1900.xlsx')));
  const sheet = 'xl/worksheets/sheet1.xml';
  const xml = partText(zip, sheet)!;
  const rows = Array.from({ length: 2376 }, (_, index) => {
    const row = index + 1;
    return `<row r="${row}"><c r="A${row}"><v>${row}</v></c>` +
      `<c r="D${row}" t="inlineStr"><is><t>${note} ${row}</t></is></c></row>`;
  });
  setPart(zip, sheet, xml.replace(/<sheetData>[\s\S]*?<\/sheetData>/, `<sheetData>${rows.join('')}</sheetData>`));
  return Buffer.from(writeZip(zip));
}

it('Deferred save keeps distinct archive and moved workbook', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-versions-'));
  folders.push(folder);
  const file = 'Q&A.xlsx';
  const live = path.join(folder, file);
  const base = workbookVersion('Reviewed workbook');
  const moved = workbookVersion('Peer notes in unmapped cells');
  const occupant = workbookVersion('Other peer copy');
  expect(new Set([base, moved, occupant].map(sha256)).size).toBe(3);
  fs.writeFileSync(live, base);
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
    expect(from).toBe(live);
    fs.writeFileSync(live, moved);
    rename(from, to);
    fs.writeFileSync(live, occupant);
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const saved = saveLog({ folder, file, bytes: base, was: sha256(base), at });
    expect(saved).toMatchObject({ status: 'later', reason: 'conflict' });
  } finally {
    installErrorNotes(undefined);
  }
  expect(fs.readFileSync(live)).toEqual(occupant);
  const dir = path.join(folder, '01. Archive');
  const held = fs.readdirSync(dir).map((name) => sha256(fs.readFileSync(path.join(dir, name))));
  expect(held.sort()).toEqual([sha256(base), sha256(moved)].sort());
  const retained = fs.readdirSync(dir).find((name) => name.includes(' saved meanwhile'));
  expect(notes).toContainEqual(expect.objectContaining({ text: expect.stringContaining(path.join(dir, retained!)) }));

});

it('An archive uses the checked workbook bytes after a peer saves before the archive read', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-checked-base-'));
  folders.push(folder);
  const file = 'Q&A.xlsx';
  const live = path.join(folder, file);
  const base = workbookVersion('Clause review already checked');
  const peer = workbookVersion('Peer response entered before archiving');
  fs.writeFileSync(live, base);
  const list = fs.readdirSync;
  let saved = false;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, options?: { withFileTypes?: boolean }) => {
    if (!saved && dir === folder && options?.withFileTypes) {
      saved = true;
      fs.writeFileSync(live, peer);
    }
    return Reflect.apply(list, fs, [dir, options]);
  }) as typeof fs.readdirSync);
  const logs = nodeQaLogs({ now: () => at });
  const result = await logs.save({
    folder, file, sheet: 'Sheet', steps: [{ kind: 'cell', row: 12, col: 2, value: 'Updated response' }],
    stamp: sha256(base),
  });
  expect(saved).toBe(true);
  expect(result).toMatchObject({ ok: true, value: { status: 'later', reason: 'conflict' } });
  expect(fs.readFileSync(live)).toEqual(peer);
  const archive = path.join(folder, '01. Archive');
  const archived = datedWorkbookNames(archive).map((name) => sha256(fs.readFileSync(path.join(archive, name))));
  expect(archived).toEqual([sha256(base)]);
}, processTimeout);

it('keeps the peer workbook that takes an earlier retry baseline at cleanup', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-cleanup-peer-'));
  folders.push(folder);
  const file = 'Q&A.xlsx';
  const live = path.join(folder, file);
  const base = workbookVersion('Checked workbook');
  const peer = workbookVersion('Peer edit at cleanup');
  const update = workbookVersion('App update');
  fs.writeFileSync(live, base);
  const link = fs.linkSync;
  const open = fs.openSync;
  const busy = Object.assign(new Error('Workbook busy'), { code: 'EBUSY' });
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to === live && String(from).endsWith('.tmp')) throw busy;
    link(from, to);
  });
  let refused = false;
  vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (!refused && name === live && flags === 'wx') {
      refused = true;
      throw busy;
    }
    return open(name, flags, mode);
  });
  const save = () => saveLog({ folder, file, bytes: update, was: sha256(base), at });
  expect(save()).toEqual({ status: 'later', reason: 'conflict' });
  vi.restoreAllMocks();

  const baseline = fs.readdirSync(folder).find((name) => name.endsWith('.old'));
  expect(baseline).toBeDefined();
  const recovery = path.join(folder, baseline!);
  const remove = fs.rmSync;
  let peerSaved = false;
  vi.spyOn(fs, 'rmSync').mockImplementation((name, options) => {
    if (!peerSaved && (String(name).endsWith('.tmp') || String(name).includes('punchlist-staging-'))) {
      peerSaved = true;
      fs.writeFileSync(recovery, peer);
    }
    remove(name, options);
  });
  expect(save().status).toBe('written');
  expect(peerSaved).toBe(true);
  expect(fs.readFileSync(recovery)).toEqual(peer);
});

it.each(['before the move', 'between move and publication'])('keeps a 2,376-row peer workbook %s', (when) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-peer-'));
  folders.push(folder);
  const file = 'Q&A.xlsx';
  const live = path.join(folder, file);
  const base = workbookVersion('Checked workbook');
  const peer = workbookVersion('Peer edit in unmapped cells');
  fs.writeFileSync(live, base);
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === live && when === 'before the move') fs.writeFileSync(live, peer);
    rename(from, to);
    if (from === live && when === 'between move and publication') fs.writeFileSync(live, peer);
  });
  const result = saveLog({ folder, file, bytes: workbookVersion('App update'), was: sha256(base), at });
  expect(result).toEqual({ status: 'later', reason: 'conflict' });
  expect(fs.readFileSync(live)).toEqual(peer);
  const archive = path.join(folder, '01. Archive');
  expect(datedWorkbookNames(archive).map((name) => fs.readFileSync(path.join(archive, name)))).toEqual([base]);
});
