# Hand-off 3 — Targeted removal for `globalSymbolIndex` (the second per-keystroke full scan)

**Effort:** S–M **Risk:** low–medium **Start here** — cheapest, reuses a landed pattern.

## Problem

The review's reverse-index work made `removeIndexEntriesForUri` (`graph.ts`)
touch only the edited file's symbols via a per-URI record, `symbolsByUri` —
O(edited file) instead of O(all workspace symbols) per keystroke.

But its sibling, `updateGlobalSymbolIndex` (`graph.ts:626`), still does the old
**full scan** of `globalSymbolIndex` on every re-parse to drop the URI's old
entries:

```ts
for (const [name, entry] of this.globalSymbolIndex) {
    if (entry.uri === uri) this.globalSymbolIndex.delete(name);
}
```

That's the same O(all-symbols)-per-keystroke cost, left unoptimized only because
`globalSymbolIndex` also holds `VarDecl` (global variable) names, which
`symbolsByUri` does not currently record (`updateAllIndexes` handles ClassDecl /
EnumDecl / FunctionDecl / Typedef, not VarDecl — vars live only in
`globalSymbolIndex`).

> Note: this is the genuinely-valuable half of the deferred "merge
> `updateGlobalSymbolIndex` + `updateAllIndexes`" item. A full method merge is
> **not** needed and adds little; the win is the targeted removal below.

## Goal

Make `updateGlobalSymbolIndex`'s removal targeted via the reverse index,
eliminating the second per-keystroke full scan.

## Plan

1. **Record vars in the reverse index.** Extend the `symbolsByUri` value type with
   `vars: string[]`. Add a `VarDecl` branch to `updateAllIndexes` that pushes the
   var name into `contributed.vars` (vars don't go into the five name-keyed maps —
   this record is purely so `globalSymbolIndex` removal can be targeted).
2. **Targeted removal in `updateGlobalSymbolIndex`.** Replace the full-scan loop
   with: read `symbolsByUri.get(uri)` and, for each recorded name across
   `classes ∪ enums ∪ functions ∪ typedefs ∪ vars`, delete it from
   `globalSymbolIndex` **only if** `globalSymbolIndex.get(name)?.uri === uri`
   (single-entry, last-writer-wins semantics — same as the enum/typedef handling
   in the landed `removeIndexEntriesForUri`). Fall back to the existing full scan
   when no record exists (first index of the URI / defensive).

### Ordering (verify, it's the crux)

`ensure()` calls `updateGlobalSymbolIndex(uri, ast)` **then**
`updateAllIndexes(uri, ast)`. Inside `updateAllIndexes`, `removeIndexEntriesForUri`
deletes `symbolsByUri[uri]` and then `updateAllIndexes` re-sets it with the new
record. So when `updateGlobalSymbolIndex` runs (first), `symbolsByUri[uri]` still
holds the **previous** run's complete record (including vars) — exactly what the
removal needs. Confirm this ordering hasn't changed before relying on it.

## Risks

`globalSymbolIndex` is load-bearing: completions, `getWorkspaceSymbols`, and —
since the review — `checkUnknownSymbols` / `typeExists` all rely on it. A stale
entry surfaces as a **phantom symbol**. The landed reverse-index test only checks
`classIndex`, so it would not catch a `globalSymbolIndex` leak.

## Test strategy (required)

Extend the `index maintenance (reverse-index cleanup)` describe in
`test/features.test.ts`: after re-indexing a file that **drops a global function
and a global var**, assert they no longer appear via a public path —
`analyzer.getWorkspaceSymbols('<name>')` returns empty (and/or a completion query
no longer offers them). Keep the existing class assertions.

## Done when

- `updateGlobalSymbolIndex` no longer full-scans on the per-keystroke path.
- `symbolsByUri` records vars; ordering invariant confirmed.
- New staleness test (global function + var removal) passes; all tests green.
