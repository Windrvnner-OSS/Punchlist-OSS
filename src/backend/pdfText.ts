/** A PDF's text, as PDF.js reports it. */
import type { PDFPageProxy } from 'pdfjs-dist';
import { itemStrings } from '../domain/cite';

interface PdfAnnotation {
  contentsObj?: { str?: string };
  fieldType?: string;
  fieldValue?: string | string[];
  options?: { exportValue: string; displayValue: string }[];
}

function annotationText({ contentsObj, fieldType, fieldValue, options }: PdfAnnotation): string[] {
  const text = contentsObj?.str ? [contentsObj.str] : [];
  if (fieldType === 'Tx' && typeof fieldValue === 'string' && fieldValue) text.push(fieldValue);
  if (fieldType === 'Ch' && Array.isArray(fieldValue)) {
    for (const value of fieldValue) {
      const label = options?.find(({ exportValue }) => exportValue === value)?.displayValue ?? value;
      if (label) text.push(label);
    }
  }
  return text;
}

/** Read both text projections from one page stream and its visible annotations (evidence projection audit). */
export async function readPdfPageText(page: PDFPageProxy): Promise<{ text: string; wordText: string }> {
  const content = await page.getTextContent();
  const annotations: PdfAnnotation[] = await page.getAnnotations({ intent: 'display' });
  const extra = annotations.flatMap(annotationText);
  const withAnnotations = (body: string) => [...(body ? [body] : []), ...extra].join('\n');
  return {
    text: withAnnotations(itemStrings(content.items).join('')),
    wordText: withAnnotations(content.items.map((item) => ('str' in item ? item.str : '')).join(' ')),
  };
}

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
      out.push((await readPdfPageText(await doc.getPage(i))).text);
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
