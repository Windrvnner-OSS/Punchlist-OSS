// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { personAttributionFindings, personAttributionIn } from '../../scripts/personAttribution.mjs';

const supportAddress = ['support', 'github.com'].join('@');
const signOff = `Signed-off-by: dependabot[bot] <${supportAddress}>`;

describe('Dependabot sign-off', () => {
  it('allows the sign-off trailer', () => {
    expect(personAttributionIn(signOff)).toEqual([]);
  });

  it('flags an exact sign-off line in a tracked file', () => {
    expect(personAttributionIn(signOff, 'README.md')).toEqual(['an email address']);
  });

  it('allows a multi-line Dependabot commit message', () => {
    const message = `Bump vitest from 5.0.0 to 5.1.0\n\nBumps vitest from 5.0.0 to 5.1.0.\n\n${signOff}`;
    expect(personAttributionIn(message)).toEqual([]);
  });

  it.each([
    supportAddress,
    `${supportAddress}_evil`,
    ` ${signOff}`,
    `${signOff} extra`,
    signOff.replace('>', '_evil>'),
    `${signOff}\nContact ${supportAddress}`,
  ])('flags the address outside an exact trailer line: %s', (text) => {
    expect(personAttributionIn(text)).toEqual(['an email address']);
  });

  it.each([
    ['x', 'github.com'],
    ['a', 'notgithub.com'],
    ['support', 'evil.com'],
    ['support', 'github.com.evil.com'],
    ['xsupport', 'github.com'],
    ['Support', 'github.com'],
  ])('flags %s at %s', (localPart, domain) => {
    expect(personAttributionIn(`${localPart}@${domain}`)).toEqual(['an email address']);
  });
});

describe('credits to a person', () => {
  it.each([
    ['project owner', 'decided'],
    ['owner', 'wants'],
    ['app owner', 'decided'],
    ['product owner', 'wants'],
    ['current maintainer', 'said'],
    ['user', 'asks'],
    ['user', 'wants'],
    ['user', 'decides'],
  ])('flags a decision credited to the %s with %s', (role, verb) => {
    expect(personAttributionIn(`The ${role} ${verb} the stripe should be red.`)).toEqual([
      'a decision credited to a person',
    ]);
  });

  it.each(['owner', 'maintainer', 'user'])('retains the prior credit verbs for the %s role', (role) => {
    const verbs = ['want', 'wants', 'wanted', 'ask', 'asks', 'asked', 'say', 'says', 'said',
      'decide', 'decides', 'decided', 'prefer', 'prefers', 'preferred', 'requested'];
    for (const verb of verbs) {
      const phrase = `The ${role} ${verb} the stripe should be red.`;
      expect(personAttributionIn(phrase), phrase).toEqual(['a decision credited to a person']);
    }
  });

  it.each([
    `The ${'user'} said to add this option.`,
    `The ${'user'} says the stripe must be red.`,
    `The ${'user'} said no.`,
    `When the ${'user'} said no to using glass, the draft changed.`,
    `When the ${'user'} said no: remove the clause.`,
    `When the ${'user'} said no; remove the clause.`,
  ])('flags direct speech credits: %s', (text) => {
    expect(personAttributionIn(text)).toEqual(['a decision credited to a person']);
  });

  it('starts a wrapped qualified phrase where it begins', () => {
    const text = `Summary\r\nThe project\r\n${'owner'} decided on the draft.\r\n`;
    expect(personAttributionFindings(text, 'README.md')).toEqual([
      { line: 2, kind: 'a decision credited to a person' },
    ]);
  });

  it.each([
    'Once the user confirmed the dialog, the app deletes it.',
    'If the user approved the merge, retry.',
    'when the user said no',
    'When the user said no, the app stopped.',
    'The user told the app to stop.',
    'The assigned user wants notifications.',
    'The record owner decides whether to share the file.',
    'The record owner field is required.',
    'The end user confirms the import before the app writes any records.',
    'The assigned user field says whether review is pending.',
    'The owner column tells which account owns the file.',
  ])('allows normal role prose: %s', (text) => {
    expect(personAttributionIn(text)).toEqual([]);
  });
});
