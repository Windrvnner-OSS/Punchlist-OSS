# Command-line design

`punchlist` is the public interface. `punchlist --help` lists the commands, and `punchlist <command> --help` explains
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

## Writes and approval

A command sends submitted arguments or file contents to the host. A write can pass `--base <rev>` to notice if a
record, including a deal, changed after it was read. Actions that need approval first describe what would change and return a receipt.
A separate `--approve <receipt>` call sends approval. Deal deletion also requires typing the deal name exactly.
An approval is not permission to write over changes made after the preview.

Successful writes that can be reversed return an operation identifier for `undo`. Use `status` to inspect pending
work and `retry` or `discard` with its operation identifier. Records and operations are saved before success is
returned.

Unsent text is kept on this PC: `keep text <target> <text>` saves it, `texts` reads every kept text in full with
whether its record changed since, and `discard texts <target>` returns what it removes. `status` lists notices with
their numbers and actions. `dismiss notices <number>` clears a notice, including a kept one, and `run notices
<intent id>` runs the action it offers, once. `status` also lists each firm checklist list with who brought it in,
when, and how many versions it has.

## Host lifecycle

`stop host` stops accepting work, waits for pending writes to be saved, and stops the local host.
The next command that needs a host starts one. Add `--restart` to start the host immediately from the current
build. If no host is running, either form reports that and leaves it stopped.

## Sign-in and files

`login` reads a key through hidden input or stdin, never from an argument. A provider that uses account
authorization can be selected with `login --sso`. For ChatGPT and configured North accounts, open the returned link
and use `login --callback` to enter the final browser address if loopback cannot reach the host. Keys and callback
URLs never appear in command results.

If the model service refuses a credential during a command, use `login` in another terminal to let the command
continue, or press Ctrl-C to stop waiting. `login --status` reports `waiting` while requests wait for new credentials.
Commands started while signed out do not wait.

A path passed to the CLI for file intake is read by the caller. The host consumes a one-use file grant before
applying the operation. File-producing commands accept paths explicitly, and source reads can return paths, file
URLs, page
counts, or native spreadsheet coordinates and formatting.
