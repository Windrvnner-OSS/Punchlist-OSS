import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';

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
      await tool.create({ command: 'create', path: '/memories/facility', file_text: 'replacement' });
    });
    expect(changes).toEqual([{ topic: 'Facility', text: null }]);
    expect(notes).toContain('Memory entry "facility" was not kept: its topic was not shown to the model.');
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
