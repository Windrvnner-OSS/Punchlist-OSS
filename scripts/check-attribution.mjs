// Fails when a tracked file or a commit message of this branch holds AI-tool or person attribution.
// The match reports name the file or commit and the kind of attribution, not the matched text.
// Tracked blobs are read as committed in HEAD and decoded as UTF-8. The check does not unpack archives or inspect
// embedded Office metadata. It also reads the text branch commits add, even text a later commit removed.
// Without branch commits it reads the messages of the latest 200 commits. Without main it fails.
import { git, gitBytes } from './allowance.mjs';
import { isAllowedIdentity } from './allowed-identities.mjs';
import { aiAttributionIn } from './aiAttribution.mjs';
import { addedText, branchRange } from './branch-commits.mjs';
import { personAttributionIn } from './personAttribution.mjs';
import { withoutPushedCommits } from './pushed-commits.mjs';

const cwd = process.cwd();
const foundIn = (text, file) => [...aiAttributionIn(text), ...personAttributionIn(text, file)];

// The committed content of every blob in HEAD, read with one `git cat-file --batch`, not from the working tree.
// A batch answer is "<id> <type> <size>\n", the content, and a newline.
function committedFiles() {
  const entries = git(cwd, 'ls-tree', '-r', '-z', 'HEAD')
    .split('\0')
    .filter(Boolean)
    .map((row) => /^\d+ (\w+) ([0-9a-f]+)\t(.*)$/s.exec(row))
    .filter((entry) => entry[1] === 'blob');
  const input = entries.map((entry) => `${entry[2]}\n`).join('');
  const answer = gitBytes(cwd, 'cat-file', '--batch', { input });
  const files = [];
  let at = 0;
  for (const entry of entries) {
    const lineEnd = answer.indexOf('\n', at);
    const header = /^[0-9a-f]+ blob (\d+)$/.exec(answer.subarray(at, lineEnd).toString());
    // git answers "<id> missing" with a zero exit status when it cannot unpack an object.
    if (!header) throw new Error(`${entry[3]} could not be read to check`);
    const size = Number(header[1]);
    files.push({ file: entry[3], content: answer.subarray(lineEnd + 1, lineEnd + 1 + size) });
    at = lineEnd + size + 2;
  }
  return files;
}

function fileProblems() {
  const problems = [];
  for (const { file, content } of committedFiles()) {
    const found = foundIn(content.toString('utf8'), file);
    if (found.length) problems.push(`${file} holds ${found.join(', ')}`);
  }
  return problems;
}

// What the branch's commits add, even text a later commit removed. A wrapped phrase needs the whole added text.
function addedProblems(range) {
  return addedText(range).flatMap(({ sha, file, text }) => {
    const found = foundIn(text, file);
    return found.length ? [`${file} holds ${found.join(', ')}, added in ${sha.slice(0, 10)}`] : [];
  });
}

// Messages of commits this branch adds to main, or the latest 200 on main itself.
function commitProblems(range) {
  const log = git(cwd, 'log', range ?? '-200', '--format=%H%x00%B%x01');
  const records = log.split('\x01').map((record) => record.replace(/^\n/, '')).filter(Boolean).map((record) => {
    const [sha, message] = record.split('\0');
    return { sha, message };
  });
  return withoutPushedCommits(records).flatMap(({ sha, message }) => {
    const found = [...aiAttributionIn(message), ...personAttributionIn(message)];
    return found.length ? [`commit ${sha.slice(0, 10)} holds ${found.join(', ')}`] : [];
  });
}

// The author and the committer of every commit this branch adds must be an allowed identity. The report names the
// commit and the field, never the identity.
function identityProblems(range) {
  const log = git(cwd, 'log', range, '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x01');
  return log.split('\x01').map((record) => record.trim()).filter(Boolean).flatMap((record) => {
    const [sha, authorName, authorEmail, committerName, committerEmail] = record.split('\0');
    const fields = [];
    if (!isAllowedIdentity(authorName, authorEmail)) fields.push('author');
    if (!isAllowedIdentity(committerName, committerEmail)) fields.push('committer');
    return fields.map((field) => `commit ${sha.slice(0, 10)} has an identity that is not allowed as ${field}`);
  });
}

function allProblems() {
  const range = branchRange(cwd);
  return [
    ...fileProblems(),
    ...(range ? addedProblems(range) : []),
    ...(range ? identityProblems(range) : []),
    ...commitProblems(range),
  ];
}

let problems;
try {
  problems = allProblems();
} catch (error) {
  // A failed git command is reported as git's subcommand, exit status and error, never what git printed on stdout.
  problems = [error instanceof Error ? error.message : 'the files or history could not be read to check'];
}
if (problems.length) {
  const refused = 'Refused: no AI-tool trailers, headers, chat-session links, credit to a person, or email addresses.';
  console.error(`${refused}\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
