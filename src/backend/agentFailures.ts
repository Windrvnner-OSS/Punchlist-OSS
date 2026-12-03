/**
 * The tool calls of one agent run that a tool declined (arguments that could not be read, a missing query, an unknown
 * tool, a folder or page that is not there). A call declined a second time ends the run's tool use: the next turn is
 * its last.
 */

import { asData } from './documentData';

/** what the model is told when a call is refused for the second time, and what the last turn says */
export const FAILED_TWICE = 'The same call failed twice: no more tools will be used.';

/** the words the model wrote beside a call, and the call's own name: not part of what was asked */
const BESIDE_THE_CALL = new Set(['notes', 'text', 'tool']);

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
      .map((key) => [key, reply[key]]);
    const call = JSON.stringify([tool, asked]);
    const again = this.refusedCalls.has(call);
    this.refusedCalls.add(call);
    if (again) this.second = true;
    return again;
  }
}

/** what the model is told when the arguments of its call could not be read as one JSON object */
export const unreadableCall = (called: unknown) =>
  `The arguments of your call could not be read as one JSON object. Tool name:\n${asData(String(called ?? ''))}\n`
  + 'Send the call again with valid arguments.';
