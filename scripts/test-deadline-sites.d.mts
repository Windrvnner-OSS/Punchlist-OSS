export function testDeadlineSites(file: string, source: string, read?: (file: string) => string | undefined): {
  file?: string;
  line: number;
  expression: string;
  allowed: boolean;
}[];

export function deadlineViolations(slice?: number, slices?: number): string[];
