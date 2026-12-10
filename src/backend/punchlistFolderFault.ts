import { copiedFields } from '../domain/errors';
import { errorText } from '../domain/result';
import type { Folder } from './folder';

export class PunchlistFolderFault extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    Object.assign(this, copiedFields(options.cause));
  }
}

// #457: mark a system error at the Punchlist folder boundary, not at the caller of a mixed local/shared operation.
function punchlistFolderIo<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string' || !/^E[A-Z]+$/.test(code)) throw error;
    throw new PunchlistFolderFault(errorText(error), { cause: error });
  }
}

type JournalFiles = Pick<Folder, 'list' | 'read' | 'append' | 'readTail' | 'modifiedAt' | 'stat'>
  & Partial<Pick<Folder, 'size'>>;
type MeasuredJournal = JournalFiles & Pick<Folder, 'size'>;

export function punchlistJournal(folder: MeasuredJournal): MeasuredJournal;
export function punchlistJournal(folder: JournalFiles): JournalFiles;
export function punchlistJournal(folder: JournalFiles): JournalFiles {
  return {
    list: () => punchlistFolderIo(() => folder.list()),
    read: (name) => punchlistFolderIo(() => folder.read(name)),
    append: (name, text) => punchlistFolderIo(() => folder.append(name, text)),
    ...(folder.size ? { size: (name: string) => punchlistFolderIo(() => folder.size!(name)) } : {}),
    ...(folder.readTail ? { readTail: (name: string) => punchlistFolderIo(() => folder.readTail!(name)) } : {}),
    ...(folder.stat ? { stat: (name: string) => punchlistFolderIo(() => folder.stat!(name)) } : {}),
    ...(folder.modifiedAt ? { modifiedAt: (name: string) => punchlistFolderIo(() => folder.modifiedAt!(name)) } : {}),
  };
}
