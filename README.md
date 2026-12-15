# Punchlist

Punchlist is a command-line program for deal due diligence. Point it at a deal's data room folders and bring in a
master checklist (from a file or pasted text) and the deal's Q&A log (from a spreadsheet). Punchlist indexes the
documents, checks them against the checklist, records findings with their sources, and drafts responses to the Q&A
log's questions from the documents. For checklist items no document settles, it proposes new questions, which you
review before they are added. You can also ask questions about the data room in a saved chat, keep deal memory such
as the parties, and export the Q&A log, a checklist or a deal memo.

The command line is the app. The graphical interface in development is a wrapper over these same commands.

## Get started

You need Node.js 22 and LibreOffice. Settings live in `src/control.ts`: the firm name, model provider, limits and
sign-in options. Punchlist builds them into the program, so after you edit the file, run `npm run cli:build` again.
Punchlist checks every value when it starts. If one is wrong, it stops and names the value.
[Requirements](docs/requirements.md) explains the main settings.

```sh
npm ci
npm run cli:build
npm install -g .
punchlist --help
```

`npm install -g .` puts `punchlist` on your PATH. It links to this checkout, so keep the checkout in place and run
`npm run cli:build` again after changes. Without it, run `node dist-cli/punchlist.mjs` instead.

1. **Set up your folders.** Punchlist uses two kinds of folder:
   - The **deal folder** holds the deal's documents. Punchlist reads it in place.
   - The **team folder** holds Punchlist's own records: deals, questions and findings. Everyone on the team uses the
     same one.

   Connect the team folder with `punchlist team --folder <path>`. Pass an empty folder to start a new team, or an
   existing Punchlist folder to join one. `punchlist team` shows the folder in use. See
   [Where to keep the folders](#where-to-keep-the-folders).
2. **Sign in.** Run `punchlist login`. For a ChatGPT account, run `punchlist login --sso` and open the link it prints.
   After you approve, your browser is sent to an address on the PC that runs Punchlist, starting with
   `http://127.0.0.1`. If the browser is on that PC, sign-in finishes by itself. If it is not, the page does not load.
   Copy the whole address from the browser's address bar, run `punchlist login --callback`, and paste it at the
   `Sign-in address:` prompt. The address works once, for 10 minutes, and only while the Punchlist host that printed
   the link is still running. Pasting the address works for ChatGPT, North and Vertex AI account sign-in. Other single
   sign-on methods, such as Azure, must finish in a browser on the same PC. Enter API keys and the pasted address at the
   prompt, or pipe them in. Never put them on the command line.
3. **Create a deal.** Point it at the deal folder:

   ```sh
   punchlist add deals --name "Project Falcon" --folders '[{"path": "/data/falcon", "label": "Data room"}]'
   ```

   Run `punchlist deals` to find the deal's number, then `punchlist open <number>` to select it. Relative folder
   paths start from the directory you run the command in.
4. **See the results.** Indexing starts when the deal is created. `punchlist status --deal <deal>` shows progress.
   When indexing finishes, the key-information lookup and then the first check start by themselves; `status` shows
   their `autoRun` state. Add `--auto-run=false` to a command to skip them for that run. When the check finishes,
   `punchlist findings` lists what it found.

### Where to keep the folders

- **On your own disk (simplest).** Put both folders on your disk. This works for one person.
- **On a NAS.** Put the team folder on a network share that every PC can read and write. The deal folder can be on a
  share too.
- **In OneDrive.** Create the team folder in OneDrive and share it. Each person adds it to **My files** and waits for
  it to sync. Punchlist suggests this folder when it finds OneDrive on the PC.

Punchlist reads the deal folder where it is and does not sync it. Each PC needs its own access to the deal folder.

## Work on a deal

```sh
punchlist status --deal 1                         # indexing, last check, findings, checklist, Q&A
punchlist check                                   # check the deal's documents against the checklist again
punchlist findings                                # list findings (see also: items, gaps, docs)
punchlist import questions --preview -f QA.xlsx   # see what an import would change
punchlist gaps                                    # checklist items no document settles
punchlist add unresolved --preview                # preview questions for each unresolved gap and finding
punchlist add unresolved --points '<JSON from the preview>'   # add the questions you accept
punchlist draft all                               # draft a response to every open question without one
punchlist export questions --to /data/QA.xlsx    # write the Q&A log to a spreadsheet (full path)
```

`draft all` saves a draft for each open question without a response. `use drafts` makes a draft the response.

More commands:

- `import items` and `export items` move one checklist list in and out of Excel. See [Checklists](#checklists).
- `ask` searches and reads the data room. `chats` lists saved conversations.
- `search` searches a deal's findings, checklist, Q&A and cited documents. `look up` finds the deal's key
  information. `brief` writes a short brief on its findings.
- `memory` reads the deal's memory topics, such as its parties. `add parties`, `edit parties` and `remove parties`
  change them.
- `log` shows the linked Q&A log, its unread rows and any edits still to place. `place edits` places those edits.
- `read files`, `read pages` and `read sheets` show the source behind a citation.
- `memo` writes the deal memo as a Word file and a PDF.
- `conflicts` lists records that two PCs edited differently. Punchlist keeps both versions until you choose one.
- `calls` reads this PC’s model call log and filters it by run, step, or item.
- `failures` lists what failed on this PC: model calls, with the error text the provider reported, and work this PC dropped, with the reason.

Run `punchlist <command> --help` for any command. Add `--format json` for structured output. Big actions,
such as `remove parties`, print a receipt first and change nothing. To go ahead, run
`punchlist --approve <receipt>` with the receipt it printed.

Punchlist reads your data room folders in place. It keeps a search index on your PC.

## Checklists

The master checklist is a set of lists, not one file. Each list belongs to a layer:

| Layer | Lists | Applies to |
| --- | --- | --- |
| General (`broad`) | One | Every deal |
| Structure (`product`) | One per structure | Deals set to that structure |
| Sector (`sector`) | One per sector | Deals set to that sector |
| Technology (`technology`) | One per technology | Deals set to that technology |

A deal takes its items from the General list and from at most one list in each of the other three layers, so up to
four lists feed it. It gets them when you create it, when you set its structure, sector or technology, and when a
matching list is brought in. A check covers every item that is on. A deal's items are only added to: you turn an
item off rather than remove it. Changing a deal's structure, sector or technology adds the new list's items and keeps
the old ones on. Add `--swap` to turn the old list's items off, which asks for your approval first. A swap also turns
back on items an earlier swap turned off.

```sh
punchlist import items -f Checklist.xlsx --layer broad --preview                  # review the General list
punchlist import items -f Retail.xlsx --layer sector --name Retail --preview      # review the list for one sector
punchlist import items --preview-handle "<preview handle>"                        # bring the reviewed list in
punchlist export items --layer sector --name Retail --to /data/Retail.xlsx        # write one list to Excel
punchlist edit deals --product "Share purchase" --sector Retail                   # choose a deal's lists
punchlist status                                                                  # list every checklist list
```

Replace `<preview handle>` with the handle the preview printed. Names match without regard to capitals or accents.
Bringing in a list again replaces that list and adds its new items to every deal that uses it, except deals in the
Closed group. To reverse an import, run `undo imports --checklist "<import handle>"` with the handle the import printed.

Punchlist does not include default lists yet. You bring in your own.

## Terms

- **Master checklist:** all the standing lists of diligence items. Each list belongs to one of four layers:
  general, structure, sector or technology. A deal's checklist is built from the lists that match it.
- **Finding:** an issue Punchlist records for a deal, with a title, workstream, detail and the documents that support
  it. Close it manually, or let a linked answer settle it and record the response in its closure note.
- **Receipt:** a code Punchlist prints when a command needs your approval, such as deleting data. Nothing changes
  until you run `punchlist --approve <receipt>`.
- **Blackline:** a document that marks the changes between two versions of a document. Also called a redline.
  Punchlist reads it with its verified clean later draft when available. Own provenance requires verified original
  and later sides of the same document family. A comparison can back a newer version when it is the only verified
  copy of that version, and it keeps its reading tag.
- **Host:** the background program that does the work for each `punchlist` command. The first command starts it, and
  `punchlist stop host` stops it.
- **Meaning worker:** the background process that builds the search-by-meaning index on your PC from the bundled
  models.

## Documentation

- [Requirements](docs/requirements.md): platforms, model providers and settings.
- [Design](docs/design.md): the commands and their output.
- [Architecture](docs/architecture.md): how the host, commands and backend fit together.
- [Development](docs/development.md): building and testing.
- [Decisions](docs/decisions.md): the rules the product follows.
- [Blackline provenance](docs/blackline-provenance-design.md): when a blackline counts as a source.

Bugs and planned work are tracked in the Issues tab.

## License

The original code and documentation are under the [MIT License](LICENSE). Third-party materials keep their own
licenses.
