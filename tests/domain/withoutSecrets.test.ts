import { describe, expect, it } from 'vitest';
import { withoutSecrets } from '../../src/domain/errors';
import { scaleQuestionText } from '../fixtures/qaScale';

const secret = `tést<&>"'!`;

const alignedEchoes = [
  ['', '***FzdWZmaXg='],
  ['x', 'eH***c3VmZml4'],
  ['xy', 'eHl***XN1ZmZpeA=='],
];
const base64Echo = (prefix: string) => Buffer.from(prefix + secret + 'suffix').toString('base64');

describe('withoutSecrets encoded forms', () => {
  it.each(alignedEchoes)('masks a secret embedded in Base64 after the prefix %j', (prefix, masked) => {
    expect(withoutSecrets(base64Echo(prefix), [secret])).toBe(masked);
  });

  it('masks standalone padded Base64', () => {
    expect(withoutSecrets('value=dMOpc3Q8Jj4iJyE=', [secret])).toBe('value=***');
  });

  it('masks all five XML entities in a secret', () => {
    expect(withoutSecrets('<key>tést&lt;&amp;&gt;&quot;&apos;!</key>', [secret])).toBe('<key>***</key>');
  });

  it('leaves short Base64 fragments and incomplete secret prefixes unchanged', () => {
    const text = 'Fi hY tést&lt;&amp; dMOpc3Q8Jj4';
    expect(withoutSecrets(text, ['ab', secret, ''])).toBe(text);
  });

  it('joins adjacent matches across encoded forms', () => {
    expect(withoutSecrets('tést&lt;&amp;&gt;&quot;&apos;!dMOpc3Q8Jj4iJyE=', [secret])).toBe('***');
  });

  it('masks encoded echoes without changing unrelated text across 2,400 audit messages', () => {
    const echoes = [
      ...alignedEchoes.map(([prefix, masked]) => [base64Echo(prefix), masked]),
      ['<key>tést&lt;&amp;&gt;&quot;&apos;!</key>', '<key>***</key>'],
      [JSON.stringify({ key: secret }), '{"key":"***"}'],
      ['No credential was echoed.', 'No credential was echoed.'],
    ];
    for (let index = 0; index < 2_400; index++) {
      const question = scaleQuestionText(index);
      const [echo, masked] = echoes[index % echoes.length];
      expect(withoutSecrets(`${question}\n${echo}`, [secret])).toBe(`${question}\n${masked}`);
    }
  });
});
