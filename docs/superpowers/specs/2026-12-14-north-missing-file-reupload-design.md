# Re-upload a North file the store no longer holds

## Intent
The model service's file store holds at most `limits.storedFiles` (500) of the app's files and takes out the one used
longest ago. A call still running when its file is taken out (another PC's trim, or a long conversation) gets a
file-not-found answer from North, and the app reports an error. The file is still in the deal folder, so the app
uploads it again and runs the call again.

## Goals
- A call whose attached file the store lost carries on: the file is uploaded again from its document and the call is
  run again once.

## Non-goals
- Going briefly over 500 with two PCs, deleting North copies when a deal is deleted, or deleting on sign-out or
  provider switch: all stay as they are (old copies rotate out).
- Other providers (their stores are not limited the same way).

## Approaches
1. Re-upload inside `north.ts`: the connector has no document source, so it cannot read the file again.
2. Wrap the model service where the store keeper is (chosen): on a file-not-found answer from a call that sends files,
   the keeper lists the store, uploads again each file that is gone from the documents it remembers, and the call is
   repeated once with the new ids. No change to `north.ts` (also being changed by another pull request).
3. Check the store before every call: an extra list call for every call, and still racy.

## Decisions
- The keeper remembers, in memory, the document each stored file came from. A file it has no document for is not
  recovered; the original error is raised.
- A file-not-found answer is a 404 whose provider code names a file (the check `converse` already uses).
- One retry; a second failure is raised with its provider error text.
