export const required: [file: string, name: string][];
export const guardFiles: string[];
export const windowsAcl: [file: string, name: string][];

type ReportTest = { file: string; fullName: string; status: string };
export function missingPassingTests(
  requiredTests: [file: string, name: string][], results: ReportTest[],
): [file: string, name: string][];
