const loaders = import.meta.glob<typeof import('./pdfJsLibrary')>('./pdfJsLibrary.ts');

export function loadPdfJs() {
  return loaders['./pdfJsLibrary.ts']();
}
