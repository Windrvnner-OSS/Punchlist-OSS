import { flagWord } from './argv';
import {
  allowedFlagNames, DEAL_SLOTS, duplicatePositionalFlag, fileConflict, propertiesOf,
} from './input';
import type { Command } from './main';

/** #2308: Deal scope and question IDs can also be inputs to the selected mode. */
function competingPicks(command: Command, ids: string[], has: (name: string) => boolean): string[] {
  const { row } = command;
  const picks = row.by ?? [];
  const flags = selectionFlags(command, has);
  const choices = flags.filter((name) => !(row.name === 'status' && name === 'deal' && has('indexing')));
  const idsPick = picks.some(({ when }) => when?.ids);
  // Mark seen takes the IDs as input. Undo checklist import takes its handle with or without --checklist.
  const acceptsIds = has('seen') || (choices.length === 1 && choices[0] === 'checklist');
  const labels = choices.map((name) => flagWord(command, name));
  if (idsPick && ids.length && choices.length && !acceptsIds) return [...labels, ...ids];
  return labels;
}

/** Additional CLI modes that share one catalog schema. */
function groupsOf(name: string): readonly (readonly string[])[] {
  switch (name) {
    case 'login': return [['sso', 'callback', 'status', 'logout']];
    case 'ask': return [
      ['deal', 'all-deals'], ['all-deals', 'question', 'finding'], ['chat', 'continue'], ['stop', 'retry'],
    ];
    case 'chats': return [['deal', 'all-deals'], ['chat', 'all-deals'], ['chat', 'text'], ['chat', 'page']];
    case 'search': return [['all', 'deal']];
    case 'mark questions': return [['seen', 'status']];
    case 'import questions': return [['rows', 'file']];
    case 'import issues': return [['text', 'file'], ['text', 'path']];
    case 'import items': return [
      ['text', 'file'], ['text', 'path'], ['preview-handle', 'text'],
      ['preview-handle', 'file'], ['preview-handle', 'path'],
    ];
    default: return [];
  }
}

function askChoices(has: (name: string) => boolean): string[] {
  const mode = ['stop', 'retry'].find(has);
  const excluded = ['message', 'model', 'file', 'attachments'].filter(has);
  if (mode && excluded.length) return [mode, ...excluded];
  if (has('question') || has('finding')) return ['question', 'finding', 'chat', 'continue'].filter(has);
  return [];
}

function presetConflict(command: Command, has: (name: string) => boolean): string | undefined {
  const { row, args, preset } = command;
  for (const [name, value] of Object.entries(preset)) {
    const typed = args.booleans.has(name) ? 'true' : args.flags.get(name)?.at(-1);
    // Item aliases preset an array receiving IDs. Membership aliases preset a Boolean.
    const scalar = name === 'status' || row.name === 'join deals';
    const alternative = name === 'status' ? ['seen', 'set'].find(has) : undefined;
    if (alternative || (scalar && typed !== undefined && typed !== value)) {
      const flag = flagWord(command, alternative ?? name);
      return `${command.spelling} conflicts with ${flag}.`;
    }
  }
  return undefined;
}

function selectionFlags(command: Command, active: (name: string) => boolean): string[] {
  const { row } = command;
  return (row.by ?? []).flatMap(({ when }) => when?.flag && active(when.flag) ? [when.flag] : []);
}

function conflictingChoices(
  command: Command, ids: string[], booleanFlags: ReadonlySet<string>,
): string | undefined {
  const { row, args, deal, file } = command;
  const has = (name: string) => {
    if (name === 'deal') return deal !== undefined;
    if (name === 'file') return file !== undefined;
    if (row.name === 'chats' && name === 'chat' && args.words.length) return true;
    return args.booleans.has(name) || (!booleanFlags.has(name) && args.flags.has(name));
  };
  const conflict = (labels: string[]) => `Conflicting choices: ${labels.join(', ')}. Use one.`;
  const picks = competingPicks(command, ids, has);
  if (picks.length > 1) return conflict(picks);
  const groups = groupsOf(row.name).map((group) => group.filter(has));
  if (row.name === 'ask') groups.push(askChoices(has));
  const group = groups.find((choices) => choices.length > 1);
  if (group) return conflict(group.map((name) =>
    row.name === 'chats' && name === 'chat' && args.words.length ? args.words[0] : flagWord(command, name)));
  if (row.name === 'open' && deal !== undefined && args.words.length) {
    return conflict([args.words[0], flagWord(command, 'deal')]);
  }
  if (!row.entries.includes('Chat') && command.files.length > 1) {
    return `${row.name} reads one file: give one ${flagWord(command, 'file')}.`;
  }
  return presetConflict(command, has) ?? fileConflict(file, args.flags.get('path')?.at(-1));
}

/** #2308: Refuse conflicting selections before connecting, including before any deal lookup. */
export function choiceRefusal(
  command: Command, ids: string[], booleans: ReadonlySet<string>,
  entry: string, schema: object, positionals: readonly string[],
): string | undefined {
  const { row, args, deal } = command;
  const conflict = conflictingChoices(command, ids, booleans);
  if (conflict || !entry) return conflict;
  const choosesDeal = DEAL_SLOTS.includes(positionals[0]);
  if (deal !== undefined && args.words.length && choosesDeal) {
    return `${flagWord(command, 'deal')} conflicts with the typed deal "${args.words[0]}".`;
  }
  const duplicate = duplicatePositionalFlag(schema, args, positionals);
  if (duplicate) return `${flagWord(command, duplicate)} is already given by the typed words ${args.words.join(', ')}.`;
  const flags = selectionFlags(command, (name) => args.booleans.has(name)
    || (!booleans.has(name) && args.flags.has(name)));
  const idChoice = row.by?.some(({ entry: name, when }) => name === entry && when?.ids);
  const selectors = [...flags.map((name) => flagWord(command, name)), ...(idChoice ? ids : [])];
  if (!selectors.length) return undefined;
  const allowed = allowedFlagNames([schema]);
  const unrelated = [...args.flags.keys(), ...args.booleans].find((name) =>
    !allowed.has(name) && !flags.includes(name)
    && !(entry === 'SetQuestionsStatus' && args.words.length && name === 'status'));
  const scoped = DEAL_SLOTS.some((name) => name in propertiesOf(schema));
  const rejected = unrelated ?? (deal !== undefined && !scoped && !choosesDeal ? 'deal' : undefined);
  if (rejected) return `${flagWord(command, rejected)} conflicts with ${selectors.join(', ')}.`;
}
