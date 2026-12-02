/// <reference types="vite/client" />
// One page of a PDF in reading mode, drawn by PDF.js, which is loaded the first time a PDF is shown.
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useStore } from './hooks';
import { findQuoteInItems, itemStrings } from '../app/quoteMark';
import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

async function loadPdfJs() {
  const library = await import('pdfjs-dist/legacy/build/pdf.mjs');
  library.GlobalWorkerOptions.workerSrc = workerSrc;
  return library;
}

/**
 * The open file, kept while its pages are stepped through so each page is not a fresh read of the whole file; one at a
 * time.
 */
let held: { url: string; doc: Promise<any> } | null = null;
function openPdf(url: string): Promise<any> {
  if (held?.url === url) return held.doc;
  dropPdf();
  const doc = loadPdfJs().then((library) => library.getDocument({ url, isEvalSupported: false }).promise);
  held = { url, doc };
  doc.catch(() => {
    if (held?.doc === doc) held = null;            // a failed open is tried again next time
  });
  return doc;
}
/** Lets go of the file PDF.js holds open. */
export function dropPdf() {
  const was = held;
  held = null;
  was?.doc.then((doc) => doc.destroy(), () => {});
}

/** The parts of a PDF.js page used here. */
type PdfJsPage = {
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: { canvasContext: CanvasRenderingContext2D | null; viewport: { width: number; height: number } }):
    { promise: Promise<void>; cancel: () => void };
};

/** Pixels a drawn page may hold: a zoomed page on a 2x screen would reach 30 million. */
const MAX_PIXELS = 16e6;

/**
 * Draws one page of a PDF on a canvas off screen, as wide as `sheet` leaves it, at the screen's pixel density but never
 * past MAX_PIXELS (past that the browser scales it up). `onTask` is handed the render, so that it can be canceled.
 */
async function drawOffScreen(pdfPage: PdfJsPage, sheet: HTMLElement, onTask: (task: { cancel: () => void }) => void) {
  const style = getComputedStyle(sheet);
  const width = Math.max(200, sheet.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
  const actual = pdfPage.getViewport({ scale: 1 });
  const wanted = (width / actual.width) * (window.devicePixelRatio || 1);
  const most = Math.sqrt(MAX_PIXELS / (actual.width * actual.height));
  const viewport = pdfPage.getViewport({ scale: Math.min(wanted, most) });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const task = pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport });
  onTask(task);
  await task.promise;
  return canvas;
}

/** Copies a page drawn off screen onto the canvas shown, and frees the copy's memory at once. */
function copyIn(from: HTMLCanvasElement, to: HTMLCanvasElement) {
  to.width = from.width;
  to.height = from.height;
  to.getContext('2d')?.drawImage(from, 0, 0);
  from.width = 0;
  from.height = 0;
}

/** One drawing of a page: `gone` once it is no longer wanted; `task` the render under way, to cancel. */
type DrawJob = { gone: boolean; task: { cancel: () => void } | null };

/** The name of the page's registered highlight: the cited quote (styled in styles.css). */
const QUOTE_HIGHLIGHT = 'quote';

/**
 * Turns the text layer, laid out unturned at the page's own size, the way the page is shown (its /Rotate, in degrees),
 * and scales it to the width the canvas is shown at.
 */
function fitLayer(box: HTMLElement, canvas: HTMLCanvasElement) {
  const turn = Number(box.dataset.rotate) % 360;
  const sideways = turn % 180 !== 0;
  const shownWidth = sideways ? box.offsetHeight : box.offsetWidth;
  if (shownWidth === 0) return;
  const moves: Record<number, string> = {
    0: '',
    90: `translateX(${box.offsetHeight}px)`,
    180: `translate(${box.offsetWidth}px, ${box.offsetHeight}px)`,
    270: `translateY(${box.offsetWidth}px)`,
  };
  const move = moves[turn] ?? '';
  box.style.transform = `scale(${canvas.clientWidth / shownWidth}) ${move} rotate(${turn}deg)`;
}

/** Marks the range the app found for the quote in the layer's text, or clears the mark when there is none. */
function markQuote(layer: { textDivs: HTMLElement[] }, items: string[], quote: string | undefined) {
  CSS.highlights?.delete(QUOTE_HIGHLIGHT);
  const found = quote ? findQuoteInItems(items, quote) : null;
  const first = found && layer.textDivs[found.fromItem]?.firstChild;
  const last = found && layer.textDivs[found.toItem]?.firstChild;
  if (!found || !first || !last || !CSS.highlights) return;
  const range = new Range();
  range.setStart(first, Math.min(found.fromAt, first.textContent?.length ?? 0));   // a line break is not on screen
  range.setEnd(last, Math.min(found.toAt, last.textContent?.length ?? 0));
  CSS.highlights.set(QUOTE_HIGHLIGHT, new Highlight(range));
}

/**
 * Lays the page's text over its picture, so that it can be selected, copied and found, and marks the quote. A page with
 * no text, or a layer that fails, leaves the picture as it was.
 */
async function showText(pdfPage: any, box: HTMLElement, canvas: HTMLCanvasElement, quote: string | undefined,
  job: DrawJob) {
  const library = await loadPdfJs();
  if (job.gone) return;
  box.replaceChildren();
  const viewport = pdfPage.getViewport({ scale: 1, rotation: 0 });
  box.dataset.rotate = String(pdfPage.rotate);
  const layer = new library.TextLayer({ textContentSource: pdfPage.streamTextContent(), container: box, viewport });
  job.task = layer;
  await layer.render();
  if (job.gone) return;
  fitLayer(box, canvas);
  const items = itemStrings((await pdfPage.getTextContent()).items);
  if (job.gone) return;
  markQuote(layer, items, quote);
}

/**
 * Draws page `page` of the file at `url` off screen and then copies it in, so a zoom swaps the page at once instead of
 * blanking it. The PDF.js page, or null when the page was no longer wanted by the time it was drawn.
 */
async function drawPdfPage(url: string, page: number, sheet: RefObject<HTMLElement | null>,
  canvas: RefObject<HTMLCanvasElement | null>, job: DrawJob, onPages: (url: string, n: number) => void) {
  const doc = await openPdf(url);
  if (!job.gone) onPages(url, doc.numPages);
  const pdfPage = await doc.getPage(Math.min(page, doc.numPages));
  if (job.gone || !sheet.current || !canvas.current) return null;
  const offScreen = await drawOffScreen(pdfPage, sheet.current, (task) => {
    job.task = task;
  });
  if (job.gone || !canvas.current) return null;
  copyIn(offScreen, canvas.current);
  return pdfPage;
}

/** One page of a PDF, drawn by PDF.js. `onPages` is told how many pages the file has. */
export function PdfPage({ url, page, zoom, quote, onPages }: {
  url: string; page: number; zoom: number; quote?: string; onPages: (url: string, n: number) => void;
}) {
  const store = useStore();
  const sheet = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textBox = useRef<HTMLDivElement>(null);
  const drawn = useRef(false);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    const job: DrawJob = { gone: false, task: null };
    const draw = async () => {
      try {
        const pdfPage = await drawPdfPage(url, page, sheet, canvas, job, onPages);
        if (!pdfPage) return;
        drawn.current = true;
        setState('ready');
        await showText(pdfPage, textBox.current!, canvas.current!, quote, job).catch(() => {});
      } catch {
        if (!job.gone) setState('failed');
      }
    };
    // a zoom waits for the steps to settle
    const cancelDraw = store.after(drawn.current ? 120 : 0, () => void draw());
    return () => {
      job.gone = true;
      cancelDraw();
      job.task?.cancel();
      CSS.highlights?.delete(QUOTE_HIGHLIGHT);
    };
  }, [url, page, zoom, quote]);
  // the text layer follows the picture when the pane is resized
  useEffect(() => {
    const box = textBox.current;
    const picture = canvas.current;
    if (!box || !picture) return;
    const watch = new ResizeObserver(() => fitLayer(box, picture));
    watch.observe(picture);
    return () => watch.disconnect();
  }, []);
  if (state === 'failed') {
    return (
      <article class="page">
        <p class="loadfail">Couldn’t display this page.</p><div class="pg">Page {page}</div>
      </article>
    );
  }
  return (
    <article class={`page pdf ${state === 'ready' ? 'ready' : ''}`} ref={sheet}>
      <canvas ref={canvas} /><div class="textLayer" ref={textBox} /><div class="pg">Page {page}</div>
    </article>
  );
}
