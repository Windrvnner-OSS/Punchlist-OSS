export function shownIn(prompt: string): string[] {
  const candidates = prompt.split('\nCandidates:\n')[1] ?? '';
  return [...candidates.matchAll(/^BEGIN DOCUMENT TEXT (doc_\w+)$/gm)].map((match) => match[1]);
}

export function subjectIn(prompt: string): string {
  return /Subject:\nBEGIN DOCUMENT TEXT (doc_\w+)/.exec(prompt)![1];
}

