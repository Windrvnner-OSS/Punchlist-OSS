import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { aiAttributionIn } from './aiAttribution.mjs';
import { personAttributionFindings } from './personAttribution.mjs';

/** The first attribution kind per line, AI first. Never returns the offending text. */
export function attributionFindings(text) {
  const source = text ?? '';
  const findings = new Map();
  source.split(/\r?\n/).forEach((line, index) => {
    const kind = aiAttributionIn(line)[0];
    if (kind) findings.set(index + 1, kind);
  });
  for (const { line, kind } of personAttributionFindings(source, 'pull request')) {
    if (!findings.has(line)) findings.set(line, kind);
  }
  return [...findings].sort(([left], [right]) => left - right).map(([line, kind]) => ({ line, kind }));
}

function messagesFor({ title, body }) {
  const bodyMessages = attributionFindings(body).map(
    ({ line, kind }) => `Body line ${line} contains ${kind}. Delete that line.`,
  );
  const titleMessages = attributionFindings(title).map(
    ({ kind }) => `Title contains ${kind}. Delete it from the title.`,
  );
  return [...titleMessages, ...bodyMessages];
}

function readEventNumber(eventPath) {
  if (!eventPath) throw new Error('GITHUB_EVENT_PATH is missing.');
  let number;
  try {
    number = JSON.parse(readFileSync(eventPath, 'utf8'))?.pull_request?.number;
  } catch (error) {
    throw new Error('Could not read the pull request event.', { cause: error });
  }
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request event.');
  return number;
}

// Reads the pull request as it is now, not as the event saw it. Never writes: an edit could replace a person's text.
function readPullRequest(endpoint) {
  const directory = mkdtempSync(join(tmpdir(), 'pr-check-'));
  const path = join(directory, 'response');
  const output = openSync(path, 'w', 0o600);
  try {
    // API errors may quote the response, so the call's own output is never shown.
    execFileSync('gh', ['api', endpoint], { stdio: ['ignore', output, 'ignore'] });
    const pullRequest = JSON.parse(readFileSync(path, 'utf8'));
    return { title: pullRequest.title ?? '', body: pullRequest.body ?? '' };
  } catch (error) {
    // API errors may quote the response, so only the error's own text is kept, not the call's output.
    throw new Error('GitHub API GET failed.', { cause: error });
  } finally {
    closeSync(output);
    rmSync(directory, { recursive: true, force: true });
  }
}

function main() {
  const { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repository } = process.env;
  const number = readEventNumber(eventPath);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid GITHUB_REPOSITORY.');
  const messages = messagesFor(readPullRequest(`repos/${repository}/pulls/${number}`));
  if (messages.length) throw new Error(messages.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
