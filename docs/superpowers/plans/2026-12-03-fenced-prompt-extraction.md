# Fenced Prompt Extraction Implementation Plan

> Use superpowers-executing-plans for the implementation.

**Goal:** Remove the prompt-building growth in ai.ts for #1709.

**Architecture:** Move changed prompt strings into fencedPrompts.ts. Pass plain data and reuse asData.

**Tech stack:** TypeScript, Vitest, Biome.

**Spec:** docs/superpowers/specs/2026-12-03-fenced-prompt-extraction.md

- [x] Write and run a failing byte-level test for an uncovered prompt.
- [x] Extract each changed prompt block from the origin/main diff, retaining the same evidence and call order.
- [x] Check byte equality with fixed fence codes and compare affected functions against origin/main.
- [x] Run backend tests, TypeScript, Biome, readability, and attribution checks. Leave changes uncommitted.

The temporary regression test failed at 5,273 lines and passed after extraction. Existing backend coverage
exercises the layout prompt. The permanent test covers the two fences used when seeking remaining evidence.
The independent review checked the original layout error boundary and the origin/main function baselines.
