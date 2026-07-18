# LSP refactor hand-offs

Deferred follow-ups from the LSP review. Each file is a self-contained spec:
context, goal, exact locations, an incremental plan, risks, a test strategy, and
"done" criteria. They are independent — pick up any one on its own.

Baseline when these were written: `server/` typechecks clean, `npm test` = 303
tests passing. The diagnostics checkers assert **exact** diagnostic ranges, so
any change touching offsets must be validated by diffing diagnostics output, not
just by the suite passing.

| # | Hand-off | Effort | Risk | Why it's worth doing |
|---|----------|--------|------|----------------------|
| 1 | [CallSite parser AST](01-callsite-parser-ast.md) | L | med | Deletes ~550 lines of per-keystroke regex re-tokenizing and its false positives |
| 2 | [Chain-resolver unification](02-chain-resolver-unification.md) | M (phase A) / L (phase B) | med | Removes two parallel chain resolvers; phase B gated on #1 |
| 3 | [globalSymbolIndex targeted removal](03-globalsymbolindex-targeted-removal.md) | S–M | low–med | Kills the *second* per-keystroke O(all-symbols) index scan (sibling of one already fixed) |

Start with **#3** — it's the cheapest, lowest-risk, and reuses a pattern already
landed in the codebase. **#1** unlocks the second phase of **#2**.

## Explicitly NOT recommended

- **Extracting the ~3,900-line diagnostics cluster into a separate "provider"
  class.** Pure reorganization: it nets *more* code (a ~25-member facade to hand
  the provider the analyzer's internals), cuts zero CPU, and gains no real
  testability (the provider still needs a fully-populated analyzer). If the only
  goal is navigability, split the diagnostics methods into a `graph.diagnostics.ts`
  partial via TypeScript declaration merging / a mixin — same file-size relief,
  near-zero risk, no new interface. Don't build the provider.

## Intentionally skipped micro-items (not worth a hand-off)

- **`checkTypeCompatibility` pair-memo** — dominated by the `getClassHierarchyOrdered`
  memo that already landed; its only unique gain is skipping a free early-exit.
- **`getHover` double chain-resolve** — hover fires on mouse dwell, not per
  keystroke; the second resolve is negligible.
- **`_sourceUri` / `_containerClassName` / `_containerIsModded` typing** — moving
  these synthetic fields onto `SymbolNodeBase` to drop the `as any` casts is pure
  churn across ~24 sites with no runtime change. Only worth doing if all three are
  done together in one pass while touching that code for another reason.
