// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { RESTRICT_SCRIPT } from '../../src/host/windowsPipeAccess';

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
