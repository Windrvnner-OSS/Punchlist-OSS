import fs from 'node:fs';
import path from 'node:path';
import { fail, ok, type Result } from '../domain/result';
import type { DocumentFileView } from '../ports';
import { pdfPages } from './convert';
import { makeStagingFolder } from './temporaryFile.mjs';

/** #1766: Publish a complete PDF outside the preview cache and indexing cleanup paths. */
export async function retainDocumentPdf(file: string, convert: (directory: string) => Promise<string>) {
  if (fs.existsSync(file)) return file;
  const directory = path.dirname(file);
  const stage = makeStagingFolder(directory);
  try {
    const staged = await convert(stage);
    await pdfPages(await fs.promises.readFile(staged));
    fs.renameSync(staged, file);
    return file;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** #2265: the one refusal for a page a PDF does not have, for opening the file and for opening a citation */
export const pageOutside = (page: number, pages: number) =>
  fail({ kind: 'invalid', message: `Page ${page} is outside this ${pages}-page PDF` });

export async function documentFileView(file: string, page: number): Promise<Result<DocumentFileView>> {
  const pages = await pdfPages(await fs.promises.readFile(file));
  if (page > pages) return pageOutside(page, pages);
  return ok({ path: path.resolve(file), pages, page });
}
