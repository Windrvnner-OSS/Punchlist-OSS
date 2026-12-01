/**
 * The tool calls of one agent run that the tool refused (unreadable arguments, a missing query, an unknown tool, a
 * repeat of a call already answered). A call refused a second time ends the run's tool use: the next turn is its last
 * (decisions: the tool loop stops after the same tool call fails twice).
 */

/** what the model is told when a call is refused for the second time, and what the last turn says */
export const FAILED_TWICE = 'The same call failed twice: no more tools will be used.';

/** the words the model wrote beside a call, and the call's own name: not part of what was asked */
const BESIDE_THE_CALL = new Set(['notes', 'text', 'tool']);

/** an argument as the tools read it: lists joined, case and spacing ignored, so that 2 and "2" are the same page */
const argument = (value: unknown) => (Array.isArray(value) ? value : [value]).map((x) => String(x).trim().toLowerCase());

export class ToolFailures {
  private readonly refusedCalls = new Set<string>();
  private second = false;

  /** whether a call was refused twice in this run: the loop answers now, with no more tools */
  get tripped(): boolean {
    return this.second;
  }

  /** records a refused call; true when this same call was refused before */
  refused(tool: string, reply: Record<string, unknown>): boolean {
    const asked = Object.keys(reply).filter((key) => !BESIDE_THE_CALL.has(key)).sort()
      .map((key) => [key, argument(reply[key])]);
    const call = JSON.stringify([tool.trim().toLowerCase(), asked]);
    const again = this.refusedCalls.has(call);
    this.refusedCalls.add(call);
    if (again) this.second = true;
    return again;
  }
}

/** what the model is told when the arguments of its call could not be read as one JSON object */
export const unreadableCall = (called: unknown) =>
  `The arguments of your call to "${String(called ?? '')}" could not be read as one JSON object: send the call again `
  + 'with valid arguments.';
