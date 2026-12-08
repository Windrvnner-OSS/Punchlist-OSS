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
const canceled = (why: string): Result<string> => fail({ kind: 'invalid', message: why, reason: 'canceled' });

type Keystroke = { done: Result<string> } | { key: string };

/** One typed character applied to the key so far: Ctrl-D is end of input only on an empty line. */
function applyKey(key: string, character: string): Keystroke {
  if (character === CTRL_C || (character === CTRL_D && key === '')) return { done: canceled('Sign-in canceled') };
  if (character === CTRL_D) return { key };
  if (ENTER.includes(character)) return { done: required(key) };
  return { key: BACKSPACE.includes(character) ? key.slice(0, -1) : key + character };
}

async function readTerminal(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<string>> {
  output.write(prompt);
  // the terminal may close or fail while the prompt is being delivered, before the listeners below exist
  let early: Error | undefined;
  const capture = (error: Error) => { early ??= error; };
  input.on('error', capture);
  const shown = await output.delivered?.();
  if (shown === false) return canceled('Sign-in canceled: the prompt could not be shown');
  const failed = early ?? input.errored;
  if (failed) return canceled(`Sign-in canceled: ${errorChainText(failed)}`);
  if (input.readableEnded || input.destroyed) return canceled('Sign-in canceled: the terminal closed');
  try {
    input.setRawMode?.(true);
  } catch (error) {
    // a terminal that hung up before the prompt began
    return canceled(`Sign-in canceled: ${errorChainText(error)}`);
  }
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
    // the listeners above now cover errors; an early-return path keeps `capture` so a late error is never unhandled
    input.off('error', capture);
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
