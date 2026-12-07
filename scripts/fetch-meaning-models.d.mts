export const releaseUrl: string;
export function downloadZip(url?: string): Promise<Uint8Array>;
export function ensureMeaningModels(
  dir: string,
  options?: { fetchZip?: () => Promise<Uint8Array>; manifest?: string | URL },
): Promise<void>;
