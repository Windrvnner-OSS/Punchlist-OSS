# Explicit quick look Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Whether a checklist check is the fast model's quick look is decided by its caller, never by comparing model ids (#43).

**Architecture:** `check()` in `src/backend/ai.ts` gets `quick` from its caller through `CheckHow`; `ask` (the checklist
check closure) takes `quick = false` and passes it on; only the glance call passes `true`. Providers stay untouched.

**Spec:** #43 (root cause and acceptance criteria in its comments).

## Global Constraints

- Lines at most 120 characters, one statement per line, new functions about 60 lines at most.
- Tests use the stand-in service only, no live call. Reuse `tests/backend/reviewKit.ts`.
- No change to provider files, `src/desktop/model.ts`, the three tiers, or the prompt wording.

## Review Focus

- All tiers one model id, first pass, reply `ok` with no `where`: item is not Satisfied and the prompt asks for `where`.
- All tiers one model id, reply `ok` with a usable `where`: item is Satisfied.
- Distinct tier ids: the glance (Check again) still omits `where`; behavior unchanged.
- All tiers one model id, Check again: the glance prompt still omits `where`, items stay Satisfied.

### Task 1: Make the quick look an explicit argument

**Files:**
- Modify: `src/backend/ai.ts` (`CheckHow`, `checkHandful`, `check`, the checklist `ask` closure, its glance call)
- Create: `tests/backend/checkOneModel.test.ts`

**Interfaces:**
- Produces: `CheckHow.quick: boolean`; `checkHandful(items, sent, model, quick, redo, fix)`;
  `ask(items, docs, model, redo?, fix = true, quick = false)`.

- [ ] **Step 1: Write the failing tests** in `tests/backend/checkOneModel.test.ts` with `setup` from `reviewKit.ts` and
  `s.svc.offered` set to one model id for every tier: (a) uncited `ok` on a first pass leaves the item not Satisfied and
  every checklist prompt contains `Add "where"`; (b) cited `ok` gives Satisfied; (c) 200 items over 40 documents, all
  cited, all Satisfied; Check again's glance prompts do not contain `Add "where"` and the items stay Satisfied.
- [ ] **Step 2: Run them; (a) fails on current main** (`npx vitest run tests/backend/checkOneModel.test.ts`).
- [ ] **Step 3: Implement** the signatures above; delete `const quick = model === (await models()).fast;` in `check`; use
  `quick` instead of `model === m.fast` for `replyEach`; `glance` passes `quick = true`.
- [ ] **Step 4: Run** the new file, `check-search`, `ai`, `leftFirstPass` tests, then `npx tsc -p . --noEmit`; all pass.
- [ ] **Step 5: Commit** (author Windrvnner, no trailers).
