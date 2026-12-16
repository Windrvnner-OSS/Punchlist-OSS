import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryCommand } from '../../src/backend/memoryTool';

vi.mock(import('node:os'), async (importOriginal) => {
  const os = await importOriginal();
  return { ...os, platform: vi.fn(os.platform) };
});

const topics = [
  { topic: 'details', text: '# Details\r\nline one\r\nline two\n' },
  { topic: 'timeline', text: 'no trailing newline' },
];

describe('withMemoryDirectory', () => {
  it('leaves every topic unchanged when the run changes nothing, byte for byte', async () => {
    const seen: string[] = [];
    const { changes } = await withMemoryDirectory(topics, async (tool) => {
      seen.push(await tool.view({ command: 'view', path: '/memories/details' }));
    });
    expect(changes).toEqual([]);
    expect(seen[0]).toContain('line one');
  });

  it('reports a created topic, an edited topic and a deleted topic, and no other', async () => {
    const { changes } = await withMemoryDirectory(topics, async (tool) => {
      await tool.create({ command: 'create', path: '/memories/risks', file_text: 'risk text' });
      await tool.str_replace({ command: 'str_replace', path: '/memories/timeline', old_str: 'no', new_str: 'a' });
      await tool.delete({ command: 'delete', path: '/memories/details' });
    });
    expect(changes).toEqual(expect.arrayContaining([
      { topic: 'risks', text: 'risk text' },
      { topic: 'timeline', text: 'a trailing newline' },
      { topic: 'details', text: null },
    ]));
    expect(changes).toHaveLength(3);
  });

  it('keeps acknowledged changes and the original error chain when the callback throws', async () => {
    const cause = new Error('Connection closed');
    const failure = new Error('Provider unavailable', { cause });
    let directory = '';
    const run = withMemoryDirectory(topics, async (tool, staged) => {
      directory = staged;
      await tool.create({ command: 'create', path: '/memories/risks', file_text: 'risk text' });
      throw failure;
    });

    const thrown = await run.catch((error: unknown) => error);
    expect((thrown as Error).cause).toBe(failure);
    expect(thrown).toMatchObject({
      agentMemory: { memory: [{ topic: 'risks', text: 'risk text' }] },
    });
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('reports a renamed topic as a new topic and a deleted one', async () => {
    const { changes } = await withMemoryDirectory(topics, async (tool) => {
      await tool.rename({ command: 'rename', old_path: '/memories/timeline', new_path: '/memories/dates' });
    });
    expect(changes).toEqual(expect.arrayContaining([
      { topic: 'dates', text: 'no trailing newline' },
      { topic: 'timeline', text: null },
    ]));
    expect(changes).toHaveLength(2);
  });

  it('never shows the parties topic and never reports it', async () => {
    const withParties = [...topics, { topic: 'parties', text: '- Buyer: A' }];
    let listing = '';
    const { changes } = await withMemoryDirectory(withParties, async (tool) => {
      listing = await tool.view({ command: 'view', path: '/memories' });
    });
    expect(listing).not.toContain('parties');
    expect(changes).toEqual([]);
  });

  it('keeps a topic whose name cannot be a file untouched and names it in the notes', async () => {
    const odd = [...topics, { topic: 'a/b', text: 'nested' }, { topic: 'Details', text: 'case twin' }];
    const { changes, notes } = await withMemoryDirectory(odd, async () => undefined);
    expect(changes).toEqual([]);
    expect(notes.join('\n')).toContain('a/b');
    expect(notes.join('\n')).toContain('Details');
  });

  it('keeps a hidden case twin when the run creates a file under its exact name', async () => {
    const twins = [{ topic: 'Facility', text: 'shown' }, { topic: 'facility', text: 'original hidden text' }];
    const { changes, notes } = await withMemoryDirectory(twins, async (tool) => {
      await tool.delete({ command: 'delete', path: '/memories/Facility' });
      const created = await runMemoryCommand(tool, {
        command: 'create', path: '/memories/facility', file_text: 'replacement',
      });
      expect(created.isError).toBe(true);
    });
    expect(changes).toEqual([{ topic: 'Facility', text: null }]);
    expect(notes.join('\n')).toContain('replacement');
  });

  it.each(['nested/finance', '.finance', 'parties', 'DETAILS', 'broken\ud800'])(
    'keeps the source when a rename destination %s cannot be staged',
    async (destination) => {
      const { result, changes, notes } = await withMemoryDirectory(topics, (tool) => runMemoryCommand(tool, {
        command: 'rename', old_path: '/memories/timeline', new_path: `/memories/${destination}`,
      }));
      expect(changes).toEqual([]);
      expect(result.isError).toBe(true);
      expect(notes.join('\n')).toContain(destination);
    },
  );

  it.each(['nested/finance', '.finance', 'parties', 'DETAILS', 'broken\ud800'])(
    'reports the proposed text when a create destination %s cannot be staged',
    async (destination) => {
      const { result, changes, notes } = await withMemoryDirectory(topics, (tool) => runMemoryCommand(tool, {
        command: 'create', path: `/memories/${destination}`, file_text: 'proposed text',
      }));
      expect(changes).toEqual([]);
      expect(result.isError).toBe(true);
      expect(notes.join('\n')).toContain(destination);
      expect(notes.join('\n')).toContain('proposed text');
    },
  );

  it('keeps an overlong manual topic and stages other topics', async () => {
    const topic = 'a'.repeat(256);
    const { result, changes, notes } = await withMemoryDirectory(
      [...topics, { topic, text: 'manual text' }],
      (tool) => tool.view({ command: 'view', path: '/memories/timeline' }),
    );
    expect(result).toContain('no trailing newline');
    expect(changes).toEqual([]);
    expect(notes.join('\n')).toContain(topic);
  });

  it('keeps a manual name the filesystem would rewrite', async () => {
    const topic = 'broken\ud800';
    const { changes, notes } = await withMemoryDirectory([{ topic, text: 'manual text' }], async () => undefined);
    expect(changes).toEqual([]);
    expect(notes.join('\n')).toContain(topic);
  });

  it('keeps proposed text when a create path is outside the memory directory', async () => {
    const { result, changes, notes } = await withMemoryDirectory(topics, (tool) => runMemoryCommand(tool, {
      command: 'create', path: '/elsewhere/finance', file_text: 'proposed text',
    }));
    expect(result.isError).toBe(true);
    expect(changes).toEqual([]);
    expect(notes.join('\n')).toContain('proposed text');
  });

  it.each(['timeline:notes', 'NUL.txt', 'trailing.', ' leading'])(
    'keeps names that Windows cannot represent as files intact (%s)',
    async (topic) => {
      const platform = vi.mocked(os.platform).mockReturnValue('win32');
      try {
        const staged = await withMemoryDirectory([{ topic, text: 'manual text' }], async () => undefined);
        expect(staged.changes).toEqual([]);
        expect(staged.notes).toEqual([expect.stringContaining('was not shown to the model')]);
        const { result, changes } = await withMemoryDirectory(topics, (tool) => runMemoryCommand(tool, {
          command: 'rename', old_path: '/memories/timeline', new_path: `/memories/${topic}`,
        }));
        expect(result.isError).toBe(true);
        expect(changes).toEqual([]);
      } finally {
        platform.mockRestore();
      }
    },
  );

  it('keeps the source when the destination is a case twin of the parties topic', async () => {
    const withParties = [...topics, { topic: 'parties', text: '- Buyer: A' }];
    const { result, changes } = await withMemoryDirectory(withParties, (tool) => runMemoryCommand(tool, {
      command: 'rename', old_path: '/memories/timeline', new_path: '/memories/PARTIES',
    }));
    expect(changes).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it('keeps a topic when the model renames it onto the name of a topic it was not shown', async () => {
    const twins = [{ topic: 'Loan', text: 'loan terms' }, { topic: 'loan', text: 'hidden twin' }];
    const { changes, notes } = await withMemoryDirectory(twins, async (tool) => {
      await expect(tool.rename({
        command: 'rename', old_path: '/memories/Loan', new_path: '/memories/loan',
      })).rejects.toThrow('its topic was not shown to the model');
      await expect(tool.view({ command: 'view', path: '/memories/Loan' })).resolves.toContain('loan terms');
    });
    expect(changes).toEqual([]);
    expect(notes.join('\n')).toContain('Loan');
  });

  it('deletes a topic with the same text as a topic renamed onto a hidden name', async () => {
    const twins = [
      { topic: 'Loan', text: 'loan terms' },
      { topic: 'loan', text: 'hidden twin' },
      { topic: 'Facility', text: 'loan terms' },
    ];
    const { changes } = await withMemoryDirectory(twins, async (tool) => {
      await expect(tool.rename({
        command: 'rename', old_path: '/memories/Loan', new_path: '/memories/./loan',
      })).rejects.toThrow('its topic was not shown to the model');
      await tool.delete({ command: 'delete', path: '/memories/Facility' });
    });
    expect(changes).toEqual([{ topic: 'Facility', text: null }]);
  });

  it('removes the directory afterwards, also when the run fails', async () => {
    let directory = '';
    await withMemoryDirectory(topics, async (_tool, base) => {
      directory = base;
    });
    expect(fs.existsSync(directory)).toBe(false);
    const failing = withMemoryDirectory(topics, async (_tool, base) => {
      directory = base;
      throw new Error('the run failed');
    });
    await expect(failing).rejects.toThrow('the run failed');
    expect(fs.existsSync(directory)).toBe(false);
  });
});
