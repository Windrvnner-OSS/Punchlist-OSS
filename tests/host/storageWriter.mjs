import { pathToFileURL } from 'node:url';

const { nodeFolder } = await import(pathToFileURL(process.argv[2]).href);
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

process.on('message', (letter) => process.send(writeSameFile(letter)));
process.send('ready');
