import { crc32 } from 'node:zlib';

/** a zip of the given parts, stored uncompressed: enough for `officeText`'s reader */
export function zipOf(parts: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt32LE(crc32(data), 16);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(nameBytes.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(head, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

export function wordWithComments(count: number): Uint8Array {
  const idAt = (index: number) => (index + 1).toString(16).padStart(8, '0').toUpperCase();
  const comments = Array.from({ length: count }, (_, index) =>
    `<w:comment w:id="${index}"><w:p w14:paraId="${idAt(index)}">` +
    `<w:t>Reviewmarker${index + 1}</w:t></w:p></w:comment>`);
  const threads = Array.from({ length: count }, (_, index) => {
    const parent = index % 2 ? ` w15:paraIdParent="${idAt(index - 1)}"` : '';
    return `<w15:commentEx w15:paraId="${idAt(index)}"${parent}/>`;
  });
  return zipOf({
    'word/document.xml': '<w:p><w:t>Agreement</w:t></w:p>',
    'word/comments.xml': `<w:comments>${comments.join('')}</w:comments>`,
    'word/commentsExtended.xml': `<w15:commentsEx>${threads.join('')}</w15:commentsEx>`,
  });
}

export function deckWithNotes(slides: number, noteEvery: number): Uint8Array {
  const parts: Record<string, string> = {};
  for (let slide = 1; slide <= slides; slide++) {
    parts[`ppt/slides/slide${slide}.xml`] = '<a:p><a:t>Presentation</a:t></a:p>';
    if (slide % noteEvery) continue;
    parts[`ppt/slides/_rels/slide${slide}.xml.rels`] =
      `<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide"
        Target="../notesSlides/notesSlide${slide}.xml"/>`;
    parts[`ppt/notesSlides/notesSlide${slide}.xml`] =
      `<p:sp><p:ph type="body"/><a:p><a:t>Speakermarker${slide}</a:t></a:p></p:sp>`;
  }
  return zipOf(parts);
}

export function deckWithComments(slides: number): Uint8Array {
  const parts: Record<string, string> = {
    'ppt/commentAuthors.xml': '<p:cmAuthorLst><p:cmAuthor id="0" name="Review &amp; Co"/></p:cmAuthorLst>',
  };
  for (let slide = 1; slide <= slides; slide++) {
    parts[`ppt/slides/slide${slide}.xml`] = '<a:p><a:t>Presentation</a:t></a:p>';
    parts[`ppt/slides/_rels/slide${slide}.xml.rels`] =
      `<Relationship Type="urn:office/comments" Target="../comments/comment${slide}.xml"/>`;
    parts[`ppt/comments/comment${slide}.xml`] =
      `<p:cmLst><p:cm authorId="0" dt="2026-01-01T12:00:00Z"><p:text>Deckmarker${slide}</p:text></p:cm></p:cmLst>`;
  }
  return zipOf(parts);
}
