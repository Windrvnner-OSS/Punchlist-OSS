import { describe, it, expect } from 'vitest';
import {
  control, checkControl, assertControl, notes, shownName, AI_LABEL, PROVIDER, PROVIDER_NAMES, type Control,
} from '../../src/control';
/** the shipped values with some changed, as an edit to the control file would change them */
const edited = (change: (c: Record<string, Record<string, unknown>>) => void): Control => {
  const c = structuredClone(control) as unknown as Record<string, Record<string, unknown>>; change(c); return c as unknown as Control;
};

describe('the host timers', () => {
  const MAX = 2 ** 31 - 1;
  it('are refused when a sum the host waits for no longer fits a timer', () => {
    expect(checkControl(edited((c) => { c.timings.hostStart = MAX; }))[0]).toMatch(/hostStart.*hostHello/);
    expect(checkControl(edited((c) => { c.timings.hostStopGrace = MAX; }))[0]).toMatch(/modelWait.*hostStopGrace/);
  });
});

describe('the control file', () => {
  it('enables the failure log with a 20 MB cap by default', () => {
    expect(control.debug).toMatchObject({
      failureLog: true, failureLogBytes: 20_000_000, hostLogBytes: 20_000_000,
      callLog: true, callLogBytes: 20_000_000,
    });
  });

  it('defaults_to_medium_meaning_search', () => {
    expect(control.search).toMatchObject({ meaningSearch: true, meaningModel: 'medium' });
  });

  it('rejects an unknown meaning model', () => {
    const invalid = edited((values) => {
      values.search.meaningModel = 'large';
    });
    expect(checkControl(invalid)).toEqual(["search.meaningModel must be one of 'small', 'medium'."]);
  });

  it('ships with built-in search synonyms on', () => {
    expect(control.search.builtInSynonyms).toBe(true);
  });

  it('does not tell users that search learns initials from file names', () => {
    expect(notes['search.builtInSynonyms']).toMatch(/synonym/i);
    expect(notes['search.builtInSynonyms']).not.toMatch(/initials|file names|paths/i);
  });

  it('rejects a non-boolean built-in search synonyms setting', () => {
    const invalid = edited((values) => {
      values.search.builtInSynonyms = 'yes';
    });
    expect(checkControl(invalid)).toEqual(['search.builtInSynonyms must be true or false.']);
  });

  it('defaults to Word document text for quote matching', () => {
    expect(control.quotes?.wordText).toBe('document');
  });

  it('accepts PDF page text for Word quote matching', () => {
    expect(checkControl(edited((values) => { values.quotes = { wordText: 'pdf' }; }))).toEqual([]);
  });

  it('rejects other Word quote matching settings', () => {
    expect(checkControl(edited((values) => { values.quotes = { wordText: 'other' }; })))
      .toEqual(["quotes.wordText must be one of 'document', 'pdf'."]);
  });

  it('ships with every value in range, so the app starts', () => {
    expect(checkControl()).toEqual([]);
    expect(() => assertControl()).not.toThrow();
  });

  it('has a one-line note on every value', () => {
    for (const [g, values] of Object.entries(control)) for (const k of Object.keys(values)) {
      const note = notes[`${g}.${k}`];
      expect(note, `${g}.${k}`).toBeTruthy(); expect(note).not.toContain('\n');
    }
  });

  it('names a value out of range, and the range it may take', () => {
    expect(checkControl(edited((c) => { c.limits.docsPerCall = 0; })))
      .toEqual(['limits.docsPerCall must be a whole number from 1.']);
    expect(checkControl(edited((c) => { c.timings.modelWait = 5; })))
      .toEqual(['timings.modelWait must be a time in milliseconds from 10 s to 2,147,483,647 ms.']);
    expect(checkControl(edited((c) => { c.blackline.pipeline = 'C'; }))).toEqual(["blackline.pipeline must be one of 'A', 'B'."]);
    expect(checkControl(edited((c) => { c.firm.name = ''; }))[0]).toMatch(/^firm\.name must be text of 1 to 80/);
    expect(checkControl(edited((c) => { c.firm.name = 'Contoso '; }))).toEqual(['firm.name must not start or end with a space.']);
  });

  it('keeps the file-store default and its least, with no most', () => {
    expect(control.limits.storedFiles).toBe(500);
    for (const value of [10, 5000, 1_000_000]) {
      expect(checkControl(edited((c) => { c.limits.storedFiles = value; }))).toEqual([]);
    }
    for (const value of [9, 10.5]) {
      expect(checkControl(edited((c) => { c.limits.storedFiles = value; })))
        .toEqual(['limits.storedFiles must be a whole number from 10.']);
    }
  });

  it('invents no most: only a percentage or a file name length refuses a very large whole number', () => {
    const kept = [
      'limits.compactShare', 'limits.partShare', 'limits.textShare', 'limits.samplePercent',
      'limits.dealNameMax', 'limits.folderLabelMax', 'limits.deepOfferPercent', 'limits.dealOverlapPercent',
    ];
    const refused: string[] = [];
    for (const [group, values] of Object.entries(control)) {
      for (const [key, value] of Object.entries(values)) {
        if (typeof value !== 'number') continue;
        const problems = checkControl(edited((c) => { c[group][key] = 1_000_000_000; }));
        // its own range, not a cross-check with another value
        const own = problems.filter((problem) => problem.startsWith(`${group}.${key} must be a `));
        if (own.length) refused.push(`${group}.${key}`);
      }
    }
    expect(refused.sort()).toEqual(kept.sort());
  });

  it('keeps a time within what a timer holds, except times used only in date calculations', () => {
    const tooLong = 2 ** 31;
    const dateOnly = new Set(['busyFileRest', 'heldSaveSettle', 'folderWatchStuck', 'attachmentGrace', 'folderIdle']);
    for (const [key, value] of Object.entries(control.timings)) {
      if (typeof value !== 'number' || dateOnly.has(key)) continue;
      const problems = checkControl(edited((c) => { c.timings[key] = tooLong; }));
      expect(problems.filter((problem) => problem.startsWith(`timings.${key} must be a time`)), key).toHaveLength(1);
    }
    for (const key of dateOnly) {
      expect(checkControl(edited((c) => { c.timings[key] = tooLong; })), key).toEqual([]);
    }
  });

  it('ships the unzipped-size guard at 100 MiB, any whole number of MiB from 1 up', () => {
    expect(control.limits.unzippedMB).toBe(100);
    for (const value of [1, 1000, 5000]) {
      expect(checkControl(edited((c) => { c.limits.unzippedMB = value; }))).toEqual([]);
    }
    for (const value of [0, 1.5]) {
      expect(checkControl(edited((c) => { c.limits.unzippedMB = value; })))
        .toEqual(['limits.unzippedMB must be a whole number from 1.']);
    }
  });

  it('ships the file-size guard at 50 MiB, any whole number of MiB from 1 up', () => {
    expect(control.limits.fileMB).toBe(50);
    for (const value of [1, 1000]) {
      expect(checkControl(edited((c) => { c.limits.fileMB = value; }))).toEqual([]);
    }
    for (const value of [0, 1.5]) {
      expect(checkControl(edited((c) => { c.limits.fileMB = value; })))
        .toEqual(['limits.fileMB must be a whole number from 1.']);
    }
  });

  it('ships the sample at 0 percent of the passes, at least 5, whole numbers (#1553)', () => {
    expect([control.limits.samplePercent, control.limits.sampleLeast]).toEqual([0, 5]);
    for (const value of [0, 1, 50, 100]) {
      expect(checkControl(edited((c) => { c.limits.samplePercent = value; }))).toEqual([]);
    }
    for (const value of [-1, 101, 2.5]) {
      expect(checkControl(edited((c) => { c.limits.samplePercent = value; })))
        .toEqual(['limits.samplePercent must be a whole number from 0 to 100.']);
    }
    for (const value of [1, 500]) {
      expect(checkControl(edited((c) => { c.limits.sampleLeast = value; }))).toEqual([]);
    }
    for (const value of [0, 2.5]) {
      expect(checkControl(edited((c) => { c.limits.sampleLeast = value; })))
        .toEqual(['limits.sampleLeast must be a whole number from 1.']);
    }
  });

  it('keeps the per-run allowances of the chat agent and the checks as the only call limits', () => {
    expect([control.limits.chatTurns, control.limits.searchCalls]).toEqual([25, 15]);
    expect(Object.keys(control.limits)).not.toContain('checkSearchCalls');
    expect(checkControl(edited((c) => { c.limits.searchCalls = 0; })))
      .toEqual(['limits.searchCalls must be a whole number from 1.']);
  });

  it('reports every problem at once, and a value missing or of the wrong kind', () => {
    const problems = checkControl(edited((c) => { c.limits.chatTurns = 1; delete c.limits.searchCalls; c.lists.searchFiller = 'agreement'; }));
    expect(problems).toEqual([
      'limits.chatTurns must be a whole number from 2.',
      'limits.searchCalls is missing.',
      'lists.searchFiller must list 0 to 2000 entries.',
    ]);
  });

  it.each(['gateway', 'azure', 'bedrock', 'vertex'] as const)('validates the %s route at startup', (provider) => {
    const apiKeyOnly = edited((c) => {
      c.models.service = provider;
      c.signIn.sso = false;
      Object.assign(c.models, {
        address: {
          gateway: 'https://gateway.example.test/v1',
          azure: 'https://azure.example.test/openai/v1',
          bedrock: 'https://bedrock.example.test',
          vertex: 'https://vertex.example.test/v1/projects/project/locations/global/publishers/anthropic/models',
        }[provider],
        fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model',
      });
      c.models.api = provider === 'gateway' ? 'chat' : 'responses';
      c.bedrock.region = 'us-east-1';
    });
    expect(checkControl(apiKeyOnly)).toEqual([]);
    const incomplete = { ...apiKeyOnly, signIn: { ...apiKeyOnly.signIn, sso: true, apiKey: false } };
    expect(checkControl(incomplete)[0]).toContain(`models.service '${provider}' needs `);
    const configured = {
      ...incomplete,
      signIn: { ...incomplete.signIn, clientId: '00000000-0000-0000-0000-000000000002' },
      gateway: {
        ...incomplete.gateway, authorize: 'https://sso.example.test/authorize', token: 'https://sso.example.test/token',
        scope: 'models',
      },
      azure: {
        ...incomplete.azure, tenant: '00000000-0000-0000-0000-000000000001',
      },
      bedrock: {
        ...incomplete.bedrock, ssoRegion: 'us-east-1', startUrl: 'https://example.awsapps.com/start',
        account: '000000000000', role: 'ModelUser',
      },
    };
    expect(checkControl(configured)).toEqual([]);
    expect(checkControl({
      ...configured, models: { ...configured.models, address: 'http://models.example.test' },
    })[0]).toMatch(/^models\.address must be (?:an )?https/i);
  });

  describe('the ChatGPT account service', () => {
    const chatgpt = (change: (c: Record<string, Record<string, unknown>>) => void = () => {}) => edited((c) => {
      c.models.service = 'chatgpt';
      c.signIn.apiKey = false;
      change(c);
    });
    it('needs no settings of its own: the service address is fixed in code, the models are the shared ones', () => {
      expect(checkControl(chatgpt())).toEqual([]);
      expect('chatgpt' in control).toBe(false);
      expect(checkControl(chatgpt((c) => { c.models.standard = ''; })))
        .toEqual(['models.standard must be text of 1 to 200 characters.']);
    });
    it('signs in with the account only: the API key method must be off and single sign-on on', () => {
      expect(checkControl(chatgpt((c) => { c.signIn.apiKey = true; })))
        .toEqual(["signIn.apiKey must be off with models.service 'chatgpt': it signs in with the account."]);
      expect(checkControl(chatgpt((c) => { c.signIn.sso = false; })).join('\n'))
        .toContain('signIn.sso and signIn.apiKey cannot both be off');
    });
  });
  it('checks each provider\'s address and Azure client ID at startup', () => {
    const route = (provider: string, address: string, clientId = '') => edited((c) => {
      c.models.service = provider;
      c.models.address = address;
      c.signIn.sso = false;
      c.signIn.clientId = clientId;
      c.bedrock.region = 'us-east-1';
    });
    const bad: [string, string, string?][] = [
      ['bedrock', 'https://bedrock.example.test/wrong'],
      ['azure', 'https://azure.example.test/other'],
      ['azure', 'https://azure.example.test/openai/v1?'],
      ['azure', 'https://azure.example.test/openai/v1', 'not-a-uuid'],
      ['vertex', 'https://vertex.example.test/v1/projects/p/locations/global/publishers/other'],
      ['vertex', 'https://vertex.example.test/v1/projects/p/locations/global/publishers/anthropic/models#'],
      ['north', 'https://north.example.com/login'],
    ];
    for (const [provider, address, clientId] of bad) {
      expect(checkControl(route(provider, address, clientId)), `${provider} ${address}`).toHaveLength(1);
    }
  });
  it('requires a North endpoint on an HTTPS host without a path', () => {
    for (const address of ['https://north.example.com', 'https://north.example.com:8443']) {
      const north = edited((c) => {
        c.models.service = 'north';
        c.models.address = address;
        c.signIn.sso = false;
      });
      expect(checkControl(north)).toEqual([]);
    }
  });

  it('checks lists entry by entry, and takes each base color as #rrggbb', () => {
    expect(checkControl(edited((c) => { c.lists.searchFiller = ['the', 'The']; }))).toEqual(["lists.searchFiller lists 'The' twice."]);
    expect(checkControl(edited((c) => { c.lists.indexFiller = ['the', ' ']; }))[0]).toMatch(/empty entry/);
    const badColor = edited((c) => { c.colors.neutral = '#d9c5a'; });
    expect(checkControl(badColor)).toEqual(['colors.neutral must be a hex color like #2e4a63.']);
    for (const bad of ['', 'red', '#fff', 'rgb(1,2,3)', '#000000;}body{display:none', 7]) expect(checkControl(edited((c) => { c.colors.red = bad; })), String(bad)).toHaveLength(1);
  });

  it("takes the firm's workstreams as short one-line names, each once, never the list's own \"No workstream\"", () => {
    expect(control.firm.workstreams).toContain('Structure'); expect(control.firm.workstreams).toHaveLength(15);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 'legal']; }))).toEqual(["firm.workstreams lists 'legal' twice."]);
    expect(checkControl(edited((c) => { c.firm.workstreams = []; }))).toEqual(['firm.workstreams must list 1 to 40 entries.']);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 'No Workstream']; }))[0]).toMatch(/must not list 'No Workstream'/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['x'.repeat(41)]; }))[0]).toMatch(/longer than 40 characters/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\nTax']; }))[0]).toMatch(/line break/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Légal', 'Legal']; }))).toEqual(["firm.workstreams lists 'Légal' and 'Legal', which read as one."]);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['ﬁnance', 'Finance']; }))).toEqual([]);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\u200b']; }))[0]).toMatch(/unseen/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\u2028Tax']; }))[0]).toMatch(/line break/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 5 as never]; }))[0]).toMatch(/not text/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Corporate structure', 'x'.repeat(40)]; }))).toEqual([]);
  });

  it('takes a folder name Windows accepts for the shared folder', () => {
    for (const bad of ['Team/Punchlist', 'a:b', '..']) {
      const badFolder = edited((c) => { c.host.sharedFolder = bad; });
      expect(checkControl(badFolder), bad).toHaveLength(1);
    }
  });

  /** the three model names every service reads */
  const named = (c: Record<string, Record<string, unknown>>) => {
    Object.assign(c.models, { fast: 'f', standard: 's', thorough: 't' });
  };
  it('checks values that depend on each other', () => {
    expect(checkControl(edited((c) => { c.timings.roundRenew = c.timings.roundLapse; }))[0]).toMatch(/^timings\.roundRenew must be shorter/);
    expect(checkControl(edited((c) => { c.models.service = 'north'; }))).toEqual([
      "models.service 'north' needs models.address set.",
    ]);
    expect(
      checkControl(
        edited((c) => {
          c.models.service = 'north';
          named(c);
          c.models.address = 'https://north.example.com';
          c.signIn.sso = false;
        }),
      ),
    ).toEqual([]);
    expect(
      checkControl(
        edited((c) => {
          c.models.service = 'north';
          named(c);
          c.models.address = 'https://north.example.com';
        }),
      ),
    ).toEqual([]);
    const openAi = (address: string) => edited((c) => {
      c.models.service = 'openai';
      c.models.address = address;
    });
    expect(checkControl(openAi(''))).toEqual(["models.service 'openai' needs models.address set."]);
    expect(checkControl(openAi('https://models.example.com/v1'))).toEqual([]);
    const openAiWithoutKey = edited((c) => {
      c.models.service = 'openai';
      c.models.address = 'https://models.example.com/v1';
      c.signIn.apiKey = false;
    });
    const claudeWithoutKey = edited((c) => { c.models.service = 'claude'; c.signIn.apiKey = false; });
    expect(checkControl(openAiWithoutKey)).toEqual([
      "signIn.apiKey cannot be off with models.service 'openai': that service requires an API key.",
    ]);
    expect(checkControl(claudeWithoutKey)).toEqual([
      "signIn.apiKey cannot be off with models.service 'claude': that service requires an API key.",
    ]);
    expect(checkControl(edited((c) => { c.signIn.sso = false; c.signIn.apiKey = false; }))[0]).toMatch(/^signIn\.sso and signIn\.apiKey cannot both be off/);
    expect(checkControl(edited((c) => { c.picker.fast = false; c.picker.standard = false; c.picker.thorough = false; }))[0]).toMatch(/^picker\.fast, picker\.standard and picker\.thorough cannot all be off/);
  });

  it('stops the app with every problem named', () => {
    const bad = edited((c) => { c.limits.docsPerCall = 0; c.firm.name = ''; });
    expect(() => assertControl(bad)).toThrow(/out of range[\s\S]*- limits\.docsPerCall[\s\S]*- firm\.name|out of range[\s\S]*- firm\.name[\s\S]*- limits\.docsPerCall/);
  });

  it('cannot be changed while the app runs', () => {
    expect(() => { (control.limits as { docsPerCall: number }).docsPerCall = 9; }).toThrow();
    expect(() => { (control.lists.searchFiller as string[]).push('x'); }).toThrow();
    expect(control.limits.docsPerCall).toBe(8);
  });
});

describe('the provider named in CLI output and errors', () => {
  it('has a name for every model service, taken from the configured one', () => {
    expect(PROVIDER_NAMES).toEqual({
      claude: 'Anthropic', north: 'North', openai: 'OpenAI', gateway: 'gateway', azure: 'Azure OpenAI',
      bedrock: 'Bedrock', vertex: 'Vertex AI', chatgpt: 'ChatGPT',
    });
    expect(PROVIDER).toBe(PROVIDER_NAMES[control.models.service]);
  });
});

describe('the names shown on screen', () => {
  it('ship as "Intelligence" and "AI"', () => {
    expect([control.names.service, AI_LABEL]).toEqual(['Intelligence', 'AI']);
  });
  it('a name that cannot be shown falls back to the default, and never stops the app', () => {
    for (const bad of ['', '   ', 'x'.repeat(41), 'Line\nbreak', '<b>Bold</b>', 42, null, undefined]) expect(shownName(bad, 'Intelligence')).toBe('Intelligence');
    expect(shownName('  Lamna Brain ', 'Intelligence')).toBe('Lamna Brain');
    expect(checkControl(edited((c) => { c.names.service = ''; c.names.aiContent = 7; }))).toEqual([]);
  });
});

it('does not accept an account-only setup for a provider that needs a developer token', () => {
  const value = edited((config) => {
    config.models.service = 'north';
    config.models.address = 'https://north.example.com';
    config.signIn.apiKey = false;
  });
  expect(checkControl(value).join('\n')).toContain('requires an API key');
});

it('accepts North account-only sign-in when the public client ID is configured', () => {
  const value = edited((config) => {
    config.models.service = 'north';
    config.models.address = 'https://north.example.com';
    config.signIn.apiKey = false;
    config.signIn.clientId = 'public-client';
  });
  expect(checkControl(value)).toEqual([]);
});
