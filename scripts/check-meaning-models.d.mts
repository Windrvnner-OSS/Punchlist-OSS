export const meaningModelManifest: URL;
export const bundledFiles: string[];
export function checkMeaningModels(
  root: string, options?: { manifest?: string | URL; licenses?: boolean; bundled?: boolean },
): Promise<void>;
export function verifySmokeStaging(root: string, options?: { manifest?: string | URL }): Promise<boolean>;
