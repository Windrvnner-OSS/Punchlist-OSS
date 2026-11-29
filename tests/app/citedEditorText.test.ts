// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { clipboardBodyText, editorText } from '../../src/app/citedEditorText';

it('stores the words, citation markers and browser-made lines of a selected passage in order', () => {
  const box = document.createElement('div');
  box.innerHTML = '  First<span data-marker="[2]">Report</span><!--hidden--><div><i>Second</i><br></div><p>Third  </p>';
  const range = document.createRange();
  range.selectNodeContents(box);
  expect(editorText(range.cloneContents())).toBe('  First[2]\nSecond\n\nThird  ');
});

it('pastes HTML body text with its spaces and omits script and style contents', () => {
  const html = '<title>Title</title><body>  A<script>ignore</script><b> B</b><style>ignore</style> C  </body>';
  const page = new DOMParser().parseFromString(html, 'text/html');
  expect(clipboardBodyText(page)).toBe('  A B C  ');
});
