// Finds decisions credited to a person and email addresses in files, commits, and pull requests.
// Example and GitHub no-reply addresses are allowed. Only commit messages allow the exact Dependabot sign-off.
// The phrase is allowed right after a double quote, so the rule can quote it.

const CREDIT_VERBS = 'wants?|wanted|asks?|asked|says?|said|decides?|decided|prefers?|preferred|requested';
const OWNER_ROLE = '(?:(?:app|project|current|product)\\s+)?(?:owner|maintainer)';
// The bare refusal in the workflow fixtures describes an app event, not a decision credit (#1890).
// Keep only that clause, not direct speech or a refusal of a particular proposal.
const BARE_REFUSAL = '(?<=\\bwhen\\s+)the\\s+user\\s+said\\s+no(?=[.!?,:;\'")]|[ \\t]*$)';
const ROLE_VERB = new RegExp(
  `(?<!")\\b(?!${BARE_REFUSAL})the\\s+(?:${OWNER_ROLE}|user)(?:'s)?\\s+(?:${CREDIT_VERBS})\\b`,
  'gi',
);
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
// Match the entire Dependabot trailer line (#1710).
const DEPENDABOT_SIGN_OFF = /^Signed-off-by: dependabot\[bot\] <support\x40github\.com>\r?$/gm;
// example.com, .org, .net and their subdomains, and GitHub's no-reply addresses.
const ALLOWED_DOMAIN = /(^|\.)(example\.(com|org|net)|users\.noreply\.github\.com)$/i;
// The top-level names reserved for tests and examples (RFC 2606).
const RESERVED_TOP_LEVEL = /\.(test|example|invalid|localhost)$/i;
// Files written by a tool, not a person: the lockfile repeats third-party package notices.
const GENERATED_FILES = new Set(['package-lock.json']);

function findingsFor(text, matches, kind) {
  const found = [];
  let line = 1;
  let nextBreak;
  for (const { index } of matches) {
    nextBreak ??= text.indexOf('\n');
    while (nextBreak !== -1 && nextBreak < index) {
      line += 1;
      nextBreak = text.indexOf('\n', nextBreak + 1);
    }
    found.push({ line, kind });
  }
  return found;
}

/** The category and starting line of each match. An empty source name identifies commit messages. */
export function personAttributionFindings(text, file = '') {
  const decisions = findingsFor(text, text.matchAll(ROLE_VERB), 'a decision credited to a person');
  if (GENERATED_FILES.has(file)) return decisions;
  const emailText = file ? text : text.replace(DEPENDABOT_SIGN_OFF, '');
  const emails = [...emailText.matchAll(EMAIL)].filter(([, domain]) =>
    !ALLOWED_DOMAIN.test(domain) && !RESERVED_TOP_LEVEL.test(domain),
  );
  return decisions.concat(findingsFor(emailText, emails, 'an email address'));
}

/** The distinct kinds in rule order, for repository diagnostics that name no lines. */
export function personAttributionIn(text, file = '') {
  return [...new Set(personAttributionFindings(text, file).map(({ kind }) => kind))];
}
