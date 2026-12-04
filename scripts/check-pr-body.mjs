import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AI_ATTRIBUTION_PATTERNS } from './aiAttribution.mjs';

const COMPILED = AI_ATTRIBUTION_PATTERNS.map(({ name, pattern }) => ({ name, regex: new RegExp(pattern, 'i') }));

/**
 * Every line of a text that carries AI or chat attribution, as a 1-based line number and the kind of attribution.
 * The text itself is never returned, so no log line repeats it. The check only reports: it never edits a description.
 */
export function attributionFindings(text) {
  const findings = [];
  (text ?? '').split(/\r?\n/).forEach((line, index) => {
    const kind = COMPILED.find(({ regex }) => regex.test(line))?.name;
    if (kind) findings.push({ line: index + 1, kind });
  });
  return findings;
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
  } catch {
    throw new Error('Could not read the pull request event.');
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
  } catch {
    throw new Error('GitHub API GET failed.');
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
