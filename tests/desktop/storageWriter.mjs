import fs from 'node:fs';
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

const lockWaits = [1, 2];
const { keptImports } = windowStorage(folder, lockWaits);

// The write is synchronous, so the parent releases it through the child's stdin pipe.
function waitForRelease() {
  const byte = Buffer.alloc(1);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if (fs.readSync(0, byte, 0, 1) === 1) return;
      break;
    } catch (error) {
      if (error.code !== 'EAGAIN' && error.code !== 'EOF') throw error;
    }
  }
  throw new Error('The write gate closed without a release');
}

function gatedImports(mode) {
  if (mode !== 'overlap' && mode !== 'stage') return keptImports;
  let released = false;
  return windowStorage({
    ...folder,
    write(name, text) {
      const atGate = mode === 'overlap' ? name === 'window-imports.data' : name.startsWith('window-import-');
      if (atGate && !released) {
        process.send('paused');
        waitForRelease();
        released = true;
      }
      folder.write(name, text);
    },
  }, lockWaits).keptImports;
}

process.on('message', ({ mode, key }) => {
  const result = mode === 'file'
    ? writeSameFile(key)
    : gatedImports(mode).write([{ key, part: 'choices', value: key }]);
  process.send(result);
});
process.send('ready');
