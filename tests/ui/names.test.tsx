// The names on screen and in exports come from the control file (names.service, names.aiContent), never written in.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/control', async (real) => ({ ...(await real<typeof import('../../src/control')>()), SERVICE: 'Lamna Brain', AI_LABEL: 'Model' }));
const { findingsSheet } = await import('../../src/domain/importExport');
const { signedOut } = await import('../../src/backend/signInToken');
const { connection } = await import('../../src/app/connection');

describe('names from the control file', () => {
  it('the connection card, a sign-in wait and an export use them', () => {
    expect(signedOut().message).toBe('Waiting for someone to sign in to Lamna Brain.');
    const sheet = findingsSheet([{ title: 't', body: ['b'], workstream: '', status: 'open', raisedAt: '', origin: 'ai', sources: [] } as never]);
    expect(sheet[1][5]).toBe('Model');
    expect(connection({ sync: null, net: { model: true } } as never, true, 0).rows.map((r) => r.name)).toEqual(['Network', 'OneDrive', 'Lamna Brain', 'Sync']);
  });
});
