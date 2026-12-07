# Punchlist

Punchlist is a command-line program for deal due diligence. It checks data room documents against a master checklist,
records findings with supporting citations, and manages the deal's Q&A log.

## Get started

Install Node.js 22 and LibreOffice. Set the firm name and model settings in `src/control.ts`, then build the program.

```sh
npm ci
npm run cli:build
npm install -g .
punchlist --help
```

`npm install -g .` puts the `punchlist` command on your PATH. It links to this checkout, so keep the checkout in
place and run `npm run cli:build` again after changes. `npm link` does the same for development. Without
either, run `node dist-cli/punchlist.mjs` in its place.
See [Requirements](docs/requirements.md) for supported platforms, model providers, and offline meaning search setup.

1. Give the team read and write access to the same Punchlist folder. For OneDrive, add the shared folder to
   **My files** on each PC and wait for the shortcut to sync. The data room can stay in its existing folders.
2. Run `punchlist login` to sign in. For a ChatGPT account, use `punchlist login --sso` and open the link it prints.
   If the callback cannot reach the host, paste the final browser address into `punchlist login --callback` within
   10 minutes, while the host that printed the link is still running. Enter keys and callback URLs through the
   prompt or stdin, never as arguments.
3. Run `punchlist team` to inspect local folder discovery. Use `punchlist team --folder <path>` to connect the
   team folder. On first setup, you can use an empty folder or a path Punchlist will create. To switch folders
   later, choose one that already contains Punchlist records.
4. Run `punchlist deals` to list your deals and `punchlist open <number>` to choose one. For a new deal, see
   `punchlist add deals --help` and `punchlist add folders --help`. Relative data-room folder paths are resolved
   from the directory where you run the command.

## Work on a deal

- `status` reports indexing, the last check, findings, checklist standing, and Q&A status. Run `check` to recheck the
  data room. Use `findings`, `items`, `gaps`, and `docs` to examine the results and their sources.
- `import questions --preview -f <path>` shows how a Q&A spreadsheet would change the log. `questions` lists the
  records, `draft questions` drafts a response, and `export questions` writes a spreadsheet. The team decides which
  drafts to use. The Q&A log supports thousands of questions.
- `export items --layer <layer> [--name <name>] --to <absolute-path.xlsx>` saves a master checklist template with
  five blank rows after each named section. `import items --preview -f <path> --layer <layer> [--name <name>]`
  reads the filled-in template without a model. You can also preview other supported files or pasted text.
  Apply the reviewed result with `import items --preview-handle <handle>`.
- `import issues` reads an issues list and proposes where each point goes.
- `ask` searches and reads the data room. `chats` lists saved conversations, and `chats <number>` shows one with its
  replies, sources, and research steps. Continue the latest chat with `-c` or pick one with `-s <number>`.
- `read files`, `read pages`, and `read sheets` return local source information. `families` lists draft documents
  together. `memo` writes the deal memo as a Word file and a PDF, and `export findings` writes a spreadsheet.
- `history`, `conflicts`, and `deleted` show what changed, competing versions, and what can be restored.
- A failed draft keeps why it failed, shown by the draft commands. The local debugging log (`debug.failureLog`, on
  by default) is read with `failures` and keeps the error text reported to it verbatim. Its cap
  (`debug.failureLogBytes`) defaults to 20 MB of UTF-8, the same byte limit as the token usage log
  (`debug.usageLogBytes`). Both logs and the file fingerprint cache (`limits.fingerprintBytes`) remove the oldest
  entries first.

Use `punchlist <command> --help` for each command's arguments. Commands accept `--format json` for structured
results. A write that needs approval returns a receipt for `punchlist --approve <receipt>`.

Punchlist reads linked folders in place and keeps a local search index. Attached files can be copied into the shared
folder. When edits from two PCs conflict, Punchlist keeps both versions until a person chooses. People also decide
whether to close a finding or question or use a draft response.

## For developers

- [Development](docs/development.md) covers the build and tests.
- [Architecture](docs/architecture.md) describes the host, catalog, and backend.
- [Design](docs/design.md) describes the command-line interface.
- [Decisions](docs/decisions.md) records the product rules.

Bugs and planned work are tracked in the repository's Issues tab.

## License

Punchlist's original code and documentation are available under the [MIT License](LICENSE). Third-party materials
retain their own license terms.
