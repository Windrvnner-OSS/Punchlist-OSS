import { pathToFileURL } from 'node:url';

const { nodeFolder, windowStorage } = await import(pathToFileURL(process.argv[2]).href);
const folder = nodeFolder(process.argv[3], []);

function writeSameFile(letter) {
  const value = letter.repeat(2 * 1024 * 1024);
  const outcomes = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      folder.write('shared.data', value);
      outcomes.push('ok');
    } catch (error) {
      outcomes.push(error.code ?? error.message);
    }
  }
  return outcomes;
}

const { keptImports } = windowStorage(folder);
process.on('message', ({ mode, key }) => {
  const result = mode === 'file'
    ? writeSameFile(key)
    : keptImports.write([{ key, part: 'choices', value: key }]);
  process.send(result);
});
process.send('ready');
