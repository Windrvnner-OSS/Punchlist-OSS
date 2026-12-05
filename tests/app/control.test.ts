import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  control, checkControl, assertControl, notes, shownName, signInBinding, SERVICE, AI_LABEL, type Control,
} from '../../src/control';
import { COLOR_NAMES } from '../../src/palette';

/** every color CSS knows by name, and the system colors, which only Windows High Contrast may use */
const CSS_COLOR_NAMES = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse
chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen
darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey
dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory
khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon
lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace
olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple
red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal
thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
Canvas CanvasText GrayText Highlight HighlightText ButtonFace ButtonText ButtonBorder LinkText VisitedText ActiveText Field FieldText Mark MarkText AccentColor AccentColorText`.split(/\s+/).join('|');

/** the shipped values with some changed, as an edit to the control file would change them */
const edited = (change: (c: Record<string, Record<string, unknown>>) => void): Control => {
  const c = structuredClone(control) as unknown as Record<string, Record<string, unknown>>; change(c); return c as unknown as Control;
};

describe('the control file', () => {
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
      'limits.compactShare', 'limits.partShare', 'limits.textShare', 'limits.sameFolder', 'limits.samplePercent',
      'limits.askedCutoff', 'limits.dealNameMax', 'limits.folderLabelMax',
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

  it('keeps a time within what a timer holds, except the one used only as a date', () => {
    const tooLong = 2 ** 31;
    const timers = Object.keys(control.timings).filter((key) => key !== 'folderIdle');
    for (const key of timers) {
      const problems = checkControl(edited((c) => { c.timings[key] = tooLong; }));
      expect(problems.filter((problem) => problem.startsWith(`timings.${key} must be a time`)), key).toHaveLength(1);
    }
    expect(checkControl(edited((c) => { c.timings.folderIdle = tooLong; }))).toEqual([]);
  });

  it('ships the unzipped-size guard at 100 MB, any whole number of MB from 1 up', () => {
    expect(control.limits.unzippedMB).toBe(100);
    for (const value of [1, 1000, 5000]) {
      expect(checkControl(edited((c) => { c.limits.unzippedMB = value; }))).toEqual([]);
    }
    for (const value of [0, 1.5]) {
      expect(checkControl(edited((c) => { c.limits.unzippedMB = value; })))
        .toEqual(['limits.unzippedMB must be a whole number from 1.']);
    }
  });

  it('ships the Already Asked? cutoff at 80 percent, any whole percent from 0 to 100 (#1218)', () => {
    expect(control.limits.askedCutoff).toBe(80);
    for (const value of [0, 50, 100]) {
      expect(checkControl(edited((c) => { c.limits.askedCutoff = value; }))).toEqual([]);
    }
    for (const value of [-1, 101, 80.5]) {
      expect(checkControl(edited((c) => { c.limits.askedCutoff = value; })))
        .toEqual(['limits.askedCutoff must be a whole number from 0 to 100.']);
    }
  });

  it('ships the sample at 10 percent of the passes, at least 5, whole numbers (#1553)', () => {
    expect([control.limits.samplePercent, control.limits.sampleLeast]).toEqual([10, 5]);
    for (const value of [1, 50, 100]) {
      expect(checkControl(edited((c) => { c.limits.samplePercent = value; }))).toEqual([]);
    }
    for (const value of [0, 101, 2.5]) {
      expect(checkControl(edited((c) => { c.limits.samplePercent = value; })))
        .toEqual(['limits.samplePercent must be a whole number from 1 to 100.']);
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

  it('binds a cloud sign-in to the address and sign-in fields, not to the model IDs', () => {
    const azure = (change: (c: Record<string, Record<string, unknown>>) => void = () => {}) => edited((c) => {
      c.models.service = 'azure';
      c.models.address = 'https://a.example.test/openai/v1';
      Object.assign(c.azure, { tenant: 't' });
      c.signIn.clientId = 'c';
      c.models.standard = 'm1';
      change(c);
    });
    const bound = signInBinding(azure());
    expect(signInBinding(azure((c) => { c.models.standard = 'm2'; c.models.fast = 'm3'; }))).toBe(bound);
    expect(signInBinding(azure((c) => { c.models.address = 'https://b.example.test/openai/v1'; }))).not.toBe(bound);
    expect(signInBinding(azure((c) => { c.signIn.clientId = 'other'; }))).not.toBe(bound);
    expect(signInBinding(edited((c) => { c.models.service = 'claude'; }))).toBeUndefined();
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
    it('binds a saved sign-in to the service, not to the model names', () => {
      const bound = signInBinding(chatgpt());
      expect(bound).toBeDefined();
      expect(signInBinding(chatgpt((c) => { c.models.fast = 'other'; }))).toBe(bound);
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
  it('takes a North address and SSO site as https and a host only, or empty while not set', () => {
    for (const ok of ['', 'https://north.example.com', 'https://sso.example.com:8443']) {
      const north = edited((c) => {
        c.models.address = ok;
        c.north.ssoSite = ok;
      });
      expect(checkControl(north)).toEqual([]);
    }
    for (const bad of ['http://north.example.com', 'https://north.example.com/', 'https://north.example.com/login', 'north.example.com']) {
      expect(checkControl(edited((c) => { c.north.ssoSite = bad; })), bad).toHaveLength(1);
    }
  });

  it('checks lists entry by entry, and takes each base color as #rrggbb', () => {
    expect(checkControl(edited((c) => { c.lists.searchFiller = ['the', 'The']; }))).toEqual(["lists.searchFiller lists 'The' twice."]);
    expect(checkControl(edited((c) => { c.lists.indexFiller = ['the', ' ']; }))[0]).toMatch(/empty entry/);
    expect(checkControl(edited((c) => { c.colors.accent = '#d9c5a'; }))).toEqual(['colors.accent must be a hex color like #2e4a63.']);
    for (const bad of ['', 'red', '#fff', 'rgb(1,2,3)', '#000000;}body{display:none', 7]) expect(checkControl(edited((c) => { c.colors.red = bad; })), String(bad)).toHaveLength(1);
  });

  it("takes the firm's workstreams as short one-line names, each once, never the list's own \"No workstream\"", () => {
    expect(control.firm.workstreams).toContain('Structure'); expect(control.firm.workstreams).toHaveLength(14);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 'legal']; }))).toEqual(["firm.workstreams lists 'legal' twice."]);
    expect(checkControl(edited((c) => { c.firm.workstreams = []; }))).toEqual(['firm.workstreams must list 1 to 40 entries.']);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 'No Workstream']; }))[0]).toMatch(/must not list 'No Workstream'/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['x'.repeat(41)]; }))[0]).toMatch(/longer than 40 characters/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\nTax']; }))[0]).toMatch(/line break/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Légal', 'Legal']; }))).toEqual(["firm.workstreams lists 'Légal' and 'Legal', which read as one."]);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['ﬁnance', 'Finance']; }))[0]).toMatch(/read as one/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\u200b']; }))[0]).toMatch(/unseen/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal\u2028Tax']; }))[0]).toMatch(/line break/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Legal', 5 as never]; }))[0]).toMatch(/not text/);
    expect(checkControl(edited((c) => { c.firm.workstreams = ['Corporate structure', 'x'.repeat(40)]; }))).toEqual([]);
  });

  it('holds every color the stylesheets use: no color is written in them, and each token they read is defined', () => {
    const sheets = ['src/styles.css', 'src/ui/ui.css'].map((f) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');
    // the only literal left is black in a mask (--mask, and mask-image fades), which uses only its opacity and is never painted
    const unmasked = sheets.replace(/--mask:#000;/g, '').replace(/mask-image:linear-gradient\(to right,#000 /g, '');
    // a color written out: hex (in CSS or in an SVG drawn inline, %23 being #), or a color function
    const literals = [...unmasked.matchAll(/(?:#|%23)[0-9a-f]{3,8}(?![-\w])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi)].map((m) => unmasked.slice(m.index, m.index + 24));
    expect(literals).toEqual([]);
    // nor a color by its name, in any declaration (system colors only in the Windows High Contrast blocks)
    const outsideHighContrast = unmasked.replace(/@media \(forced-colors:active\)\{(?:[^{}]|\{[^{}]*\})*\}/g, '');
    const values = [...outsideHighContrast.matchAll(/(?:^|[;{\s])(-{0,2}[a-z][a-z0-9-]*):([^;{}]*)/gim)].map((m) => `${m[1]}:${m[2]}`).filter((d) => !/^[a-z-]+:(?:hover|focus|active|not|is|where|has|before|after|first|last|nth|disabled|checked|focus-visible|focus-within|placeholder|empty|root)\b/.test(d));
    const named = values.filter((d) => new RegExp(`:.*?(?<![\\w-])(?:${CSS_COLOR_NAMES})(?![\\w-])`, 'i').test(d.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/g, '')));
    expect(named).toEqual([]);
    const PAINT = /(?:color|background|border|shadow|fill|stroke|outline|caret|decoration|filter|mask|column-rule|text-emphasis)[a-z-]*:[^;}]*/gi;
    const declared = [...sheets.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]);
    const defined = new Set(declared.concat(COLOR_NAMES.map((n) => `--${n}`), '--select-arrow'));
    // the tokens read where a color is painted (other tokens, such as widths the code sets, are not colors)
    const used = new Set([...sheets.matchAll(PAINT)].flatMap((m) => [...m[0].matchAll(/var\((--[a-z0-9-]+)/gi)].map((v) => v[1])));
    expect([...used].filter((u) => !defined.has(u))).toEqual([]);
  });

  it('takes a folder name Windows accepts for the shared folder', () => {
    for (const bad of ['Team/Punchlist', 'a:b', '..']) expect(checkControl(edited((c) => { c.desktop.sharedFolder = bad; })), bad).toHaveLength(1);
  });

  /** the three model names every service reads */
  const named = (c: Record<string, Record<string, unknown>>) => {
    Object.assign(c.models, { fast: 'f', standard: 's', thorough: 't' });
  };
  it('checks values that depend on each other', () => {
    expect(checkControl(edited((c) => { c.timings.roundRenew = c.timings.roundLapse; }))[0]).toMatch(/^timings\.roundRenew must be shorter/);
    expect(checkControl(edited((c) => { c.models.service = 'north'; }))).toEqual([
      "models.service 'north' needs models.address set.",
      'signIn.sso on North needs north.ssoSite set (or turn signIn.sso off).',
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
          c.north.ssoSite = 'https://sso.example.com';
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
    expect(
      checkControl(
        edited((c) => {
          c.models.service = 'north';
          named(c);
          c.models.address = 'https://north.example.com';
          c.north.ssoSite = 'https://sso.example.com';
          c.signIn.apiKey = false;
        }),
      ),
    ).toEqual([]);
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

describe('the names shown on screen', () => {
  it('ship as "Intelligence" and "AI"', () => {
    expect([SERVICE, AI_LABEL]).toEqual(['Intelligence', 'AI']);
  });
  it('a name that cannot be shown falls back to the default, and never stops the app', () => {
    for (const bad of ['', '   ', 'x'.repeat(41), 'Line\nbreak', '<b>Bold</b>', 42, null, undefined]) expect(shownName(bad, 'Intelligence')).toBe('Intelligence');
    expect(shownName('  Lamna Brain ', 'Intelligence')).toBe('Lamna Brain');
    expect(checkControl(edited((c) => { c.names.service = ''; c.names.aiContent = 7; }))).toEqual([]);
  });
});
