# Fenced prompt extraction (#1709)

Extract the branch's changed prompt construction into named string builders in fencedPrompts.ts.
This keeps model calls and record lookups in ai.ts and reuses documentData.ts for every fence.
Moving whole workflows would reduce the file size but would couple the new module to orchestration.

Preserve each prompt's bytes with the same fence code, including whitespace and ordering.
Keep ai.ts at or below the origin/main line count and compare affected function sizes against that baseline.
