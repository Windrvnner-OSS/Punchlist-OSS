import type { Deal } from './model';

export type MemoryChange = { topic: string; text: string | null };

export const PARTIES_TOPIC = 'parties';

export function memoryText(deal: Pick<Deal, 'memory'>, topic: string): string {
  return deal.memory.find((entry) => entry.topic === topic)?.text ?? '';
}

export function replaceTopic(old: Deal['memory'], topic: string, text: string): Deal['memory'] {
  const memory = [...old];
  const index = memory.findIndex((entry) => entry.topic === topic);
  if (index < 0) memory.push({ topic, text });
  else memory[index] = { topic, text };
  return memory;
}

/** Apply an agent's changed files to the topics present at write time (#1739). */
export function applyMemoryChanges(before: Deal['memory'], changes: MemoryChange[]): Deal['memory'] {
  let memory = before;
  for (const { topic, text } of changes) {
    memory = text === null
      ? memory.filter((entry) => entry.topic !== topic)
      : replaceTopic(memory, topic, text);
  }
  return memory;
}

/**
 * Keep separators separately so edits leave the rest of the topic untouched. A final separator ends a line
 * without creating another addressed line (#1739).
 */
export function memoryLines(text: string): string[] {
  const parts = text.split(/(\r\n|\n|\r)/);
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** Append after the last separator, or use that same separator if the last line is unterminated (#1739). */
export function appendMemoryLine(text: string, line: string): string {
  const parts = memoryLines(text);
  const needsSeparator = parts.length % 2 === 1;
  if (!needsSeparator) return text + line;
  return text + (parts.at(-2) ?? '\n') + line;
}

const ROLE_SEPARATOR = ': ';
const ROLES_JOINER = ' / ';

/** A party holds all its roles on one line, written "Sponsor / Buyer" (#1739). */
export const partyRoles = (role: string): string[] => role.split(ROLES_JOINER).map((one) => one.trim()).filter(Boolean);
const NOTE_SEPARATOR = ' — ';

/** Refuse values that the editable bullet format cannot read back as written (#1739). */
export function partyFormatProblem({ role, name }: { role: string; name: string }): string | undefined {
  if (/[\r\n]/.test(role + name)) return 'The role and name must each fit on one line';
  if (!role.trim() || !name.trim()) return 'Enter both a role and a name';
  if (role.includes(ROLE_SEPARATOR)) return 'The role cannot contain ": "';
  if (name.includes(NOTE_SEPARATOR)) return 'The name cannot contain " — "';
  if (name.endsWith(NOTE_SEPARATOR.trimEnd())) return 'The name cannot end with " —" before a note';
}

export function isPartyBullet(line: string): boolean {
  return /^[-*+] /.test(line);
}

/** Parse the editable bullet format without changing the written role or name (#1739). */
export function parseParty(line: string): { role: string; name: string } | undefined {
  if (!isPartyBullet(line)) return;
  const colon = line.indexOf(ROLE_SEPARATOR, 2);
  if (colon < 0) return;
  const role = line.slice(2, colon);
  const nameStart = colon + ROLE_SEPARATOR.length;
  const note = line.indexOf(NOTE_SEPARATOR, nameStart);
  const name = line.slice(nameStart, note < 0 ? undefined : note);
  if (role.trim() && name.trim()) return { role, name };
}

/** The same bullet with one more role and the note's new source; the written text is otherwise untouched (#1739). */
export function withPartyRole(line: string, role: string, source: string): string {
  const colon = line.indexOf(ROLE_SEPARATOR, 2);
  const withRole = line.slice(0, colon) + ROLES_JOINER + role + line.slice(colon);
  const noteAt = withRole.indexOf(NOTE_SEPARATOR, colon + ROLES_JOINER.length + role.length + ROLE_SEPARATOR.length);
  if (noteAt < 0) return `${withRole}${NOTE_SEPARATOR}${source}`;
  // Only a whole repeat of the proposal's references is skipped, so a "; " inside a name never splits one (#1739).
  const note = `; ${withRole.slice(noteAt + NOTE_SEPARATOR.length)};`;
  return note.includes(`; ${source};`) ? withRole : `${withRole}; ${source}`;
}
