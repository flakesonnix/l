# `.lnix` aggregate values: extending Stage 1 compile-time folding

> **Status: DESIGN ONLY.** Nothing in this document is implemented. No code was
> changed and no tests were run while writing it. All `file:line` references are
> to the tree as read for this design (`bootstrap/stage1/{values,records,scalar,
> strings,symbols,compiler,types,aliases}.l`,
> `bootstrap/stage1/provisional/expressions.l`, `bootstrap/stage1/{compiler_main,
> project_main}.l`, `bootstrap/stage0/main.c`, `docs/MODES.md`,
> `docs/BYTECODE.md`, `tests/stage1-compiler.mjs`).
> The ordered implementation steps in §12 are written to be picked up directly.

## 1. Goal and non-goals

**Goal.** Let module-level `let` bindings in the Stage 1 (L-written) compiler
fold, at compile time, to aggregate values — nominal records, homogeneous
lists, and strings — so a pure configuration file (`.lnix`) can be *evaluated
by the compiler* and its exported bindings emitted as data. This is the
`values.l` extension only; it does not add aggregate runtime values to `.l`
programs.

**Non-goals (explicit fences, see §10–§11).**

- No bytecode changes: no new opcodes, no list type ID in `.lbc`, no VM work.
- No aggregate materialization in `.l` function bodies (list lowering is
  blocked on a bytecode extension; record lowering is a later step).
- No enabling of `l check|run|compile f.lnix` in the Stage 0 C binary in this
  slice (its mode gate and its separate C frontend are a separate workstream).
- No calls, functions-as-values, or host/I/O effects inside folded values.
  Purity holds *by construction*: `check` rejects `Call`/`Function`/etc. today
  (`bootstrap/stage1/values.l:169-170`) and this design keeps that.

## 2. Current state (verified by reading)

### 2.1 `values.l` — scalar-only folding

- Per-value parallel arrays indexed by module-value ID
  (`bootstrap/stage1/values.l:17-24`): `bodies`, `annotations`, `types`,
  `checking`/`checked`, `states` (0 unevaluated / 1 visiting / 2 folded),
  `folded[]` — **one `int` per value**. `max_values = symbols::max_values`
  = 1024 (`bootstrap/stage1/symbols.l:16`).
- Per-node arrays indexed by expression-node ID
  (`bootstrap/stage1/values.l:29-34`): `references`, `local_values`,
  `local_types`, `locals` (`local_count`, `scope_start`).
- `reset()` clears counters; `begin_file()` records `first = used` so folded
  results and inferred types of earlier files' values survive AST replay of
  later files (`bootstrap/stage1/values.l:36-40`). Only `types`/`folded`
  (and now, in this design, cells) may be read for IDs `< first`.
- `annotation()` (`bootstrap/stage1/values.l:77-89`) accepts only
  `Int|Bool|Byte|String` via `aliases::annotation`: a `Named` type shadowed by
  a local is `RecordType`; anything resolving to a record ID is `Unsupported`.
- `check(id, depth)` (`bootstrap/stage1/values.l:91-171`), `max_depth = 96`
  (`:12`): handles `Integer` (bare `-2147483648` is `Type`, `:96`), `Bool`,
  `Text → String`, `Name` (local → `local_types`; module → `symbols::resolve`
  must be `Value` else `Constant`, then `type_of`), `Field`/`Index` **only on
  strings** (`.length → Int` via `strings::check_property`, `[int] → Byte`),
  `Convert`, `Unary`, `Binary` (via `scalar::binary`), `If` (both arms checked,
  exact type equality), `Let` (sequential bindings; per-binding annotation
  compared to the inferred type). Everything else → `Constant` error. `List`,
  `Record`, `NamedRecord`, `Struct` all fall through to that error today.
- `evaluate(id, depth)` (`bootstrap/stage1/values.l:217-280`) returns one
  `int`: text → interned string-pool handle (`strings::literal`, `:223`),
  `Name` local → `local_values`, module → `fold()` (`:227`),
  `Field`/`Index` string-only, `Convert` (byte-range check), `Unary`
  (incl. `min_literal`), `Binary` (short-circuit `&&`/`||`, overflow-checked
  `binary()` at `:177-206`), `If` (condition then **one** arm), `Let`.
- `fold(id, at)` (`bootstrap/stage1/values.l:208-215`) memoizes per value:
  `states[id]==1` → `Cycle` at the referencing `Name` node; only successes are
  cached (`states=2`).
- `type_of(id, depth, at)` (`bootstrap/stage1/values.l:54-67`) is the second,
  independent cycle guard: `checking[id]` during type inference → `Cycle`.
  It saves/restores `scope_start` so a module value never captures the
  referrer's lexical bindings.
- `analyze()` (`bootstrap/stage1/values.l:282-294`) runs three passes over the
  current file's values: install annotations → `type_of`/`check` each body →
  `fold` each. Public accessors today: `type_at(id)`, `value_at(id) → int`
  (`:296-297`).
- Public scalar results are consumed by lowering as
  `constant(values::value_at(v), values::type_at(v), node)`
  (`bootstrap/stage1/compiler.l:236`), i.e. a single `Constant` instruction
  whose operand `a` is the scalar bits or string-pool index.

### 2.2 `records.l` — nominal scalar-field records only

- Parallel arrays (`bootstrap/stage1/records.l:16-28`):
  `record_offsets/lengths/exported/definitions`, `field_starts[count+1]`,
  flat `field_offsets/lengths/types`. `first_type = 5` (`:12`),
  `max_records = 256` (`symbols.l:15`), `max_fields = 64` (`records.l:14`),
  `field_capacity = 16384`.
- `declare()` (`:74-97`) registers the type symbol, then stores the qualified
  name (`module::Name`) bytes.
- `resolve_file()` (`:99-126`): empty record → `EmptyRecord`; duplicate field
  → `Duplicate`; **field type must be scalar** (`Int|Bool|Byte|String`, else
  `Unsupported`, `:111-117`). No nested record/list fields.
- Accessors used by others: `is_record(type)` (`type >= 5 && type-5 < count`,
  `:33`), `find_field(type, nameNode) → index` (linear bytewise match, rejects
  `RecordField`, `:52-60`), `field_count(type)`, `field_type(type, field)`,
  `field_length/field_byte`, `name_length/name_byte` (**0-based record
  index**, `:35-36`). There is no pub record-index accessor; `first_type` is
  private — the driver will need one (§12, step 2).

### 2.3 Provisional AST shapes the design must handle

From `bootstrap/stage1/provisional/expressions.l` (the parser `values.l`,
`compiler.l` and `units.l` actually use; the non-provisional
`bootstrap/stage1/expressions.l`/`bindings.l` parsers are syntax drivers only
and are **not** wired to `values.l`):

| Node | Encoding (verified) |
| --- | --- |
| `kind::List` (24) | `left` = first element or `-1`, chain via `next`; trailing comma allowed (`arguments(..., true)`, `:438-444`, `:247-263`) |
| `kind::Record` (17) | **anonymous** literal: `left` = `Binding` chain from `binding_list` (`:430-436`, `:398-417`); each binding: name is the node itself (`start`/`length`), `left` = value, `right` = optional annotation |
| `kind::NamedRecord` (35) | `Name { ...; }` constructor: `left` = type name chain, `right` = first initializer; initializers are `Assign` nodes (`left` = field `Name`, `right` = value). Legacy comma/positional form is `kind::Struct` (9) (`:635-668`) |
| `kind::Field` (10) | the node *is* the field-name token; `left` = receiver, `right = -1` (`:678-681`) |
| `kind::Index` (11) | `left` = receiver, `right` = index expr (`:682-685`) |
| `type_kind::List` (10) | written type `[T]`: `left` = element type node (`:371-382`) |
| `type_kind::Record` (9) | written type `{ f: T; ... }`: `left` = first `TypeField` node (`left` = field type, name = node token, `next` chain) (`:344-369`) |

`compiler.l` already lowers `NamedRecord` at runtime
(`compile_record`, `bootstrap/stage1/compiler.l:292-324`): resolve the type
name (`types::named`, rejecting a local shadow as `RecordType`), reserve a
contiguous argument vector of `field_count` slots *before* evaluating fields,
evaluate initializers in written order into layout slots, `Duplicate` on a
filled slot, `MissingField` afterwards, emit `RecordMake`. The folding design
mirrors this shape in `check`/`evaluate` (§6).

### 2.4 `.lnix` today

- Stage 0 CLI: `{"nix", ".lnix", ..., 0}` — no verb accepted
  (`bootstrap/stage0/main.c:25`); every verb exits 65
  (`docs/MODES.md:48`). The Stage 0 C frontend has its own Nix-call parsing
  mode (`nix_calls`, `bootstrap/stage0/parser.c`) — a *separate* implementation
  from Stage 1 `values.l`; parity between them is out of scope here.
- Stage 1 drivers are stdin→stdout `.lbc` programs run by the Stage 0 VM:
  `compiler_main.l` (single file, `compile()` → bytecode) and
  `project_main.l` (multi-module via the `project.l` host transport, messages
  0–5, `bootstrap/stage1/project.l:46-58`). Neither handles `.lnix`.

## 3. Value representation — decision: tagged arena cells in parallel arrays

### 3.1 Decision

**Adopt a tagged, append-only arena of cells inside `values.l`, stored as
parallel arrays** (the idiom every Stage 1 module already uses:
`values.l:17-34`, `records.l:21-28`, `strings.l:13-19`). Rejected alternatives:

- *Pack tag+payload into the existing `folded[]` int* — impossible: `int`
  constants need all 32 bits (`min_int`/`max_int`, `values.l:13-14`), and
  `compiler.l:236` consumes `value_at()` as raw scalar bits.
- *One `int` handle per aggregate with children kept in ASTs* — ASTs are
  replayed/discarded per file (`begin_file`, `values.l:27-28` comment), so
  cross-module aggregates would dangle.
- *VM records/structs as the compile-time representation* — the compiler
  itself runs as a VM program with a 256-function budget
  (`bootstrap/stage1/units.l:1-2`); there is no per-cell struct array type,
  and nested/aggregate fields are not representable in bytecode anyway
  (`docs/BYTECODE.md:38`: struct fields are scalar type-ID pairs).

### 3.2 Layout

```text
// in values.l, beside folded[]:
const int max_cells  = 8192;
const int max_items  = 16384;

static int cell_tags[max_cells];     // type ID of the cell (see below)
static int cell_payloads[max_cells]; // scalar bits | string pool handle | 0
static int cell_firsts[max_cells];   // start in cell_items, or -1 (scalars)
static int cell_lens[max_cells];     // child count (0 scalars, >0 aggregates)
static int cell_items[max_items];    // child handles, layout order
static int cell_used = 0;
static int items_used = 0;
```

- **Cell tag = type ID.** Scalars use the existing IDs `Int=1`, `Bool=2`,
  `Byte=517`, `String=518` (`bootstrap/stage1/scalar.l:7-11`); records use
  `5+n` (`records.l:12`); lists use the new synthetic IDs `>= 519` (§4).
  One test therefore classifies a cell: scalar iff tag ∈ {1,2,517,518},
  record iff `records::is_record(tag)`, list iff `is_list(tag)`.
- `folded[id]` changes meaning from "raw value" to "**cell handle**".
  `states[]` still gates validity; handles are `>= 0`, `-1` is the
  null/error sentinel (AST convention already used throughout).
- **Sharing, no copying.** `Name` evaluation returns the stored handle
  (`local_values[...]` / `fold(...)`); `Field`/`Index` on an aggregate return
  the child handle directly. Values are immutable, so DAG sharing is safe and
  is what keeps `let a=[...]; [a,a]` linear in cells. (Equality/serialization
  must still budget repeated visits — §7, §9.)
- **Acyclicity invariant.** A container cell is allocated *after* its children
  are evaluated (children items are reserved first, §6), so every child
  handle `<` its container handle. Together with the cycle guards (§7) this
  makes cell cycles unrepresentable; implementers must preserve this order.
- **Persistence.** `reset()` zeroes `cell_used`/`items_used`; `begin_file()`
  must **not** — cells (like `strings` pool entries, `strings.l:1-2`) survive
  per-file AST replay within one compilation, project-wide.

### 3.3 New public API on `values.l` (additive; existing API kept)

| Function | Meaning |
| --- | --- |
| `pub int handle_at(int id)` | root cell handle of module value `id` (`folded[id]`) |
| `pub int value_at(int id)` | **compat shim**: `cell_payloads[folded[id]]`; valid only for scalar tags (existing `compiler.l:236` caller; §10 fence guarantees it is never reached for aggregates) |
| `pub int tag_at(int handle)` | cell type ID |
| `pub int payload_at(int handle)` | scalar bits / string pool handle |
| `pub int length_at(int handle)` | aggregate child count (0 for scalars) |
| `pub int child_at(int handle, int i)` | `cell_items[cell_firsts[handle] + i]` |
| `pub bool is_list(int type)` / `pub int list_elem(int type)` | (§4) |
| `pub int exported_count()`, `pub int exported_at(int i)` | value IDs declared `pub`, in declaration order (filled in `declare()`, which already receives the flag, `values.l:42-44`) |
| `pub int symbol_at(int id)` | symbol ID stored at `declare()` time — needed by the driver to print names and filter by owner module (§11). Store `static int value_symbols[max_values]` in `declare` (it currently discards `symbols::declare`'s return). |

Internal helpers: `cell_new(type, payload, at)`,
`scalar_cell(type, payload, at)`, reserve-items helper mirroring
`compiler.l:301-304`:

```text
// reserve before evaluating children (contiguous slot pattern,
// compile_record compiler.l:302-304); items_used only grows —
// compilation aborts on first diagnostic, so no rollback is needed.
int reserve_items(int count, expressions::Node at) {
    if (count > max_items - items_used) { diag::reject(diag::Error::Limit, at); return -1; }
    int start = items_used; items_used += count; return start;
}
```

`cell_new` rejects `Error::Limit` at the node when `cell_used == max_cells`.
On any diagnostic `evaluate` returns the dummy `0`/−1 exactly as today;
**every caller must check `diag::ok()` before dereferencing a handle**
(existing code already follows this pattern, e.g. `values.l:258-259`; the one
place that does not — `If` at `:266-270` — is safe only because `evaluate`
no-ops once a diagnostic is set, `:218`; preserve that invariant when touching
these sites, and do not store an unchecked handle into `cell_items`).

## 4. Type identity: lists (and later anonymous records)

Type IDs in play today: `0 Void, 1 Int` (`scalar.l:7-8`), enums `261+n`,
`Byte 517`, `String 518` (`docs/BYTECODE.md:46-47`), records `5+n`
(`records.l:12`), placeholders 3/4 invalid in artifacts. **`519` is the first
free ID.** List types are compiler-internal only (fold-only; §10 fence keeps
them out of bytecode), so:

- **List interner lives in `records.l`** (the aggregate-type table; avoids an
  import cycle `values` ↔ `records` — `records` already imports `aliases`,
  `records.l:8`, and `values` will newly import `records`):

```text
const int first_list_type = 519;
const int max_lists = 256;
static int list_elems[max_lists];   // index → element type ID
static int list_count = 0;
pub bool is_list(int type) { return type >= first_list_type
                                  && type - first_list_type < list_count; }
pub int list_elem(int type) { return list_elems[type - first_list_type]; }
pub int intern_list(int elem, expressions::Node at); // linear scan, Limit if full
```

  Interning makes `[int] = [int]`, `[[int]]` a distinct ID whose element is
  `[int]`, etc. `list_count` resets in `records::reset()` only (project-wide
  persistence, like `types[]`).
- **Where annotation resolution happens.** `values::annotation(id)` (extended
  per §5) dispatches *before* delegating to `aliases::annotation`:
  `Type/List` → `intern_list(annotation(left))` recursively;
  `Named`/scalar → existing `aliases::annotation` path, accepting the result
  if scalar **or** `records::is_record(result)` (today it rejects records,
  `values.l:85-88`); `Type/Record` (anonymous written type) → step 3 only
  (§12), via a `records::intern_anonymous(...)`. `Function`/`Void`/`Auto`
  stay `Unsupported`.
- **Known gap, kept:** `type L = [int];` (alias *to* a list) still fails —
  `aliases::resolve_file` delegates non-`Named` targets to
  `scalar::annotation`, which rejects `List` (`aliases.l:47-50`,
  `scalar.l:13-23`). Direct annotations (`let x: [int] = ...`) work in this
  slice; alias-to-list is §13 follow-up (would require the interner to be
  reachable from `aliases.l` without a cycle).
- Synthetic IDs `>= 519` must never be emitted into bytecode (verifier knows
  types only up to 518, `docs/BYTECODE.md:46-47`). §10 is the fence; add a
  comment at `first_list_type` saying so.

## 5. `check()` changes, per node kind

`check` keeps its signature `(id, depth) → typeID`, its `max_depth` guard, and
its `references[]` side-channel. Two new uses of `references[nodeId]` (the
array is per-node-kind scratch, as with `Name` today): for a `Field` node it
stores the **field index**; for a `NamedRecord` initializer node it stores the
**layout field index**. `evaluate` (§6) relies on `analyze()` having run the
check pass first (`values.l:287-293`) — already true.

| Kind | Change |
| --- | --- |
| `Integer`, `Bool`, `Text` | unchanged (`Text → String`) |
| `Name` | unchanged logic; may now *return* an aggregate type ID (from `local_types` or `type_of`) |
| `Field` | dispatch on receiver type: **record** → `records::find_field(tagType, node)` (rejects `RecordField`; node is the field token, same call as `compiler.l:346`), store index in `references[id]`, return `records::field_type(type, idx)`. **String** → existing `.length` path. **List** → `.length` only (reuse `strings::check_property(node)` — it byte-compares against `"length"` and rejects `StringProperty`, `strings.l:69-78`; no new import needed), return `Int`. Precedence: a record receiver always means field access, even for a field literally named `length`. Other receivers → `Type` |
| `Index` | receiver **String** → existing (`Int` index, result `Byte`). Receiver **list** → index must check `Int`, result `list_elem(type)`. Receiver record/other → `Type` |
| `NamedRecord` | new (mirror `compile_record` `compiler.l:292-324`, type-only): (1) type-name node shadowed by a local → `RecordType` (mirror `compiler.l:294-297`); obtain type via `types::named(node.left)` (`types.l:11-24`; `values.l` gains `import l.compiler.types as types` — no cycle: `types` imports `records/aliases/symbols/scalar/diag`, not `values`). (2) walk `node.right` chain: `idx = records::find_field(type, initializer.left)`; duplicate → `Duplicate` tracked by a seen-table indexed by layout field — reuse `references[initializerId] = idx` plus a check `references[initId]`-style slot per initializer is *not* enough to detect a second initializer hitting the filled slot, so keep a small local `bool seen[64]`... recursion depth: `check` recurses, so a stack local is fine in the VM but the checker runs under the VM call budget — a 64-bool local array per frame is acceptable; alternatively store `references[initializerId]=idx` and, for duplicate detection, compare `idx` against all previously walked initializers' stored indices (fields ≤ 64, initializers ≤ node budget — O(n²) worst 64², fine). Prefer the walk-compare: no new scratch state. (3) `check(init.right) == records::field_type(type, idx)` else `Type` at the initializer. (4) initializer count ≠ `records::field_count(type)` → `MissingField` at the type-name node (mirror `compiler.l:319`). Return the record type ID |
| `List` | new: `left == -1` (empty list) → `Type` at node in this slice (§13: no expected-type threading exists in `check`'s signature; annotation is compared *after* `check` returns, `values.l:159-161`, `:291`). Else check each element via `next` chain; all must have identical type ID, else `Type` at the mismatching element; return `intern_list(elemType, node)`. Heterogeneity (`[1, "x"]`) and `[1, true]` rejected |
| `Record` (anonymous) | **step 3** (§12): walk `Binding` chain like `Let` (`values.l:154-168`): per binding, `check(left)`; if `right != -1`, `annotation(right)` must equal it else `Type`; duplicate field names (bytewise via `symbols::matches(a.start, b.start, a.length)`, `symbols.l:44-49`) → `Duplicate`; empty → `EmptyRecord`. Canonicalize by sorting binding IDs by field-name bytes (insertion sort, ≤64… bounded by node chain; scratch `static int sort_buf[max]` in `records::intern_anonymous`), then intern the shape (§4 step-3 note) and return its type ID. In steps 1–2 this kind → `Constant` as today |
| `Convert`, `Unary` | unchanged — `scalar::conversion/unary` return `Void` for aggregates (`scalar.l:25-35`), so `int([1])`, `-[1]`, `![...]` → `Type` |
| `Binary` | values-local dispatch before delegating: `Equal`/`NotEqual` with `left == right != Void` (any type incl. aggregates) → `Bool`; all other ops delegate to `scalar::binary(op,left,right)` unchanged (ordering/arithmetic `Int`-only, `&&`/`||` `Bool`-only, `scalar.l:37-50`). Note: no string `+` concatenation in this slice (would need a dynamic string-intern API in `strings.l`; §13) |
| `If` | unchanged logic works: both arms checked, `yes != no` (type-ID compare) → `Type` (`values.l:146-153`). Aggregate arms compare by nominal/list type ID |
| `Let` | unchanged logic; `local_types[item]` now may hold aggregate IDs; binding annotations go through the extended `annotation()` (§4) so `let xs: [int] = [...]` type-checks |
| everything else (`Call`, `Function`, `Struct`, `Assign`, `Postfix`, statements) | unchanged → `Constant` |

Also extend `annotation()` per §4 (accept record IDs; `Type/List` →
`intern_list`). The existing local-shadow guard (`values.l:79-82`) stays first.

## 6. `evaluate()` / `fold()` changes, per node kind

`evaluate` now returns a **cell handle**. `fold()` is unchanged except
`folded[id]` now stores a handle (states/cycle logic identical,
`values.l:208-215`). Scalar leaves allocate: `Integer → scalar_cell(Int,
0 - node.value)`, `Bool → scalar_cell(Bool, node.value)`,
`Text → scalar_cell(String, strings::literal(id))` (pool interning unchanged;
`strings::collect()` still runs before `values::analyze()`,
`compiler.l:946-948`). `Name`: local → `local_values[..]` (now a handle),
module → `fold(...)` — code shape unchanged. Every other kind:

| Kind | Change |
| --- | --- |
| `Field` | receiver handle `h`. Record tag → return `child_at(h, references[id])` (**no allocation**, sharing). String tag + `.length` → `scalar_cell(Int, strings::length(payload_at(h)))`. List tag + `.length` → `scalar_cell(Int, length_at(h))`. (Check pass guaranteed the property/field validity; bounds/property errors cannot occur here) |
| `Index` | String → existing bounds check (`StringBounds`, `values.l:236`) then `scalar_cell(Byte, strings::byte_at(...))`. List → evaluate index, `payload_at` must be in `[0, length_at(h))` else reject **`Error::IndexBounds`** (new diagnostic, appended at the end of the enum in `diagnostics.l:6-10` + message — append-only so existing ordinals/messages are untouched); return `child_at(h, i)` |
| `NamedRecord` | `type = types::named(node.left)` (already validated); `count = records::field_count(type)`; `start = reserve_items(count, node)`; walk initializers **in written order** (matching Stage 0 record semantics, `bootstrap/stage1/README.md:54`): `cell_items[start + references[initId]] = evaluate(init.right)` with `diag::ok()` guard per element; finally `cell_new(type, 0, first=start, len=count)` — allocated last (§3.2 invariant) |
| `List` | count elements by walking `next` first (AST is available), `reserve_items(count)`, evaluate left-to-right into `cell_items[start+i]`; element type = `tag_at(cell_items[start])` (check guaranteed homogeneity and non-emptiness); `cell_new(intern_list(elemType, node), 0, first=start, len=count)` |
| `Record` (anon) | step 3: same reserve/evaluate pattern over the `Binding` chain, children stored in **canonical sorted order** (same sort as check), type = interned shape from §5 |
| `Convert` | payload of operand; existing `Byte` range check on the payload (`values.l:242-245`); `scalar_cell(resultType, payload)`. Result type from `scalar::conversion(op, tag_at(h))` |
| `Unary` | payload ops as today (`Bang`, `Plus`, `Minus` incl. `min_int` overflow, `min_literal` shortcut returns `scalar_cell(Int, min_int)` without evaluating the operand) |
| `Binary` | evaluate left handle; preserve short-circuit: `And` with payload 0 → `scalar_cell(Bool,0)`, `Or` with payload 1 → `scalar_cell(Bool,1)` **without evaluating right** (`values.l:260-262` semantics). `Equal`/`NotEqual`: if either tag is aggregate (or both strings — payload equality also works, keep one path) → `scalar_cell(Bool, cell_equal(l, r, node) ? 1 : 0)` / negated. Else existing `binary(node, payloadL, payloadR)` (overflow/div-zero logic untouched) wrapped in `scalar_cell(resultTypeOf(op,tags), …)` — simplest: result type is `Bool` for comparisons/logic, `Int` for arithmetic (all guaranteed by check) |
| `If` | condition payload `== 1` → evaluate `branches.left`, else `branches.right` (only the taken arm allocates cells — same laziness as today, `values.l:266-271`) |
| `Let` | `local_values[item] = evaluate(binding.left)` handles, sequential, unchanged guards (`values.l:272-277`) |
| default | `Internal` as today (`:278-279`) unreachable after check |

`cell_equal(a, b, at)` (new, values-local):
tags must be equal (nominal record identity and list element type are encoded
in the tag); scalars compare `cell_payloads`; aggregates require
`cell_lens` equal and pairwise-equal children in order. Recursion depth is
bounded by `max_depth` bookkeeping — pass `depth+1` like other recursion —
**plus a shared visit budget** (`static int equal_budget` reset at each
top-level `Binary` evaluation, e.g. `max_visits = 65536`; decrement per cell
pair, reject `Limit` when exhausted). The budget exists because DAG sharing
makes naive structural equality exponential on inputs like
`let a=[x,x]; let b=[a,a]; …` (§7).

## 7. Cycle detection

Three existing layers, all retained unchanged; aggregates add no new layer:

1. **Type inference** — `type_of` + `checking[]` (`values.l:54-67`): an
   *unannotated* cycle (`let a = [b]; let b = [a];`) is caught in `check` when
   `Name` resolution re-enters `type_of` → `Cycle` at the referencing node.
2. **Folding** — `states[]` 1/2 in `fold` (`values.l:208-215`): an
   *annotated* self-reference bypasses layer 1 (annotation pass pre-installs
   `types[id]`, `values.l:284-286`, and `type_of` shortcuts on non-`Void`,
   `:55`), so `let x: Node = Node { next = x; };` is caught here when
   `evaluate(Name x)` → `fold(x)` sees `states[x]==1` → `Cycle`.
3. **Type-alias DFS** — `aliases.l:32-80` (`visiting = -1`): unchanged; list /
   anonymous annotations are syntactic and finite (parser depth 48), so they
   introduce no type-level cycles. Recursive *record* types via named fields
   (`record { next: Node; }`) resolve by symbol, not by expansion — no cycle
   issue (but see the field-extension fence in §8/§10).

Semantics to preserve and test:

- **Dead-branch self-reference stays legal** (existing test:
  `let ready: bool = if true then true else ready;`,
  `tests/stage1-compiler.mjs:117-121`): check passes via layer-2 shortcut,
  evaluate only takes the live arm. Aggregate analogue
  `let xs: [int] = if true then [1] else xs;` must fold to `[1]`.
- **`let`-bound self-reference is impossible**: bindings enter `locals` only
  *after* their initializer is checked/evaluated (`values.l:162-163`,
  `:273-275`), so `let x = [x]; in …` resolves `x` outward or fails `Name`.
- **Cross-module cycles** cannot arise: `compile_project` compiles in
  dependency order and `project.l` rejects import cycles before any file is
  analyzed (`compiler.l:972-982`, `project.l:128-161`). An imported aggregate
  arrives already folded (`states==2`, handle shared).
- **Cell cycles are unrepresentable** by the allocate-parent-last invariant
  (§3.2) plus layers 1–2; `cell_equal`/serializer still carry depth+visit
  budgets because *sharing* (not cycles) can blow up traversal (§6, §9).

## 8. `records.l` changes needed

Ordered (see §12 steps):

1. **Step 2 — list interner** (§4) + pub `record_index(type)` accessor
   (driver needs 0-based indices for `name_length`/`field_byte`, §2.2).
2. **Step 3a — anonymous shapes:** `pub int intern_anonymous(int chain, int tag, expressions::Node at)` appends to the existing record tables with `definitions[count] = -1`, `exported[count] = false`, zero-length name, fields appended in canonical (sorted) order with resolved types. It must only be called during the values phase (after `records::resolve_file()` for the file, `compiler.l:934` before `:948`), never inside `resolve_file` itself — `field_starts` bookkeeping in `resolve_file` (`records.l:103-125`) assumes it owns appends while it runs. Guard the `resolve_file` loop with `if (definitions[index] != -1)` so stale `-1` entries from earlier files in a project compile are skipped on later files' `begin_file` windows… (later files set `first = count` at their `begin_file`, `records.l:31`, so the loop never revisits them; the guard is belt-and-braces for same-file re-entry — state it, implementers verify).
3. **Step 3b — aggregate field types in named records:** replace the
   scalar-only acceptance in `resolve_file` (`records.l:111-117`) with a
   records-local recursive resolver: `Named`/scalar → `aliases::annotation`;
   `Type/List` → `intern_list(resolve(left))`; `Type/Record` → step-3a
   interning (which moves the "only during values phase" restriction — resolve
   this ordering explicitly when implementing 3b: either intern shapes during
   `resolve_file` too, with the append bookkeeping made re-entrant, or defer
   anon-typed fields). Depth-guard recursion at 48 (parser `max_depth`).
   Recursive named fields (`next: Node`) already resolve by ID.
   **Fence:** records with aggregate fields must not reach `.l` bytecode
   emission (bytecode struct fields are scalar, `docs/BYTECODE.md:38`) —
   enforced in `compiler.l` per §10, plus a new records accessor
   `pub bool has_aggregate_field(int type)`.

## 9. Limits

Existing limits all still apply (`symbols::max_values=1024`,
`expressions::max_nodes=2048`/file, parser depth 48, `values` depth 96,
`records` 256 types / 64 fields, `strings` 1024 entries / 65535 bytes,
source 65535 bytes/file). New/changed:

| Limit | Value | Enforcement |
| --- | --- | --- |
| `max_cells` | 8192 | `cell_new` → `Limit` at node |
| `max_items` | 16384 | `reserve_items` → `Limit` at node |
| `max_lists` | 256 | `intern_list` → `Limit` at type node |
| per-list length | bounded by `max_items` + node budget (no separate cap) | — |
| aggregate nesting depth | existing `max_depth = 96` threaded through `check`/`evaluate` `depth+1` per level (same counter as scalars) | `Limit` |
| `cell_equal` visits | 65536 per top-level comparison | `Limit` at `Binary` node |
| serializer visits (driver) | 65536, depth 96 | driver-local counters → error exit 65 (§11) |
| anonymous shapes | share the 256-record budget (appended to record tables) | `Limit` (step 3) |

Sizing rationale: one cell per *evaluated* node (literals included);
a file has ≤2048 nodes, so 8192 cells ≈ 4 files' worth of literals plus
project-shared roots — deliberately finite and loud (`Limit`) rather than
silent truncation. Static cost is two int arrays of 8192+16384, in line with
existing tables (`field_capacity` 16384, `compiler.l` register/argument arenas).

## 10. `.l` lowering fence (behavior preservation)

Aggregate folding must **not** change existing `.l` program behavior:

- `compiler.l:236` (`lower_name`) would happily emit `Constant` with
  `value_at()` = payload `0` for a record/list. Add a guard there (and in
  `compile_record`'s field-type comparison path `compiler.l:315`):
  if `values::type_at(v)` is a record/list type **or**
  `records::has_aggregate_field(type)`, reject `Unsupported` at the `Name`/
  annotation node. Message: the existing `Unsupported` text
  (`diagnostics.l:43`). This keeps the current deferred-behavior test
  essentially intact but with a new message — `tests/stage1-compiler.mjs:284`
  (`'record module bindings deferred'` … `'unsupported form in a constant
  initializer'`) must be updated to the lowering message in step 2.
- Function-signature annotations are untouched: `types::annotation` →
  `aliases::annotation` still rejects `[T]` / anonymous-record types in
  signatures (`types.l:26-32`, `aliases.l:82-94`). List-typed values simply
  cannot be declared in `.l` signatures in this slice.
- Dead (unused) aggregate module values in `.l` files still fold (and can
  still error, e.g. overflow) during `analyze()` — consistent with scalar
  dead constants today (`values.l:293` folds all values).

Future (not this slice): materialize folded *records with scalar fields* at
use sites via the existing `RecordMake` path (`compiler.l:322`) by emitting
`Constant` children into the argument vector; lists additionally need a
bytecode list type + make opcode + verifier support — a bytecode revision,
out of scope.

## 11. CLI / driver hooks

Staging, in order. Steps A–B are this design; C is explicitly later.

**A. Compiler entry points (`compiler.l`).** Add `static bool config_mode`
(reset in `reset()`, `compiler.l:890-903`) and:

- `pub int compile_config()` and `pub int compile_config_project(int modules)`:
  set `config_mode = true`, then run the *existing* pipeline
  (`compile_file()` path). In `compile_file`, gate two things on the flag:
  skip the `Entry` rejection (`compiler.l:942-945` — a config file has no
  `main`) and skip the `compile_body` loop (`compiler.l:950-953` — bodies are
  never lowered or executed; this is the purity argument of §1).
  `finish()` returns `0` in config mode. Signature resolution still runs
  (harmless; a stray function declaration is signature-checked but its body
  is never evaluated — note as a limitation).
- Re-export nothing: drivers import `l.compiler.values`, `l.compiler.records`,
  `l.compiler.strings`, `l.compiler.symbols` directly, as `compiler_main.l:5-8`
  already imports its submodules.

**B. New driver `bootstrap/stage1/lnix_main.l`** (module
`l.compiler.lnix_main`), cloned from `compiler_main.l`'s skeleton
(stdin read loop `compiler_main.l:123-132`, `report_error` `:113-121`):
read all of stdin (65535-byte cap), `compiler::compile_config()`, on failure
print `compiler:<line>:<col>: error: <msg>` to stderr and exit 65; on success
serialize each exported root (§3.3 `exported_at`/`symbol_at`, filtered to the
entry module via a new `symbols::owner_at` accessor) to stdout, exit 0.
Serialization format (deterministic, declaration order, one binding per line-ish):

```text
name = value;
```
with values rendered as: decimal `int` (incl. `min_int`), `true`/`false`,
byte as decimal, string double-quoted with escapes `\"`, `\\`, `\n`, `\r`,
`\t`, other non-printable bytes as `\xHH` (strings are byte strings;
`strings::byte_at` gives raw bytes, `strings.l:67`), record as
`TypeName { field = value; … }` in layout order (names via
`records::field_byte`/`field_length`, type name via `name_byte`/`name_length`
with the new `record_index`), list as `[v, v, …]`, nested values recursive
with the §9 visit/depth budgets. Function count: serializer needs ~5
functions — check the 256-function program budget (`units.l:1-2`) when adding
the module; `Makefile` `STAGE1_COMPILER_SOURCES` (`Makefile:54-59`) gains the
driver target `build/stage1-lnix-driver.lbc` mirroring `:64-67`.

Invocation (stage A, mirroring `bootstrap/stage1/README.md:1201-1206`):

```sh
make stage1
./build/l run build/stage1-lnix-driver.lbc < config.lnix > config.out
```

Project mode later reuses `project::discover()`/`load()` transport unchanged
(`project.l:74-85`, `:163-170`): a `lnix_project_main.l` calling
`compile_config_project` and writing config text after the existing
`0`-prefix "final stream" byte (`project_main.l:24`) — the host script
(`compile_project.mjs`) needs a sibling that treats the post-prefix bytes as
config text instead of bytecode. Framing/host work is follow-up; single-file
first.

**C. Stage 0 C CLI — later, separate workstream.** `bootstrap/stage0/main.c:25`
keeps `verbs = 0` in this slice. Enabling `l check f.lnix` means either C
frontend parity (its `semantic.c` constant evaluator is a different codebase
from `values.l`) or running the Stage 1 driver `.lbc` inside the Stage 0 VM
with stdio plumbing — neither is a `values.l` change, and the
reachability-scan purity note in `docs/MODES.md:108-113` is satisfied
differently here: config mode never lowers or executes user functions at all.

## 12. Implementation steps (ordered, concrete)

1. **Cell arena + scalar migration (`values.l` only).** Add §3.2 arrays,
   `cell_new`/`scalar_cell`, convert every `evaluate` return to a handle,
   `value_at` becomes payload-of-root, add §3.3 accessors + `value_symbols`.
   No behavior change for scalars. Tests: existing `stage1-compiler.mjs`
   scalar-constant cases must pass unchanged.
2. **Lists + named records (`values.l`, `records.l`, `compiler.l`,
   `diagnostics.l`).** `records::intern_list`/`is_list`/`list_elem`/
   `record_index`/`has_aggregate_field`; `values` imports `records`+`types`;
   `annotation`, `check` (`Field` record/list, `Index` list, `NamedRecord`,
   `List`, `Binary` equality), `evaluate` (+`cell_equal`, `reserve_items`),
   `Error::IndexBounds`; `compiler.l` §10 fence + update
   `tests/stage1-compiler.mjs:284`. New `tests/stage1-lnix.mjs` driver tests
   (step 4 harness) can already be driven via a throwaway… no — land step 4's
   driver immediately after; step 2 is verifiable through check/evaluate
   errors surfacing as `.l` compile errors (aggregate values fold, then the
   §10 fence rejects at lowering with `Unsupported`).
3. **Anonymous records + aggregate record fields (`records.l`, `values.l`).**
   `records::intern_anonymous` (canonical sort, §8.2) and `Record` handling
   in `check`/`evaluate`; then `resolve_file` aggregate field types (§8.3)
   resolving the ordering question recorded there.
4. **Driver + Makefile + tests.** `lnix_main.l`, `compile_config*` entries,
   `symbols::owner_at`, Makefile target, `tests/stage1-lnix.mjs` (harness
   mirroring `stage1-compiler.mjs`: run driver `.lbc` with source on stdin,
   assert stdout text / stderr message / exit code).

Test matrix for step 4 (each: `.lnix` source → expected stdout or diagnostic):

- scalars still fold (`let pub x: int = 40 + 2;` → `x = 42;`);
- named record round-trip, fields written out of layout order;
- record-in-list, list-in-`let`, nested lists `[[1],[2,3]]`, string list;
- field/index projections consumed by later bindings
  (`let pub n = xs.length;`, `let pub c = name[0];`, `let pub y = p.x + 1;`);
- equality: `[1,2] == [1,2]`, record equality incl. field order written
  differently, `[1] != ["a"]` is a *type* error (heterogeneous list);
- cycles: unannotated `a=[b]; b=[a];` → `Cycle`; annotated
  `let x: Node = Node { next = x; };` → `Cycle`; annotated dead-branch
  `if true then [1] else xs` folds;
- errors: unknown field (`RecordField`), missing field (`MissingField`),
  duplicate field (`Duplicate`), heterogeneous list (`Type`), list index
  out of bounds (`IndexBounds`), string index out of bounds (existing),
  call in value (`Constant`, e.g. `let f = fn(): int => 1; let pub x = f();`),
  empty list (`Type`, §13), shadowing a record type name with a local
  (`RecordType`, §5);
- limit: deeply shared `let a0=[1,1]; let a1=[a0,a0]; …` serializer/equality
  exceeding visit budget → `Limit` (not a hang);
- step 3 only: anonymous `{ b = 2; a = 1; }` serializes canonically, shape
  equality across files/orderings, record field of list type.

## 13. Open questions / explicitly deferred

- **Empty lists** (`[]`): rejected in this slice for lack of expected-type
  threading in `check`. Future: thread an `expected` type (from annotation)
  through `check`/`evaluate` for `List`/`Record`/`If` — touches every kind's
  signature; do it as its own change.
- **String concatenation** (`"a" + "b"`): needs a dynamic intern API in
  `strings.l` (today `intern` copies from AST text only, `strings.l:35-54`)
  plus a `scalar::binary` change; deferred.
- **Alias to a list type** (`type L = [int];`): blocked on interner placement
  (§4); direct annotations work meanwhile.
- **Anonymous-record field ordering in named-record declarations** (§8.3
  ordering question) and whether anonymous shapes should share the 256-record
  budget or get their own table.
- **Positional `Struct` literals** (`kind::Struct`): stay `Constant`-rejected;
  no field names means no config-shaped semantics proposed.
- **`.l` materialization** of folded records (via `RecordMake`) and the
  bytecode extension lists would need (§10): future, separate design.
- **`l` binary verbs for `.lnix`** (§11C) and the `project.l` host framing for
  config output: follow-up workstreams.

## 14. Files touched by the eventual implementation (summary)

| File | Change |
| --- | --- |
| `bootstrap/stage1/values.l` | cell arena, `check`/`evaluate`/`fold`/`annotation` extensions, accessors (§3–§7) |
| `bootstrap/stage1/records.l` | list interner, `record_index`, `has_aggregate_field`, anon interning + aggregate fields (§4, §8) |
| `bootstrap/stage1/diagnostics.l` | append `IndexBounds` (+ message) |
| `bootstrap/stage1/compiler.l` | `config_mode` + `compile_config*` entries, §10 lowering fence |
| `bootstrap/stage1/symbols.l` | `owner_at` accessor |
| `bootstrap/stage1/lnix_main.l` | **new** driver + serializer (§11B) |
| `Makefile` | `stage1-lnix-driver` target |
| `tests/stage1-lnix.mjs` | **new**; `tests/stage1-compiler.mjs:284` expectation update |
| `bootstrap/stage0/main.c`, `docs/MODES.md` | unchanged in this slice (§11C) |
