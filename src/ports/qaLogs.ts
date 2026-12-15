import type { KeptAsk } from '../domain/keptMerge';
import type { Mapping } from '../domain/importExport';
import type { QaLogLayout } from '../domain/qaLogLayout';
import type { Result } from '../domain/result';
import type { SheetEdit } from '../domain/sheets';

/**
 * The team owns the Q&A log file and can edit it with or without the app. `folder` and `file` identify it.
 */
type QaLogPlace = { folder: string; file: string };
type QaLogReadOptions = {
  sheet: string;
  headerRow: number;
  layout?: QaLogLayout;
  kept?: { text: number; n?: number; by?: number };
};

/** `busy`: an owner file stopped the save (#2451). `conflict`: the bytes or the publication changed meanwhile. */
export type LogLater = { status: 'later'; reason: 'busy'; by?: string } | { status: 'later'; reason: 'conflict' };

export interface QaLogFiles {
  /** Hash the current file bytes without parsing the workbook. */
  stamp(at: QaLogPlace): Promise<Result<string>>;
  /**
   * Read the log as an import reads it. `stamp` identifies those bytes. A linked update verifies `layout` and
   * returns the resolved mapping.
   * With `kept`, resolve the question, number, and Submitted by columns for retained edits. The table reflects
   * `kept.steps`. The update saves those steps with its own and reports `kept.clashes` where the log's value wins.
   * `kept.files` identifies the copies to settle, with `left` for omitted edits and the rows and steps each supplied.
   */
  read(at: QaLogPlace, opts: QaLogReadOptions): Promise<Result<{
    columns: string[];
    cols: number[];
    mapping?: Mapping;
    rows: string[][];
    lines: number[];
    lastRow: number;
    stamp: string;
    /** Delay before checking again for retained edits, even when the workbook bytes do not change. */
    retainedRetryAfter?: number;
    /** A retained edit is too young or unreadable for now. It is found by the log's file name, which must stay. */
    retainedEditWaiting?: true;
    kept?: {
      files: { name: string; hash: string; left?: true; clashes?: number[]; steps?: true }[];
      steps: SheetEdit[];
      clashes: number[];
      /** rows that read alike, for the person to say where each goes */
      ask?: (KeptAsk & { file: string })[];
    };
  }>>;
  /**
   * Archive retained edits after saving the update, then remove them from the log folder. An edit the archive refuses
   * is marked as brought in and filed at a later update.
   */
  settle?(req: QaLogPlace & { kept: { name: string; hash: string; left?: boolean }[] })
    : Promise<Result<{ gone: string[] }>>;
  /**
   * Write `steps` into the bytes identified by `stamp`, archiving the version being replaced. An open or changed
   * workbook returns `later`. Its lock file may name the person who has it open.
   * A .csv, .xls or .xlsb log is never written: the update is saved as a new .xlsx beside it and `file` names
   * that workbook, which is the log from then on; the original is left as it was and is the `archive`.
   */
  save(req: QaLogPlace & { sheet: string; steps: SheetEdit[]; stamp: string })
    : Promise<Result<{ status: 'written'; archive: string; stamp: string; file?: string }
      | LogLater>>;
  /**
   * A new log in `folder`, under `file` or, if that name is taken, the first free "name (2).ext". Gives the name it got
   * and the `stamp` of the bytes written, which `stamp` returns for the same bytes.
   */
  create(req: QaLogPlace & { bytes: Uint8Array }): Promise<Result<{ file: string; stamp: string }>>;
}
