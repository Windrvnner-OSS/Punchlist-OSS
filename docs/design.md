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
A write can pass `--base <rev>` to notice if a
record changed after it was read. Actions that need approval first describe what would change and return a receipt.
A separate `--approve <receipt>` call sends approval. Deal deletion also requires typing the deal name exactly.
An approval is not permission to write over changes made after the preview.

Successful writes that can be reversed return an operation identifier for `undo`. Use `status` to inspect pending
work and `retry` or `discard` with its operation identifier. Records and operations are saved before success is
returned. `add deals`, `add questions`, and `add findings` also return the new record's permanent `id`.
`add questions` returns its assigned `number`.

## Sign-in and files

`login` reads a key through hidden input or stdin, never from an argument. A provider that uses account
authorization can be selected with `login --sso`. For a ChatGPT account, open the returned link and use
`login --callback` to enter the final browser address if loopback cannot reach the host. Keys and callback URLs never
appear in command results.

A path passed to the CLI for file intake is read by the caller. The host consumes a one-use file grant before
applying the operation. File-producing commands accept paths explicitly, and source reads can return paths, file
URLs, page
counts, or native spreadsheet coordinates and formatting.
