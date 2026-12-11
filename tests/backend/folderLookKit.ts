// @vitest-environment node
import type { Result } from '../../src/domain/result';
import { expectOk } from '../expectOk';
import { afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeDocuments } from '../../src/backend/documents';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';

const made: string[] = [];
afterAll(() => {
  for (const directory of made) fs.rmSync(directory, { recursive: true, force: true });
});

export function tmp() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
  made.push(directory);
  return directory;
}

export function put(root: string, relative: string, data: string | Uint8Array) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

let ticks = 0;
let skew = 0;
let freezeClock = false;

export function setSkew(value: number) {
  skew = value;
}

export function freezeFolderClock(value: boolean) {
  freezeClock = value;
}

const clock = () => new Date(Date.UTC(2026, 10, 17, 9, 0, 0, freezeClock ? ticks : ticks++) + skew).toISOString();

// The test indexes thousands of CSV files without a converter.
export const csv = (value: number | string) => `Item,Value\nline ${value},${value}\n`;
type PcOptions = { folders?: () => string[]; foldersNow?: () => string[]; settleMs?: number; id?: string };

export function pc(root: string, options: PcOptions = {}) {
  const sharedPath = path.join(root, 'shared');
  const shared = nodeFolder(sharedPath);
  const local = nodeFolder(path.join(root, options.id ? `local-${options.id}` : 'local'));
  const keeper = new StoreKeeper(new StandInService(), local, { limit: 500, clock, recheckMs: 0 });
  const indexed: string[] = [];
  const docs = nodeDocuments({
    shared, local, sharedPath, installId: options.id ?? 'A', keeper, clock,
    workPath: path.join(root, options.id ? `work-${options.id}` : 'work'),
    folders: async () => options.folders?.() ?? [path.join(root, 'vdr')],
    ...(options.foldersNow ? { foldersNow: options.foldersNow } : {}),
    onIndexed: (doc) => indexed.push(doc),
    settleMs: options.settleMs ?? 50,
  });
  return { docs, indexed, shared };
}

export const folder = (directory: string) => ({
  path: directory, label: path.basename(directory), files: 0, size: '', indexed: 0, reviewed: 0,
});

export function val<T>(result: Result<T>): T {
  expectOk(result);
  return result.value;
}

export const names = (docs: ReturnType<typeof nodeDocuments>) => docs.records('d1').map(({ rel }) => rel).sort();

/** Twenty facilities, five report types, and five years of quarterly reports. */
export function putQuarterlyReports(room: string) {
  const reports = [
    'Capital Expenditure', 'Liquidity Forecast', 'Maintenance Reserve', 'Insurance Claims', 'Debt Service',
  ];
  for (let year = 2022; year <= 2026; year++) {
    for (let quarter = 1; quarter <= 4; quarter++) {
      for (let facility = 1; facility <= 20; facility++) {
        const period = `Q${quarter} ${year}`;
        for (const report of reports) {
          const rel = `Finance/Facility ${facility}/${report} - ${period}.csv`;
          const row = `${report},Facility ${facility},${period},${facility * 12000}\n`;
          put(room, rel, `Report,Facility,Period,Amount\n${row}`);
        }
      }
    }
  }
}
/** Refuse directory listings for the paths the simulated PC cannot access. */
export function bar(blocked: () => string[]) {
  const readdirSync = fs.readdirSync;
  const readdir = fs.promises.readdir;
  const error = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (directory: string, ...args: any[]) => {
    if (blocked().includes(directory)) throw error();
    return (readdirSync as any)(directory, ...args);
  };
  (fs.promises as any).readdir = async (directory: string, ...args: any[]) => {
    if (blocked().includes(directory)) throw error();
    return (readdir as any)(directory, ...args);
  };
  return () => {
    (fs as any).readdirSync = readdirSync;
    (fs.promises as any).readdir = readdir;
  };
}

/** Count file reads separately from folder listings. */
export function opened(vdr: string) {
  const createReadStream = fs.createReadStream;
  const openSync = fs.openSync;
  const n = { count: 0 };
  (fs as any).createReadStream = (file: unknown, ...args: any[]) => {
    if (typeof file === 'string' && file.startsWith(vdr)) n.count++;
    return (createReadStream as any)(file, ...args);
  };
  (fs as any).openSync = (file: unknown, ...args: any[]) => {
    if (typeof file === 'string' && file.startsWith(vdr)) n.count++;
    return (openSync as any)(file, ...args);
  };
  const restore = () => {
    (fs as any).createReadStream = createReadStream;
    (fs as any).openSync = openSync;
  };
  return { n, restore };
}
