/** Per-process document IDs for APIs that take complete PDFs and text inline. */
import { randomUUID } from 'node:crypto';
import { SERVICE } from '../control';
import { directWorkbookReader, storable } from './modelDocuments';
import type { ModelUpload } from './service';
import type { Converter } from './convert';

export type InlineDocument = { name: string; type: string; data: string; transcript?: boolean };

export function inlineDocuments(convert?: Converter) {
  const files = new Map<string, InlineDocument>();
  return {
    prepareWorkbook: directWorkbookReader(convert),
    async upload(file: ModelUpload) {
      const { bytes, type } = await storable(file, convert, true);
      const data = Buffer.from(bytes).toString(type === 'application/pdf' ? 'base64' : 'utf8');
      const id = `inline_${randomUUID()}`;
      files.set(id, { name: file.name.replace(/[\\/]/g, '_'), type, data, transcript: file.transcript });
      return id;
    },
    textSize(ids: readonly string[], render: (file: InlineDocument) => string) {
      return ids.reduce((sum, id) => {
        const file = files.get(id);
        return sum + (file && file.type !== 'application/pdf' ? Buffer.byteLength(render(file)) : 0);
      }, 0);
    },
    async remove(id: string) { files.delete(id); },
    async list() { return Array.from(files, ([id, file]) => ({ id, name: file.name })); },
    parts<T>(ids: string[] | undefined, part: (file: InlineDocument) => T) {
      return (ids ?? []).map((id) => {
        const file = files.get(id);
        // a document the store keeper rotated out, refused as a service refuses a lost file (#411): 404 starts recovery
        if (!file) throw Object.assign(new Error(`${SERVICE} no longer has this document.`), { status: 404 });
        return part(file);
      });
    },
  };
}
