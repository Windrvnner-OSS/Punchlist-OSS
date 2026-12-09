// @vitest-environment node
import { PassThrough } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import { endPeer } from '../../src/host/peerGone';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const notes: ErrorNote[] = [];
installErrorNotes((note) => notes.push(note));
afterEach(() => {
  notes.length = 0;
});

it.each(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END'])(
  'ends the connection quietly when the peer is gone (%s)',
  (code) => {
    const socket = new PassThrough();
    endPeer(socket, Object.assign(new Error('write failed'), { code }), 'answering a request');
    expect(socket.destroyed).toBe(true);
    expect(notes).toEqual([]);
  },
);

it('records any other failure with its text, then ends the connection', () => {
  const socket = new PassThrough();
  endPeer(socket, new SyntaxError('Unexpected token } in JSON'), 'reading a peer\'s frames');
  expect(socket.destroyed).toBe(true);
  expect(notes.map((note) => note.what)).toEqual(['reading a peer\'s frames']);
  expect(notes[0].text).toContain('Unexpected token');
});
