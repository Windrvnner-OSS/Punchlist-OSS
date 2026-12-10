import { expect, test, vi } from 'vitest';
import { commentsFromParts } from '../../src/backend/deckComments';
import { MODERN_COMMENT, PRESENTATION } from '../../src/backend/ooxmlNames';

const { repeat } = vi.hoisted(() => ({ repeat: 1_100_000 }));
vi.mock('../../src/backend/xmlStream', async (original) => {
  const actual = await original<typeof import('../../src/backend/xmlStream')>();
  return {
    ...actual,
    readSmallXml(xml: string) {
      const root = actual.readSmallXml(xml);
      const [first, last] = root.children;
      root.children = Array<typeof first>(repeat).fill(first);
      root.children[repeat - 1] = last;
      return root;
    },
  };
});

test.each([
  {
    part: 'ppt/comments/modernComment1.xml', namespace: MODERN_COMMENT,
    date: 'created', type: 'modernComment',
  },
  {
    part: 'ppt/comments/comment1.xml', namespace: PRESENTATION.transitional,
    date: 'dt', type: 'comments',
  },
])('keeps 1.1 million $type in part order', ({ part, namespace, date, type }) => {
  const xml = `<cmLst xmlns="${namespace}"><cm ${date}="first"/><cm ${date}="last"/></cmLst>`;
  const comments = commentsFromParts(new Map([[part, Buffer.from(xml)]]), [{ type, target: part, slide: 1 }]);
  expect(comments).toHaveLength(repeat);
  expect(comments[0]).toMatchObject({ at: 'first', slide: 1 });
  expect(comments.at(-1)).toMatchObject({ at: 'last', slide: 1 });
}, 30_000);
