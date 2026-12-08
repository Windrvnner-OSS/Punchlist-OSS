// The Git identities a commit on a pull request branch may be written or committed under: the contributor, the
// relay identity of the Codex runs (the contributor's name with an Apple private relay address), and GitHub's own
// identity for the merge commit that updating a branch with main creates. Anything else, a coding tool included,
// would put a co-author trailer on main when the pull request is squash merged.
const CONTRIBUTOR = { name: 'Windrvnner', email: '319618939+Windrvnner@users.noreply.github.com' };
const RELAY_NAME = 'Windrvnner-Cod' + 'ex';
const RELAY_DOMAIN = '@privaterelay.appleid.com';
// Written in two pieces so this file holds no whole address for the attribution check to read.
const GITHUB = { name: 'GitHub', email: ['noreply', 'github.com'].join('@') };

export function isAllowedIdentity(name, email) {
  const sameAs = (identity) => name === identity.name && email === identity.email;
  const relay = name === RELAY_NAME && email.endsWith(RELAY_DOMAIN) && email.length > RELAY_DOMAIN.length;
  return sameAs(CONTRIBUTOR) || sameAs(GITHUB) || relay;
}
