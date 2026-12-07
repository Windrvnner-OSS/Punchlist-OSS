export function bundleMeaningModels(
  outDir: string,
  options?: { cache?: string; fetchZip?: () => Promise<Uint8Array>; manifest?: string | URL },
): Promise<void>;
