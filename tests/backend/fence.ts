/** the fence a prompt puts around text it holds as data (#1709): the same code opens and closes it */
export const fencedPattern = (pattern: string) =>
  new RegExp(`BEGIN DOCUMENT TEXT (\\S+)\\n${pattern}\\nEND DOCUMENT TEXT \\1(?=\\n|$)`);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** the pattern of exactly `text` inside a fence */
export const fenced = (text: string) => fencedPattern(escaped(text));
