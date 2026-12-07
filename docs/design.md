# Command-line design

`punchlist` is the public interface. `punchlist --version` prints the installed CLI version.
`punchlist --help` lists the commands, and `punchlist <command> --help` explains
its arguments and flags. The same command names, inputs, and defaults work from a terminal or a script.

## Names and results

- Each public catalog entry is reachable through one typed name in `src/app/typedNames.ts`. Names have at most two
  words, and a noun usually works in its singular or plural form.
- Use plain en-US text and the generic service name from the control file. List real actions, required fields and
  refusals in command help. Keep document and record wording verbatim in results.
- `open` remembers a deal for later invocations. `--deal` selects one only for the current command. Numbered deals
  never silently point at different records. Where a name is ambiguous, return the matches and their identifiers.
- Paginated reads name how much is available and accept `--page`. `--format json` writes the structured result,
  including permanent identifiers and revisions where the command returns them. Scripts use those rather than
  matching text output.
- Exit status `0` means success, `1` a refusal or failure, `2` invalid usage, and `3` approval is required.
- Without a selected deal, `conflicts` lists firm checklist conflicts. With a deal, it includes that
  deal's conflicts as well.
- Finding reads and `items --standing` show linked questions in `asked`, with their IDs, numbers and statuses.
  Checklist standing also includes each item's section and subsection when the item has those headings.

## Writes and approval

Question references in writes accept the number shown by `questions` or the permanent ID. If a number matches
more than one question, use the permanent ID. A command sends submitted arguments or file contents to the host.
A write can pass `--base <rev>` to notice if a record, including a deal, changed after it was read.
For `edit findings`, give only the fields to change. The CLI reads the finding and fills in the other fields.
Its `--base <JSON>` takes a snapshot with `title`, `workstream`, and `body` instead of a revision.
The host keeps changes to untouched fields and refuses conflicting changes to the same field.
Actions that need approval first describe what would change and return a receipt.
A separate `--approve <receipt>` call sends approval. Deal deletion also requires typing the deal name exactly.
An approval is not permission to write over changes made after the preview.

Successful writes that can be reversed return an operation identifier for `undo`. Use `status` to inspect pending
work and `retry` or `discard` with its operation identifier. Records and operations are saved before success is
returned. `add deals`, `add questions`, and `add findings` also return the new record's permanent `id`.
`add questions` returns its assigned `number`.

Unsent text is kept on this PC: `keep text <target> <text>` saves it, `texts` reads every kept text in full with
whether its record changed since, and `discard texts <target>` returns what it removes. `status` lists notices with
their numbers and actions. `dismiss notices <number>` clears a notice, including a kept one, and `run notices
<intent id>` runs the action it offers, once. `status` also lists each firm checklist list with who brought it in,
when, and how many versions it has.

## Deal memory

`memory` reads every topic in the selected deal, and `memory <topic>` reads just that topic. Text output numbers
all lines, including non-bullet lines, without numbering the empty line after a final line break. JSON output
keeps the original Markdown. Both formats show the deal revision (`rev`). `deals <deal>` includes the full
memory array.

```sh
punchlist edit memory parties --text "# Deal parties"
punchlist add parties --role Target --name "North-West Holdings"
punchlist memory parties
punchlist edit parties 2 --role Target --name "North-West Holdings" --note "Acquisition target"
punchlist remove parties 2
```

`remove parties` asks for approval first and prints a receipt, which `--approve <receipt>` accepts; Undo restores the party.
`edit memory` replaces a topic in full. Party commands write one `- Role: Name` bullet, with an optional ` — note`.
Only a bullet line can be edited or removed by number. A role cannot contain `: `, and a name cannot contain
` — ` or end in ` —`, since those strings can be read as the start of the name or note. Adding or editing a party
with the Counterparty or Target role fills the corresponding deal field only if it is the empty string.
Role matching ignores case, accents,
and edge spaces, but keeps inner spaces significant. Pass the revision from your last read as `--base <rev>`
when writing. If the deal has changed, the write is refused. Read the topic again before retrying. Each write
and its field fill can be undone together.

`look up` searches the selected deal's documents for its sponsor, parties, and deal details. The lookup also starts
automatically when a new deal's documents are indexed. The first automatic check starts after the lookup ends.
The lookup appends new parties with verified sources to `parties`. It appends deal information and reasons for
citation or format refusals to `details`, keeping existing text and skipping identical sections. If no documents
were read, it says so and writes nothing.
When the lookup changes memory, use `undo <undoOpId>` to take back both topic changes together. Run `look up` again
to retry a failure shown in `status` for the selected deal. Run `check` separately to recheck the checklist.

`check` checks the whole deal. `check <item>...` checks only the checklist items named by id (see `items`), again and
in full, the way `check --deep` checks each one: a gap is searched for again, and an item with a finding rechecks that
finding. Nothing else changes: other items, the date of the last check and the offer to check in depth stay as they
were. The result gives the summary and `standing`, the rows of the chosen items. An id the deal does not have is refused
by name, and `--deep` or `--only-left` with items is refused.

The check summary keeps three counts apart. `checklistItems` is every item on the checklist. `itemsInRound` and
`findingsInRound` are what this check went over: an item that already has a finding is checked through that finding,
so it counts under `findingsInRound`, not `itemsInRound`, and a check of only what was left out goes over only those.

## Host lifecycle

`stop host` stops accepting work, waits for pending writes to be saved, and stops the local host.
The next command that needs a host starts one. Add `--restart` to start the current build immediately or use
the compatible replacement if another caller already started one. Both forms report a no-op if no host is running
or if a stop is already in progress. A host with a different catalog wire version can still be stopped if it
supports the lifecycle request.

`add unresolved` shows new questions, proposed links with their fingerprints, and any points still needing Retry.
One confirmation applies the whole batch. Use `--preview` to see the same lists without starting an apply.
`retry unresolved` takes the keys in `out` and searches again. When retrying before applying, send the preview’s
`points` and `links` so the retry preserves them. When retrying after applying, pass an empty points list and only
the failed keys.

## Sign-in and files

`login` reads a key through hidden input or stdin, never from an argument. A provider that uses account
authorization can be selected with `login --sso`. For ChatGPT and configured North accounts, open the returned link
and use `login --callback` to enter the final browser address if loopback cannot reach the host. The link and the
address work once, within 10 minutes, and only on the host that issued the link; if that host stopped, run
`login --sso` again. Keys and callback URLs never appear in command results. `login --logout` signs out and removes a
saved ChatGPT account sign-in.

If a command pauses because its credential was refused or expired, it prints one line on stderr. Run `punchlist login`
in another terminal to let the command continue, or press Ctrl-C to stop waiting. `login --status` reports `waiting`
while requests wait for new credentials. A failed renewal releases the pending command with a signed-out failure.
Commands started while signed out do not wait.

A path passed to the CLI for file intake is read by the caller. The host consumes a one-use file grant before
applying the operation. File-producing commands accept paths explicitly, and source reads can return paths, file
URLs, page
counts, or native spreadsheet coordinates and formatting.
