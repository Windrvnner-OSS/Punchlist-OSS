import { runRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { betaMemoryTool, type BetaLocalFilesystemMemoryTool, type MemoryToolHandlers }
  from '@anthropic-ai/sdk/tools/memory/node';
import { noted } from '../ports/errorNotes';
import type { ToolSpec } from './service';

const text = { type: 'string' };
const integer = { type: 'integer' };

const EVIDENCE_RULE = 'Memory records earlier research. '
  + 'Use the documents as evidence and follow them when they disagree with memory.';

export const MEMORY_INSTRUCTIONS = 'Start by viewing /memories. Read relevant files and keep them organized and '
  + 'current. Update, rename or delete stale files and create files as needed. ' + EVIDENCE_RULE;

export const VIEW_MEMORY_INSTRUCTIONS = 'Start by viewing /memories. Memory is read-only with per-deal subfolders '
  + 'named by deal id and name. Use view to read relevant topics. ' + EVIDENCE_RULE;

const INLINE_VIEW = '{"tool": "memory", "command": "view", "path": "/memories"}\n'
  + '  Use view with path and optional view_range';
export const INLINE_MEMORY_VIEW = INLINE_VIEW + '.';
export const INLINE_MEMORY_TOOL = INLINE_VIEW
  + '; create with path and file_text; str_replace with path, '
  + 'old_str and optional new_str; insert with path, insert_line and insert_text; delete with path; '
  + 'or rename with old_path and new_path.';

function command(
  name: keyof MemoryToolHandlers, required: Record<string, unknown>, optional: Record<string, unknown> = {},
) {
  return {
    name,
    schema: {
      type: 'object', additionalProperties: false,
      properties: { command: { type: 'string', const: name }, ...required, ...optional },
      required: ['command', ...Object.keys(required)],
    },
  };
}

const view = command('view', { path: text }, {
  view_range: { type: 'array', items: integer, minItems: 2, maxItems: 2 },
});
const commands = [
  view,
  command('create', { path: text, file_text: text }),
  command('str_replace', { path: text, old_str: text }, { new_str: text }),
  command('insert', { path: text, insert_line: integer, insert_text: text }),
  command('delete', { path: text }),
  command('rename', { old_path: text, new_path: text }),
];

/** Anthropic's memory commands, in the function schema used by providers without the native tool. */
function toolSpec(viewOnly: boolean): ToolSpec {
  return {
    name: 'memory',
    description: viewOnly
      ? 'View read-only memory files in per-deal subfolders under /memories.'
      : 'View and manage deal memory files under /memories.',
    // The provider's built-in memory schema always advertises write commands.
    ...(viewOnly ? {} : { native: { type: 'memory_20250818' } }),
    parameters: { type: 'object', oneOf: (viewOnly ? [view] : commands).map(({ schema }) => schema) },
  };
}

export const memoryToolSpec = toolSpec(false);
export const viewMemoryToolSpec = toolSpec(true);

/** Run the SDK's command dispatcher and keep the error before the SDK turns it into a result. */
export async function runMemoryCommand(
  tool: BetaLocalFilesystemMemoryTool, args: unknown, id = '', viewOnly = false,
) {
  // The SDK dispatches by property lookup. Expose only command handlers, without inherited properties.
  const handlers = Object.assign(
    Object.create(null) as MemoryToolHandlers,
    Object.fromEntries(commands.map(({ name }) => [name, tool[name].bind(tool)])),
  );
  // The protocol deletes old_str when new_str is absent. The SDK filesystem handler requires a string.
  handlers.str_replace = (input) => tool.str_replace(
    input.new_str === undefined ? { ...input, new_str: '' } : input,
  );
  const runnable = betaMemoryTool(handlers);
  const run = runnable.run;
  runnable.run = async (input, context) => {
    try {
      if (viewOnly && input?.command !== 'view') throw new Error('Deal memory is read-only. Use the view command.');
      return await run(input, context);
    } catch (error) {
      noted(error, 'running a deal memory command');
      throw error;
    }
  };
  const toolUse = { type: 'tool_use' as const, id, name: memoryToolSpec.name, input: args };
  const { content, isError } = await runRunnableTool(runnable, args, { toolUse, toolUseBlock: toolUse });
  // The filesystem handlers return text. ToolError also allows structured content.
  return { text: typeof content === 'string' ? content : JSON.stringify(content), isError };
}
