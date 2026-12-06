import fs from 'node:fs';
import path from 'node:path';
import { fail, ok, type Result } from '../domain/result';
import type { DocumentFileView } from '../ports';
import { pdfPages } from './convert';

/** #1766: Publish a complete PDF outside the preview cache and indexing cleanup paths. */
export async function retainDocumentPdf(file: string, convert: (directory: string) => Promise<string>) {
  if (fs.existsSync(file)) return file;
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const stage = fs.mkdtempSync(path.join(directory, 'convert-'));
  try {
    const staged = await convert(stage);
    await pdfPages(await fs.promises.readFile(staged));
    fs.renameSync(staged, file);
    return file;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export async function documentFileView(file: string, page: number): Promise<Result<DocumentFileView>> {
  const pages = await pdfPages(await fs.promises.readFile(file));
  if (page > pages) return fail({ kind: 'invalid', message: `Page ${page} is outside this ${pages}-page PDF` });
  return ok({ path: path.resolve(file), pages, page });
}
