# Hand-off 1 — Emit `CallSite` nodes from the parser; retire the regex re-tokenizers

**Effort:** L **Risk:** medium **Prerequisite for:** hand-off 2, phase B

## Problem

The parser (`server/src/analysis/ast/parser.ts`) stops at declaration level. Per
function body it emits only:
- `bodyTypeRefs: TypeNode[]` — static-call targets (`ClassName.` where ClassName
  is PascalCase), **deduped per body** (first occurrence only).
- `bodyIdentifierRefs: BodyIdentifierRef[]` — standalone identifiers **not**
  preceded by `.` and **not** followed by `(`, also **deduped per body**.

Neither captures call sites, member accesses, or every occurrence. So the
diagnostics checkers re-derive call structure from **raw text with regex** on the
per-keystroke path:

- `checkFunctionCallArgs` (`graph.ts:6365`, ~350 lines) — regex-matches calls,
  then uses brittle heuristics to decide decl-vs-call (`/(?:void|int|float…)\s+$/`
  look-behind, backward `[` walks, `endsWith('new')`). These guards are the top
  false-positive source.
- `checkTypeMismatches` (`graph.ts:5378`, ~200 lines) — same shape.
- `parseCallArguments` (`graph.ts:5954`) — manually splits argument text on
  top-level commas (handles nested parens/brackets/strings/templates by hand).

Cost: O(fileLength) regex passes on every keystroke, plus a maintenance maze.

## Goal

Have the parser emit a minimal, **complete** (non-deduped) `CallSite[]` for each
function body, and migrate the two checkers to consume it — deleting the
decl-vs-call heuristics and `parseCallArguments`.

```ts
interface CallSite {
  calleeName: string;
  calleeStart: Position;      // start of the callee identifier
  calleeEnd: Position;
  argRanges: { start: number; end: number }[]; // char offsets of each top-level arg
  isDeclaration: boolean;     // true for `Type name(...)`-style decls the parser already knows aren't calls
}
```

Add `callSites: CallSite[]` to `FunctionDeclNode` (parser.ts interface ~173).

## Where to emit it

The body loop already tracks `parenDepth` (parser.ts:702) and walks tokens with
`prevPrev`/`prev`/`t`. When `prev` is an identifier and `t.value === '('` at the
statement level, record a `CallSite`: `calleeName = prev.value`, positions from
`prev.start/end`, and `argRanges` by scanning to the matching `)` and splitting on
commas at the call's paren depth. `isDeclaration` is derivable from the same
context the parser already has (a preceding type token / modifier run).

Keep the emission O(n) — it must not regress the hot parse path.

## Plan (incremental — one checker at a time)

1. Add the `CallSite` interface + `callSites` field + emission in the body loop.
   Add **parser unit tests** for tricky inputs: nested calls `f(g(x), y)`, string
   args with commas `f("a,b", c)`, `new X()`, array args `f({1,2})`, chained
   `a.b().c()`. Assert `calleeName`, `argRanges`, `isDeclaration`.
2. Migrate `checkFunctionCallArgs` to iterate `func.callSites` instead of its
   regex call-detection. **Diff diagnostics output on a corpus** — ranges must be
   byte-for-byte identical (the 303 tests assert exact ranges). Commit only when
   the diff is empty (or the deltas are verified improvements).
3. Migrate `checkTypeMismatches` the same way.
4. Delete `parseCallArguments` once no caller remains.

## Do NOT touch

`parseExpressionChainBackward`, `parseChainMembers`, `resolveChainReturnType`
(the completion/hover path). They run on **incomplete cursor text** where the
parser has no `CallSite`. Retiring those is hand-off 2, phase B.

## Risks

- **Exact ranges.** The parser-derived offsets must reproduce current highlight
  ranges exactly. Golden-diff before every commit.
- **Hot path.** Emission runs on every keystroke parse — keep it O(n), no
  backtracking.
- **`isDeclaration` correctness.** Getting this wrong flips real diagnostics;
  cover it heavily in the parser unit tests.

## Done when

- `checkFunctionCallArgs` and `checkTypeMismatches` no longer regex-scan for calls.
- `parseCallArguments` is deleted.
- Parser emits `callSites`; unit tests cover the tricky cases.
- Diagnostics are byte-identical on the corpus; `npm test` green.
