/** A PDF's text, as PDF.js reports it. */
import { itemStrings } from '../domain/cite';

/** Each page's text of a PDF, in page order, as PDF.js reports it (a line break where it reports the end of a line). */
export async function pdfPageTexts(bytes: Uint8Array): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      out.push(itemStrings(content.items).join(''));
    }
    return out;
  } finally {
    await doc.destroy();
  }
}

/** Extracts a PDF's text in page order, preserving the line breaks reported by PDF.js. */
export async function pdfLines(bytes: Uint8Array): Promise<string> {
  return (await pdfPageTexts(bytes)).join('\n');
}
