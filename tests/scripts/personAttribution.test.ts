// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { personAttributionIn } from '../../scripts/personAttribution.mjs';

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
