import { expect, it } from 'vitest';
import { MACRO } from '../../src/backend/officeMacro';

it('serializes literal quotes, comparisons and concatenation in the macro XML', () => {
  expect(MACRO).toContain('touched = (gType &lt;&gt; &quot;&quot;)');
  expect(MACRO).toContain('tin.setInputStream(sfa.openFileRead(userUrl &amp; &quot;/punchlist-job.txt&quot;))');
});
