import type { Readable } from 'node:stream';
import { errorChainText, fail, invalid, ok, type Result } from '../domain/result';
import type { TextSink } from './terminal';

/** Where the prompt goes; a sink that reports delivery lets a prompt nobody saw be canceled. */
type PromptSink = TextSink & { delivered?: () => Promise<boolean> };

type SecretInput = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

const ENTER = ['\r', '\n'];
const BACKSPACE = ['\u007f', '\b'];
const CTRL_C = '\u0003';
const CTRL_D = '\u0004';

const required = (key: string): Result<string> =>
  key === '' ? fail(invalid('No key was given. Pipe the key in or type it at the prompt.')) : ok(key);

/** A prompt the person left (Ctrl-C, Ctrl-D, a closed terminal): typed, so it gets its own fix line. */
const canceled = <T = string>(why: string): Result<T> => fail({ kind: 'invalid', message: why, reason: 'canceled' });

type Keystroke = { done: Result<string> } | { key: string };

/** One typed character applied to the key so far: Ctrl-D is end of input only on an empty line. */
function applyKey(key: string, character: string): Keystroke {
  if (character === CTRL_C || (character === CTRL_D && key === '')) return { done: canceled('Sign-in canceled') };
  if (character === CTRL_D) return { key };
  if (ENTER.includes(character)) return { done: required(key) };
  return { key: BACKSPACE.includes(character) ? key.slice(0, -1) : key + character };
}

/**
 * Turn echo off first, then show the prompt, so nothing typed or pasted while it is delivered is ever displayed. A
 * terminal that fails or closes meanwhile, or a prompt that was not delivered, ends the prompt as a cancel and puts
 * the terminal back. The error listener stays: a later error from the same terminal is never unhandled.
 */
async function showPrompt(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<void>> {
  try {
    input.setRawMode?.(true);
  } catch (error) {
    // a terminal that hung up before the prompt began
    return canceled(`Sign-in canceled: ${errorChainText(error)}`);
  }
  let early: Error | undefined;
  let canceledPrompt = false;
  input.on('error', (error: Error) => {
    // after a cancel the answer is already given, so a terminal error from restoring it is said, not dropped
    if (canceledPrompt) output.write(`Terminal error: ${errorChainText(error)}\n`);
    else early ??= error;
  });
  output.write(prompt);
  const shown = await output.delivered?.();
  const failed = early ?? input.errored;
  const closed = input.readableEnded || input.destroyed;
  if (!failed && shown !== false && !closed) return ok(undefined);
  const unshown = shown === false ? 'the prompt could not be shown' : 'the terminal closed';
  const why = failed ? errorChainText(failed) : unshown;
  canceledPrompt = true;
  input.setRawMode?.(false);
  return canceled(`Sign-in canceled: ${why}`);
}

async function readTerminal(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<string>> {
  const shown = await showPrompt(input, output, prompt);
  if (!shown.ok) return fail(shown.error);
  input.resume();
  return new Promise((resolve) => {
    let key = '';
    let finished = false;
    const finish = (result: Result<string>) => {
      if (finished) return;
      finished = true;
      input.off('data', receive);
      input.off('end', ended);
      input.off('close', ended);
      // restoring a terminal that hung up can fail with an error event; the prompt already has its answer, so the
      // listener stays and a later error from the same terminal is not raised again
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      resolve(result);
    };
    const receive = (chunk: Buffer | string) => {
      for (const character of String(chunk)) {
        const next = applyKey(key, character);
        if ('done' in next) return finish(next.done);
        key = next.key;
      }
    };
    const ended = () => finish(canceled('Sign-in canceled: the terminal closed'));
    const broke = (error: Error) => {
      // after the prompt ended (restoring a hung-up terminal) the error is still said, not dropped
      if (finished) output.write(`Terminal error: ${errorChainText(error)}\n`);
      else finish(canceled(`Sign-in canceled: ${errorChainText(error)}`));
    };
    input.on('data', receive);
    input.on('end', ended);
    input.on('close', ended);
    input.on('error', broke);
  });
}

async function readPiped(input: Readable): Promise<Result<string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return required(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''));
}

/** Read a secret without echoing it: typed at a terminal prompt, or piped in when there is no terminal (#1739). */
export function readSecret(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<string>> {
  return input.isTTY ? readTerminal(input, output, prompt) : readPiped(input);
}
