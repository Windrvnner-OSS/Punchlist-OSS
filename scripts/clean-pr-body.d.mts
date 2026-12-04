export function stripAttribution(body: string): string;

export function cleanPullRequest(options: {
  body: string | null;
  patchBody: (body: string) => void | Promise<void>;
  readBody?: () => string | null | Promise<string | null>;
  attempts?: number;
}): Promise<{ changed: boolean; remaining: string[] }>;
