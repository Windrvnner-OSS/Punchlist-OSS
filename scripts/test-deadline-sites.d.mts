export function testDeadlineSites(file: string, source: string): {
  line: number;
  expression: string;
  allowed: boolean;
}[];

export function deadlineViolations(partition?: 'app' | 'backend' | 'other'): string[];
