import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AI_ATTRIBUTION_PATTERNS, aiAttributionIn, HIDDEN_ATTRIBUTION_MARKER } from './aiAttribution.mjs';

function collapseAttributionComments(body) {
  return body.replace(/<!--[\s\S]*?-->/g, (comment, offset) => {
    if (!comment.toLowerCase().includes(HIDDEN_ATTRIBUTION_MARKER)) return comment;
    // Let the line pass handle the newline and the following blank for a standalone comment.
    const lineStart = offset === 0 ? 0 : body.lastIndexOf('\n', offset - 1) + 1;
    const startsLine = /^[ \t]*$/.test(body.slice(lineStart, offset));
    const endsLine = /^[ \t]*(?:\r?\n|$)/.test(body.slice(offset + comment.length));
    return startsLine && endsLine ? HIDDEN_ATTRIBUTION_MARKER : '';
  });
}

const LINK_NAMES = new Set(AI_ATTRIBUTION_PATTERNS.filter(({ isLink }) => isLink).map(({ name }) => name));

// The sites a chat link can point to, then the rest of the address up to a space, bracket or closing punctuation.
const CHAT_SITES = '(?:claude\\.ai|chatgpt\\.com|chat\\.openai\\.com|gemini\\.google\\.com)';
const ADDRESS_END = '(?=[.,;:!]*(?:[\\s)\\]>"\'<]|$))';
const LINK_SPAN = `(?:https?://)?(?:www\\.)?${CHAT_SITES}/[^\\s)\\]>"'<]*?${ADDRESS_END}`;
const MARKDOWN_LINK = /\[([^\]]*)\]\(\s*<?(?:https?:\/\/)?[^\s)>]*>?(?:\s[^)]*)?\)/g;

function isAttributionLink(address) {
  return aiAttributionIn(address).length > 0;
}

/**
 * A line that holds only chat links keeps its prose: a markdown link keeps its label and a bare link span goes, with
 * one space beside it. Returns null when the line holds any other attribution (header, trailer, comment) or nothing
 * but the link, so the caller drops it whole.
 */
function removeLinksFromLine(line) {
  if (!aiAttributionIn(line).every((name) => LINK_NAMES.has(name))) return null;
  const withLabels = line.replace(MARKDOWN_LINK, (link, label) => (isAttributionLink(link) ? label : link));
  const result = withLabels
    .replace(new RegExp(`( ?)(${LINK_SPAN})( ?)`, 'gi'), (span, before, link, after) => {
      if (!isAttributionLink(link)) return span;
      return before && after ? ' ' : '';
    })
    .trimEnd();
  return !result.trim() || aiAttributionIn(result).length ? null : result;
}

export function stripAttribution(body) {
  const parts = collapseAttributionComments(body).split(/(\r?\n)/);
  const kept = [];
  let afterRemoved = false;
  for (let index = 0; index < parts.length; index += 2) {
    const ending = parts[index + 1];
    const matched = aiAttributionIn(parts[index]).length > 0;
    const line = matched ? removeLinksFromLine(parts[index]) : parts[index];
    if (line === null) {
      if (ending === undefined) kept.pop();
      afterRemoved = true;
      continue;
    }
    if (!afterRemoved || line.trim()) kept.push(line, ending ?? '');
    afterRemoved = false;
  }
  return kept.join('');
}

const SAVE_ATTEMPTS = 3;

export async function cleanPullRequest({ body, patchBody, readBody, attempts = SAVE_ATTEMPTS }) {
  if (!body) return { changed: false, remaining: [] };
  const cleaned = stripAttribution(body);
  if (cleaned === body) return { changed: false, remaining: aiAttributionIn(body) };
  // Edits cannot be saved conditionally, so read once more right before the save and clean the newer text instead.
  const latest = readBody ? await readBody() : body;
  if (latest !== body) return cleanNewerBody({ latest, patchBody, readBody, attempts });
  await patchBody(cleaned);
  const saved = readBody ? await readBody() : cleaned;
  return { changed: true, remaining: aiAttributionIn(saved ?? '') };
}

function cleanNewerBody({ latest, patchBody, readBody, attempts }) {
  if (attempts <= 1) throw new Error('Pull request body kept changing; it was not overwritten.');
  return cleanPullRequest({ body: latest, patchBody, readBody, attempts: attempts - 1 });
}

function hasBody(record) {
  return record?.body === null || typeof record?.body === 'string';
}

function readEvent(eventPath) {
  if (!eventPath) throw new Error('GITHUB_EVENT_PATH is missing.');
  let pullRequest;
  try {
    pullRequest = JSON.parse(readFileSync(eventPath, 'utf8'))?.pull_request;
  } catch {
    throw new Error('Could not read the pull request event.');
  }
  if (!hasBody(pullRequest) || !Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) {
    throw new Error('Invalid pull request event.');
  }
  return pullRequest;
}

function callApi(method, args, stdout = 'ignore') {
  try {
    execFileSync('gh', ['api', ...args], { stdio: ['ignore', stdout, 'ignore'] });
  } catch {
    // API errors may quote the request or response body.
    throw new Error(`GitHub API ${method} failed.`);
  }
}

function getResponse(endpoint, directory) {
  const path = join(directory, 'response');
  const output = openSync(path, 'w', 0o600);
  try {
    callApi('GET', [endpoint], output);
  } finally {
    closeSync(output);
  }
  return readFileSync(path, 'utf8');
}

function readPullRequest(endpoint, directory) {
  const response = getResponse(endpoint, directory);
  let pullRequest;
  try {
    pullRequest = JSON.parse(response);
  } catch {
    throw new Error('Invalid GitHub API GET response.');
  }
  if (!hasBody(pullRequest)) throw new Error('GitHub API GET response has no valid body.');
  return pullRequest;
}

function readBody(endpoint, directory) {
  return readPullRequest(endpoint, directory).body;
}

function patchBody(endpoint, directory, body) {
  const file = join(directory, 'body');
  writeFileSync(file, body, { mode: 0o600 });
  callApi('PATCH', ['-X', 'PATCH', endpoint, '-F', `body=@${file}`]);
}

async function main() {
  const { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repository } = process.env;
  const { number } = readEvent(eventPath);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid GITHUB_REPOSITORY.');
  const endpoint = `repos/${repository}/pulls/${number}`;
  const directory = mkdtempSync(join(tmpdir(), 'pr-body-'));
  try {
    await cleanCurrentBody(endpoint, directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function cleanCurrentBody(endpoint, directory) {
  // A queued event may predate a newer edit. Clean the current body before writing it back.
  const { body, title } = readPullRequest(endpoint, directory);
  const { changed, remaining } = await cleanPullRequest({
    body,
    patchBody: (cleaned) => patchBody(endpoint, directory, cleaned),
    readBody: () => readBody(endpoint, directory),
  });
  if (changed) {
    const removed = aiAttributionIn(body ?? '').filter((kind) => !remaining.includes(kind));
    if (removed.length) console.log(`Removed: ${removed.join(', ')}.`);
  }
  if (remaining.length) throw new Error(`Pull request body still contains ${remaining.join(', ')}.`);
  failOnTitleAttribution(title);
}

// A title is one line the author chose, so it is reported and fails the check, never rewritten.
function failOnTitleAttribution(title) {
  if (typeof title !== 'string' || !aiAttributionIn(title).length) return;
  throw new Error('Pull request title contains attribution.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
