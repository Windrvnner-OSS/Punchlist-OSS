// The host tests that must pass in one report (scripts/check-host-confirmation-tests.mjs), and the files holding them.
const host = 'tests/host/hostConfirmation.test.ts';
const lifecycle = 'tests/host/hostLifecycle.test.ts';
const files = 'tests/host/hostFiles.test.ts';

export const required = [
  [host, 'public confirmation commits and refuses a receipt from another install'],
  [host, 'one outside Undo reverses one portfolio import'],
  [host, 'outside detach before accept writes nothing'],
  [host, 'outside detach after accept commits once'],
  [lifecycle, 'host close drains an admitted edit that has not reached the Store (#1739)'],
  [files, 'outside file reads require a scoped one-use selection'],
  [files, 'one approved attachment carries exact bytes'],
  [files, 'a typed path stages caller bytes and reports filesystem errors'],
];

export const guardFiles = [...new Set(required.map(([file]) => file))];

const socket = 'tests/host/localSocket.test.ts';
export const windowsAcl = [
  [socket, 'live Windows pipe has a protected DACL that denies network logons and allows only the current user'],
  [socket, 'live Windows pipe denies a different local user'],
];

/** Only an actual passing assertion in the selected platform's report satisfies a requirement. */
export function missingPassingTests(requiredTests, results) {
  return requiredTests.filter(([file, name]) =>
    !results.some(({ file: path, fullName, status }) => path === file && fullName === name && status === 'passed'));
}
