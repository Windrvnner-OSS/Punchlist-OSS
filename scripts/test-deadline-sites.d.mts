export function testDeadlineSites(file: string, source: string, read?: (file: string) => string | undefined): {
  line: number;
  expression: string;
  allowed: boolean;
}[];

export function deadlineViolations(slice?: number, slices?: number): string[];
