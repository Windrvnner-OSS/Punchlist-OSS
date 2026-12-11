import type { Readable } from 'node:stream';
import { noted } from '../src/ports/errorNotes';

export type OutputObserver = (stream: 'stdout' | 'stderr', text: string) => void;

function collect(name: string, stream: Readable | null, onText: (text: string) => void) {
  let output = '';
  function data(text: string) {
    output += text;
    onText(text);
  }
  const error = (cause: Error) => noted(cause, `reading ${name}`);
  stream?.setEncoding('utf8').on('data', data).on('error', error);
  return {
    text: () => output,
    detach: () => { stream?.off('data', data); },
  };
}

export function childOutput(
  stdout: Readable | null, stderr: Readable | null, observe: OutputObserver | undefined, onStdout: () => void,
) {
  const out = collect('child stdout', stdout, (text) => {
    onStdout();
    observe?.('stdout', text);
  });
  const err = collect('child stderr', stderr, (text) => observe?.('stderr', text));
  return {
    read: () => ({ stdout: out.text(), stderr: err.text() }),
    detach() {
      out.detach();
      err.detach();
    },
  };
}
