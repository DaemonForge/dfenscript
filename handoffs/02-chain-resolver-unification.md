# Hand-off 2 — Unify the two chain resolvers

**Effort:** M (phase A) / L (phase B) **Risk:** medium **Phase B depends on:** hand-off 1

## Problem

Expression-chain resolution is implemented twice:

- **Completion/hover path** (works on incomplete cursor text): two steppers,
  `resolveChainSteps` (`graph.ts:2172`) and `resolveChainStepsWithIndexing`
  (`graph.ts:2259`). The former is a **strict subset** of the latter — same walk,
  minus array-indexing support.
- **Diagnostics path** (works on full expression text): `resolveChainReturnType`
  (`graph.ts:2320`), `resolveVariableChainType` (`graph.ts:2425`), plus the text
  helpers `parseChainMembers` (`graph.ts:2093`) and `countIndexingLevels`
  (`graph.ts:1581`).

## Phase A — collapse the two steppers (contained, do this first)

`resolveChainSteps` ⊂ `resolveChainStepsWithIndexing`. Delete the former; route
its callers through the latter by mapping their string arrays to segments:
`calls.map(name => ({ name, isIndexed: false }))`.

**The one behavioral divergence to reconcile:** on `Cast` → `Class`,
`resolveChainSteps` preserves `templateMap` (via a `continue`) while
`resolveChainStepsWithIndexing` resets it. Pick the **preserve** behavior as
canonical, but implement it **without a literal `continue`** — a bare `continue`
in the indexing stepper would skip the `isIndexed` dereference and regress
`.Cast()[0]`. Guard the typedef/genericArgs rebuild block so `Cast` skips it while
still falling through to the `isIndexed` deref.

- Callers of `resolveChainSteps` to update: `graph.ts:2221`, `2264`, `2278`,
  `5969` (verify with a fresh grep — line numbers drift).
- Do **not** fold `resolveMethodCallWithTemplates` in blindly: its extends-clause
  generic-arg handling (its `~1250-1257` block) is not present in the stepper and
  would need explicit preservation + a generic-inheritance test.

**Test before touching:** add completion + type-mismatch tests exercising a
`Cast()` chain and an indexed chain (`x.Cast()[0]`, `arr.Get(i).Field`). Then run
all 303. Net ≈ 45 lines deleted, one drift point removed.

## Phase B — retire the diagnostics-side text resolvers (gated on hand-off 1)

Once the parser emits expression structure (`CallSite`, and ideally chain
segments) from hand-off 1, the diagnostics callers can stop text-parsing.

Why it's gated: those callers resolve the chain **root** via `getVarTypeAtLine`
(line-scoped locals) rather than `resolveVariableType(doc, pos)`, and they consume
full, non-dot-terminated expression text. Unifying requires a forward segment
parser that reproduces the `isCall` / `isIndexed` / indexing-level semantics that
user-visible type-mismatch / return-type / cast diagnostics depend on **exactly**.

Do it **one caller at a time**, each guarded by golden-diffing diagnostics, only
after hand-off 1 lands. Retire `parseChainMembers` and `countIndexingLevels` when
their last caller is migrated.

## Risks

- Phase A: the `Cast` reconciliation is subtle — wrong and you regress
  `.Cast()[0]`. The added completion/type-mismatch tests are the guard.
- Phase B: the diagnostics resolvers back user-visible diagnostics with exact
  ranges; reproduce their semantics precisely, incrementally, with diffing.

## Done when

- Phase A: `resolveChainSteps` deleted, one canonical stepper, Cast + indexing
  chains verified, 303 green.
- Phase B: `resolveChainReturnType` / `resolveVariableChainType` /
  `parseChainMembers` / `countIndexingLevels` gone, diagnostics byte-identical.
