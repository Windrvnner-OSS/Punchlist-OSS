// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { pipeRestrictionFailure, RESTRICT_SCRIPT } from '../../src/host/windowsPipeAccess';

describe('Windows pipe restriction script', () => {
  it('denies full access to network logons', () => {
    expect(RESTRICT_SCRIPT).toMatch(
      /^\s*\$network = \[System\.Security\.Principal\.SecurityIdentifier\]::new\('S-1-5-2'\)$/m,
    );
    expect(RESTRICT_SCRIPT).toMatch(
      new RegExp(
        String.raw`^\s*\$security\.AddAccessRule\(\[System\.IO\.Pipes\.PipeAccessRule\]::new` +
        String.raw`\(\$network, 'FullControl', 'Deny'\)\)$`,
        'm',
      ),
    );
  });

  it('protects the DACL from inheritance', () => {
    expect(RESTRICT_SCRIPT).toMatch(/^\s*\$security\.SetAccessRuleProtection\(\$true, \$false\)$/m);
  });

  it('applies the security descriptor to the pipe', () => {
    expect(RESTRICT_SCRIPT).toMatch(/^\s*\$pipe\.SetAccessControl\(\$security\)$/m);
  });
});

describe('Windows pipe restriction failure', () => {
  it('says the restriction timed out when PowerShell was killed at its deadline', () => {
    const error = Object.assign(new Error('Command failed: powershell.exe ...'), { killed: true, signal: 'SIGTERM' });
    expect(pipeRestrictionFailure(error, 15_000).message).toBe(
      'Restricting the local pipe to the current user timed out after 15 s',
    );
  });

  it('keeps the exit code and what PowerShell printed', () => {
    const error = Object.assign(new Error('Command failed'), { code: 1, stderr: 'Connect: timed out\r\n' });
    expect(pipeRestrictionFailure(error, 15_000).message).toBe(
      'Restricting the local pipe to the current user failed (exit code 1): Connect: timed out',
    );
  });

  it('reports a bare exit code when PowerShell printed nothing', () => {
    const error = Object.assign(new Error('Command failed'), { code: 1, stderr: '' });
    expect(pipeRestrictionFailure(error, 15_000).message).toBe(
      'Restricting the local pipe to the current user failed (exit code 1)',
    );
  });

  it('names a signal that was not the deadline', () => {
    const error = Object.assign(new Error('Command failed'), { killed: false, code: null, signal: 'SIGKILL' });
    expect(pipeRestrictionFailure(error, 15_000).message).toBe(
      'Restricting the local pipe to the current user failed: stopped by SIGKILL',
    );
  });

  it('keeps the start-up error text when PowerShell never started', () => {
    const error = Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' });
    expect(pipeRestrictionFailure(error, 15_000).message).toBe(
      'Restricting the local pipe to the current user failed: spawn powershell.exe ENOENT',
    );
  });

  it('keeps the original error as the cause', () => {
    const error = new Error('spawn powershell.exe ENOENT');
    expect(pipeRestrictionFailure(error, 15_000).cause).toBe(error);
  });
});
