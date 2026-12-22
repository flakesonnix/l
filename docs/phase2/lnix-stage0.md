# .lnix pure evaluation: Stage 0 routes A vs B

Status: design only. No code in this document is implemented yet.
Scope: how the C11 Stage 0 compiler evaluates a `.lnix` file to a typed
record value by a pure (no host, no I/O) evaluation, and encodes that
value as data. CLI surface is touched only where the mechanism forces
it (mode gate, entry-point rule).

## 1. Assumed .lnix contract

`.lnix` is today a reserved mode with no verb
(`bootstrap/stage0/main.c:25`, verbs `0`; `docs/MODES.md:15,108-113`).
The file is still an ordinary L module: `load_modules` already accepts
a foreign-extension entry (e.g. `.lnix`) anywhere inside the entry
root (`bootstrap/stage0/modules.c:105-117`), and a manifest is still
required. The only new surface this design needs is the entry rule:

- **Route B entry (recommended):** exactly one module-scope,
  zero-parameter function `main` in the entry module whose result is a
  record (struct) type, e.g. `Config main() { return Config { ... }; }`
  or the Nix-style spelling of the same signature. Helpers may be any
  pure L functions in any reachable module.
- **Route A entry:** exactly one module-scope, non-`static` constant
  `main` in the entry module whose type is a record type and whose
  initializer is a constant expression, e.g.
  `pub cfg: Config = ...` renamed to the entry name. No function
  calls at all (see §3).

The routes genuinely imply different entry contracts; there is no
neutral surface that both can consume without extra synthesis (§6.3).
This document treats "record-returning entry" as swappable for
"record-typed constant entry" in route B only via the rejected
wrapper-synthesis variant (§6.3); route A cannot consume a function
entry at all.

Output encoding (shared by both routes, §4.5) is a flat JSON object:
record fields are scalars only (1–64 fields,
`bootstrap/stage0/semantic.c:740-741`), so encoding is one level deep.

## 2. Baseline (verified)

### 2.1 Mode gate and dispatch

- `MODES[]` (`main.c:22-30`): `nix`/`.lnix` has verb mask `0`; every
  verb exits 65 at the mode gate (`main.c:126`) before the manifest
  check. LBC magic still wins over extension/`--mode`
  (`main.c:124-125`).
- Source path (`main.c:128-136`): `read_manifest` →
  `load_modules` → `analyze` → `lower` → `verify` → verb action.
  `run` is `(uint32_t)execute_program(...) & 255` (`main.c:138`).

### 2.2 The constants evaluator is scalar-only

`bootstrap/stage0/constants.c` (98 lines):

- `expression_value` returns a single `int32_t` (`constants.c:8`).
  Handled: literals (`EX_INT/EX_BOOL/EX_STRING`, string = pool id,
  line 12), module-constant references (`EX_NAME` → `constant_value`,
  line 13), `EX_LENGTH`/`EX_STRING_INDEX` (14–24), `EX_CONVERT`
  (25–28), unary (29–38), binary with `&&`/`||` short-circuit
  (41–42), checked arithmetic/division/`INT32_MIN / -1` (45–62),
  string equality by content (53). Everything else hits the default
  failure "invalid AST expression during constant evaluation"
  (line 65).
- `constant_value` (74–91) memoises into `Global.integer` / `state`
  with a parent-chain cycle trace (77–83); `enter()` caps nesting at
  256 (`common.c:132-134`).
- `evaluate_constants` (92–97) evaluates enum members and every
  non-array global. `evaluate_constant_expression` (98) is the scalar
  public wrapper used by `typed_constant`
  (`semantic.c:490-496`) for array lengths (`semantic.c:543`),
  switch labels (`semantic.c:613`) and static array lengths
  (`semantic.c:826`).

### 2.3 Semantic constant bans

`analyze_expr` with `constant_expression=true` rejects, before the
evaluator is reached:

| Construct | Ban site |
| --- | --- |
| `EX_CONDITIONAL` | `semantic.c:340` |
| `EX_LET` | `semantic.c:350` |
| `EX_STRUCT` (any spelling) | `semantic.c:377` |
| local `EX_NAME` | `semantic.c:430` |
| mutable static read | `semantic.c:422` |
| array access | `semantic.c:438` |
| assignment / postfix | `semantic.c:448,454` |
| call | `semantic.c:473` |

Global typing further restricts constants: name-first constants must
be `int`/`bool` (`semantic.c:752-753`); a general constant/static
type must be `int/bool/byte/string`/enum — struct is excluded
(`semantic.c:756-757`). Runtime folding of a scalar constant to a
literal happens in the `EX_NAME` case (`semantic.c:424-427`), which
assumes one cell. `analyze` also enforces the entry rule: a
module-scope `int main()` in the entry module must exist
(`semantic.c:784-791`), and function bodies are only analysed after
constants (`semantic.c:814-841`).

`let` analysis allocates real slots via `bind()`
(`semantic.c:20-32,349-367`); both branches of a conditional are
always type-checked (`semantic.c:342-343`).

### 2.4 LIR/VM already implement everything routes need — except entry

Lowering (`bootstrap/stage0/lir.c`) fully supports the forms above at
runtime: conditional via branch + temp slot (63–75), `let` via slot
stores in written order (76–81), struct/call argument vectors with
named fields reordered by resolved index (160–176), field load
(96–98). The verifier type-checks registers, slots, calls and
returns generically for any value result (`lir.c:686-690`).

Three hard barriers assume an `int main()`:

1. `analyze` (above, `semantic.c:788,791`).
2. `verify` entry check: `entry->result != TY_INT ||
   entry->parameter_count` is invalid (`lir.c:514-515`).
3. `execute_program_observed` returns one `int32_t` through a stack
   slot (`vm.c:285-287`), while `run()` correctly copies
   `width(result)` cells on `OP_RETURN` (`vm.c:30-32,227`). Pointing
   the existing API at a record entry would overflow that slot;
   a multi-cell harvest API is mandatory before any repointing.

VM facts route B relies on: fresh globals initialised from
`IrGlobal.initial` on every execution (`vm.c:278-283`, program data
unmodified); per-execution step counter against
`ctx->step_limit ? : L_MAX_STEPS` (10,000,000, `l.h:38`, `vm.c:93`);
call-depth cap 256 (`vm.c:68`); unbound host call traps 70
(`vm.c:206-211`); no host bindings exist in the CLI `Context`
(`main.c:117-119`, `l_bind_host` is embedder-only, `l.h:317`).
Impure instructions today are exactly: `OP_HOST_CALL`,
`OP_READ_BYTE`, `OP_WRITE_BYTE`, `OP_WRITE_STRING`,
`OP_WRITE_ERROR` (`vm.c:133-147,206-225`); std.io intrinsics lower
to ordinary functions containing the write/read ops and general
externs to functions containing `OP_HOST_CALL` (`lir.c:327-361`), so
all effects are visible in lowered IR.

`docs/MODES.md:108-113` already prescribes the purity mechanism for
this feature: a verifier reachability scan over verified IR before
evaluation, rejecting reachable host/I/O instructions. Route B
implements that note; route A makes it unnecessary by construction.

## 3. Route A — extend the constants evaluator

Idea: make compile-time evaluation aggregate-capable, lift the three
bans, and read the entry record constant's cells directly. No IR, no
VM, no scan.

### 3.1 Value representation

Add to `l.h`:

```c
typedef struct { Type type; int32_t cells[L_MAX_FIELDS]; } ConstValue;
```

Scalars occupy `cells[0]` (string = pool id into `Ast.strings`, enum
= int value, exactly as today). A struct occupies `cells[0..n-1]`,
one cell per field — legal because fields are scalar-only
(`semantic.c:740-741`) and `L_MAX_FIELDS` is 64 (`l.h:23`).

Add `int32_t cells[L_MAX_FIELDS]` to `Global` (`l.h:137-148`) next to
`integer`; keep `integer == cells[0]` synchronised for scalar
consumers (`lir.c:312` static initial, `typed_constant`).

### 3.2 Evaluator changes (`constants.c`)

Rewrite `expression_value` to return `ConstValue`, with an
environment parameter (linked list of `Decl *` → `ConstValue`, arena
allocated, searched most-recent-first to mirror lexical shadowing):

- Existing scalar cases adapt by checking the operand's `type` is
  scalar-width-1 before arithmetic (semantic already type-checked;
  fail defensively with `token_fail` otherwise). String equality
  switches from `e->left->type` (line 53) to the value's own type.
- `EX_LET`: evaluate each binding initializer eagerly in written
  order — including unused ones, matching runtime semantics
  (`lir.c:76-81`, README "initializers run once") — push the binding,
  evaluate `e->right`, pop. `var` bindings evaluate identically;
  assignment/postfix remain banned semantically, so mutability can
  never be exercised.
- `EX_CONDITIONAL`: evaluate `e->condition` (bool), then only the
  selected arm (`e->left`/`e->right`). The unselected arm must not
  be evaluated (`1/0` there is not an error — parity with
  `lir.c:63-75`).
- `EX_STRUCT`: evaluate `e->args` in list (written) order, storing
  each scalar into `cells[arg->field]` for named literals
  (field index resolved at `semantic.c:389`) or positional index
  (`semantic.c:398-402`); result type `e->type`, width from the
  `Ast` struct table (add a small `ast_struct` walker mirroring
  `semantic.c:191-195`; symbol order is fixed at
  `semantic.c:695-707`).
- `EX_FIELD`: evaluate `e->left`, return the scalar
  `cells[e->symbol]` typed `e->type` (index set by
  `resolve_field`, `semantic.c:283-291`). String `.length` never
  reaches here — semantic rewrites it to `EX_LENGTH`
  (`semantic.c:409-412`).
- `EX_NAME`: if `e->global` set, take the memoised aggregate from
  `constant_value`; else look up the let environment by `Decl *`
  identity (below). Missing entry = defensive fail.
- `constant_value` returns `ConstValue`; cycle detection, memo
  `state`, and the `enter()` depth cap are unchanged. A record
  constant referring (transitively) to itself still reports the
  qualified cycle path (77–83).
- Public API: `ConstValue evaluate_constant_value(...)`;
  `evaluate_constant_expression` becomes a thin wrapper requiring a
  scalar result, so lengths/labels keep today's `int32_t` contract.
  `evaluate_constants` fills `cells` for every global (92–97).

### 3.3 Semantic changes (`semantic.c`, `l.h`)

1. Delete bans at 340 (conditional), 350 (let), 377 (struct).
   Keeping call/assign/postfix/array/mutable-static bans (422, 438,
   448, 454, 473) is what makes route A pure by construction.
2. Distinguish let-bound names in constant contexts: add
   `bool is_let` to `Decl` (`l.h:110`), set it in the `EX_LET` loop
   (`semantic.c:353-362`), and relax line 430 to ban only
   `!b->decl->is_let`. This preserves today's rejection of
   parameters/locals in array lengths and labels
   (`tests/modules.mjs:2161-2194`) while admitting let bindings
   introduced inside the constant expression itself. Add
   `Decl *binding` to `Expr` (`l.h:95-109`), set at `semantic.c:432`,
   so the evaluator keys the environment by identity, not by name
   text (shadowing-safe).
3. Slot hygiene: `bind()` consumes slots in `s->fn` even for fake
   scope functions (`semantic.c:749-751,795,816-817`) and, inside
   `typed_constant` during real function analysis, in the real
   function. In constant mode, save/restore
   `fn->slot_count`/`elements` around the `EX_LET` case so constant
   lets never exhaust the 1024-slot budget of the enclosing mixin.
   Constant `let` nodes are never lowered (constants fold via
   `EX_NAME` at use sites), so stale `Decl.slot` values are inert.
4. Global typing (752–757): allow a resolved struct type for
   non-`static` constants (name-first and `const` spellings);
   keep statics scalar-only (an `IrGlobal` is one cell,
   `lir.c:306-313`, verifier `scalar_type` at `lir.c:560`).
   `public_type` already rejects a public constant exposing a
   private record (`semantic.c:202-210,758`).
5. Folding guard (424–427): if the constant's type is a struct and
   `!constant_expression`, fail with "record constant has no
   runtime value" instead of folding to `EX_INT` with
   `constant->integer`. Record constants are therefore usable only
   inside other constant expressions and the `.lnix` harvest —
   a deliberate, diagnosed surface restriction.

Lifting the bans is necessarily global to `constant_expression`
contexts: array lengths, switch labels, enum members and static
initializers all gain let/conditional/record extraction
(e.g. `int data[(let in Pair{value=42;...}).value];`). Today's
tests asserting the bans must flip to positives
(`tests/replacement.mjs:1051-1052,1088-1089,1125-1126,1350-1356,
1463,1553-1558,1606-1610`; `tests/modules.mjs:1623-1624`).

### 3.4 Entry, harvest, encoding

`analyze` needs the same mode plumbing as route B: a
`bool nix_entry` variant (keep `analyze` as a wrapper) that accepts
"no `int main()`, but a record-typed non-static global named `main`
in the entry module" and records it (e.g. new `Ast` field or reuse
`entrypoint` only for the function case — a new
`Global *nix_entry` is clearer). Harvest is then trivial:
`evaluate_constants` (already called at `semantic.c:821`) has filled
the entry's `cells`; the encoder (§4.5) reads `Ast` struct metadata
and `ast->strings` directly. No `Program` is built.

### 3.5 Route A risks

- **Semantic divergence (main risk).** This creates a second
  evaluator for let/conditional/record semantics that must match
  the VM bit-for-bit: eager unused lets, written-order field
  evaluation, selected-branch-only conditional, overflow/div-by-zero
  /byte-range/string-bounds checks and their token locations. The
  scalar core already duplicates VM arithmetic today; A widens the
  duplicated surface permanently. Every future semantic change must
  land twice.
- **Dead-end subset.** No calls means no helper functions, loops,
  switch statements, or reuse of pure stdlib functions. A config
  needing one helper forces route B later anyway.
- **Surface oddities.** Record constants exist but cannot be used at
  runtime (§3.3.5); the ban lift leaks into lengths/labels/enums,
  which needs a language-semantics decision, not just a `.lnix` one.
- **Env/slot plumbing bugs** are in the compiler's most delicate
  area (fake scope functions, `typed_constant` re-entry); a wrong
  relaxation of line 430 admits runtime locals into lengths.

Route A strengths: purity is structural (no scan to get wrong, no
user code executed by the VM at eval time beyond the evaluator
itself), evaluation is linear in the expression tree with memoised
globals (no step budget needed beyond the existing 256 nesting
cap), and no IR/entry plumbing in `lir.c`/`vm.c`.

## 4. Route B — wrapper-program harvest on the VM

Idea: keep all semantics in the existing pipeline. The `.lnix`
entry is a record-returning `main`; lower the whole program, verify
it under a harvest entry rule, prove purity by reachability scan,
run it once on the VM with no host bindings and an explicit step
budget, harvest the flattened result cells, encode them.

### 4.1 Entry rule (`semantic.c`)

Add `analyze_ex(ctx, ast, bool nix_entry)`; `analyze` wraps it with
`false` (existing callers/tests unchanged). In the function loop
(`semantic.c:761-791`), when `nix_entry`:

- the entry candidate is a function named `main`, scope empty,
  module == entry module, `parameter_count == 0`, result resolves
  to a struct type with `is_record` (`l.h:161`);
- it sets `ast->entrypoint` (lowering already copies it to
  `p->entry`, `lir.c:325`);
- an `int main()` or a missing/wrong-signature `main` is an error
  ("nix entry point must return a record" / "missing nix entry
  point …"). `pub` is not required, matching `int main()` today.

Restricting to `is_record` is a one-line surface decision (§7);
the IR path is spelling-blind.

### 4.2 Harvest verification (`lir.c`)

Split the entry check out of `verify` (510–515):

```c
void verify_ex(Context *, const Program *, bool harvest);
void verify(Context *, const Program *); /* harvest = false */
```

`verify` keeps today's `int main()` rule for bytecode artifacts
(sole other caller: `bootstrap/stage0/bytecode.c:201`) — **no
bytecode format or version change**, and a record-entry program is
never serialised (the `compile` verb stays mode-gated to 65,
`main.c:126`). With `harvest=true`, entry must have 0 parameters
and any `value_type` result (the caller additionally requires a
struct). All other checks — SSA dominance, slot initialisation,
call signatures (`lir.c:566-723`) — apply unchanged; in particular
`OP_RETURN` already checks the register against any result type
(`lir.c:686-690`).

### 4.3 Purity scan (`lir.c`, new `check_pure_entry`)

After verification, walk the **call graph** reachable from
`p->entry` (visited set over function indices; push `OP_CALL`
targets, bounds already verified). For every reachable function,
reject on sight, at the instruction's line/column with
`f->source_path` as filename (pattern at `lir.c:568`):

- `OP_HOST_CALL` — covers every general `pub extern`
  (`lir.c:348-349`);
- `OP_READ_BYTE`, `OP_WRITE_BYTE`, `OP_WRITE_STRING`,
  `OP_WRITE_ERROR` — covers all four std.io intrinsics as lowered
  (`lir.c:350-360`);
- decision: **allow** `OP_GLOBAL_LOAD`/`OP_GLOBAL_STORE` in v1.
  Globals are re-initialised fresh per execution (`vm.c:282-283`)
  and the serialized initialisers are never mutated, so a
  static-using helper is still a deterministic function of the
  program alone. Banning stores instead is a one-line scan change
  if phase 2 prefers strictness (§7).

Conservatism: reachability is per-function, not per-PC. A host call
in an *uncalled* helper passes; a host call in a dead branch of a
called helper is rejected. That false positive is accepted for v1
(a CFG-precise variant could reuse `successors()`, `lir.c:421-434`,
later). Unreachable impure functions are still fully type-checked
by `analyze` (extern declarations included, `semantic.c:99-114`)
but never run. Exit status for a purity rejection: 65 (diagnosed
source error, like constant errors), set before any execution, so
`eval` writes nothing to stdout on rejection.

### 4.4 Harvest execution (`vm.c`)

Add:

```c
int32_t *execute_entry_cells(Context *, const Program *, uint32_t *cells_out);
```

Implementation: extract the setup of `execute_program_observed`
(globals allocation/initialisation, `vm.c:275-286`) into a shared
helper; allocate the result buffer with
`width(program, entry_result)` cells (the fix for barrier 3 in
§2.4) and pass it to `run()`. The buffer is context-arena memory,
valid until `cleanup` — the caller must encode before cleanup
(matching how `main.c` already owns the context lifetime).

Defense in depth, independent of the scan:

- `Vm` gains `bool pure`; `execute_entry_cells` sets it, and the
  five impure cases trap (70) before touching any stream/binding
  when set. Streams may be `NULL` in this entry point precisely
  because the guard precedes every stream access.
- `execute_entry_cells` fails if `ctx->host_count != 0` (pure
  evaluation binds no hosts; the CLI never binds any).
- Step budget: caller sets `ctx->step_limit` explicitly
  (recommended `L_MAX_STEPS`, 10M) before harvest; the per-execution
  counter in `run()` (`vm.c:93`) enforces it. Traps longjmp to the
  caller's `setjmp` (the `main.c:120` / `tests/hostcall.c:72-76`
  pattern); overflow/div-zero/byte/string traps carry the
  instruction's source location (`vm.c:17-20`).

### 4.5 Encoding (`lnix.c`, new)

New file `bootstrap/stage0/lnix.c` (add to `SOURCES` in `Makefile:6-10`;
coverage auto-discovers `bootstrap/stage0/*.c`,
`tests/coverage.mjs:15`):

```c
void eval_lnix(Context *, Ast *, FILE *out);        /* orchestration */
char *encode_record_cells(Context *, const Program *, const int32_t *cells);
```

`eval_lnix` sequence: `lower` → `verify_ex(harvest)` →
`check_pure_entry` → set step limit → `execute_entry_cells` →
encode to an in-memory buffer → single `fwrite` + `\n` to `out`
(write failure = 74, mirroring `main.c:141-143`). Building the
buffer first guarantees no partial output on encode failure, and
execution traps occur before encoding begins.

Encoding over `IrStruct` fields (`l.h:234-235,245`, built at
`lir.c:296-305`), declaration order, flat object:

| Field type | JSON | Validation in encoder |
| --- | --- | --- |
| `int` | decimal | — |
| `bool` | `true`/`false` | cell ∈ {0,1} |
| `byte` | decimal 0–255 | cell ∈ [0,255] |
| `string` | quoted (below) | pool cell < `string_count`; dynamic-encoded cell = internal error (pure runs cannot produce one — only `host_intern`, `vm.c:43-51`, unreachable) |
| enum | member name string, first declared member with the cell's value (`IrEnum`, `l.h:236-237`) | no match = internal error (values can only originate from member constants/params, all verifier-checked) |

String escaping (deterministic): bytes `0x20–0x7E` except `"` and
`\` are raw; `\n \r \t` use short escapes; every other byte
(including ≥0x80 and NUL) is `\u00XX`. This maps L's byte strings
losslessly by byte value; it is not UTF-8 decoding. Field names are
ASCII identifiers but go through the same escaper.

### 4.6 CLI wiring (`main.c`)

- New verb `eval` (`V_EVAL` bit; verb parsing at `main.c:87-93`,
  usage at 11–17). Set the `nix` mode mask to `V_EVAL|V_CHECK`.
  `run`/`compile`/`inspect` remain 65 for `.lnix`.
- Source dispatch (`main.c:128-137`): for mode `nix`, call
  `analyze_ex(..., true)`, `lower`, `verify_ex(harvest=true)`,
  `check_pure_entry`; `check` stops there (scan included, nothing
  executed); `eval` additionally harvests and encodes to stdout,
  exit 0. `--mode nix` on a `.l` path behaves identically;
  `--mode l` on a `.lnix` file stays ordinary L (existing behaviour,
  `tests/run.sh:267-268`). Magic still wins (`main.c:124-125`).
- If phase 2 has already fixed a different verb name, only this
  wiring changes; the mechanism below it does not.

Exit codes: purity/entry/type errors 65 (default `fail`,
`common.c:18`); VM traps (overflow, div-zero, bounds, depth, step
limit, impure-op guard) 70 (`vm.c:18`); usage 64; input/output
failures 74.

### 4.7 Route B risks and mitigations

- **Purity scan completeness.** Mitigated three ways: the impure
  opcode inventory is closed today (§2.4) and confined to
  `vm.c`'s switch; the scan rejects by opcode in *lowered* IR where
  intrinsics/host externs are already materialised as functions;
  and the VM `pure` guard plus host-count check catch anything the
  scan missed at runtime (trap, suites below). Residual risk: a
  future opcode with side effects must be added to both lists —
  call this out in the scan's comment and in `docs/BYTECODE.md`
  when it lands.
- **Running the VM in the compiler process.** Bounded: 10M-step
  budget, 256 call depth, 128 MiB arena cap (`common.c:27-31`),
  fresh globals. `check` never executes. `eval` is an explicit
  user invocation, same trust posture as `l run`.
- **Harvest buffer bug (barrier 3).** The `width()`-sized buffer
  must land before any record-entry `Program` is executed; encode
  it only via `execute_entry_cells` (never repoint `p->entry` for
  the old scalar API). A unit test with a 64-field record guards
  the sizing.
- **Conservative scan false positives** (dead-branch host calls).
  Accepted v1 limitation, documented, one test pinning behaviour.
- **Record-entry `Program` leaking into other verbs.** `verify`
  (non-harvest) still rejects it; `compile` is mode-gated; inspect
  of a `.lnix` file is not offered. Bytecode artifacts are
  unaffected.

## 5. Comparison

| Criterion | A: constants evaluator | B: wrapper harvest |
| --- | --- | --- |
| Entry contract | record-typed constant `main` | record-returning function `main` |
| Language subset | let/conditional/record/scalar constants only; **no calls, loops, helpers** | whole pure subset incl. helper calls, recursion, loops, statics |
| Purity assurance | structural (bans remain for call/assign/static/array) | reachability scan + VM pure guard + no-bindings rule |
| Semantic parity risk | **high**: second evaluator must mirror VM forever | none: VM/lowering are the ground truth (same code as `l run`) |
| New plumbing | `ConstValue`, `Global.cells`, env, semantic bind marking, global-type split, mode flag | `analyze_ex`/`verify_ex` flags, scan, harvest API, encoder, `eval` verb |
| Failure modes | compile-time diagnostics only; no budget needed | traps 70 possible; step budget bounds runaway helpers |
| Language-wide effects | lifts constant bans everywhere (lengths, labels, enums) | none for `.l` programs; `.lnix` only |
| Extensibility | dead end if functions ever needed | raise limits / add pure stdlib by allowing more reachable code |
| Approx. size | ~200 lines C + test flips | ~250 lines C + new tests |

## 6. Recommendation: route B

Build B (§4), in this order: (1) `analyze_ex` entry rule +
`verify_ex`; (2) `check_pure_entry` scan; (3) `execute_entry_cells`
with pure guard; (4) `lnix.c` encoder + `eval` wiring; (5) tests
(§8) and doc updates (`docs/MODES.md` roadmap note,
`docs/STAGE0.md` if a `.lnix` section is added there).

Rationale:

1. **One semantics.** Let/conditional/record behaviour (eager
   lets, selected-branch evaluation, written field order) already
   exists exactly once in lowering+VM and is regression-tested by
   `examples/replacement/{choose,aggregates,records}.l`. Route A
   re-implements it in the one place where divergence is silent.
2. **The scan is already the documented design**
   (`docs/MODES.md:108-113`), and lowered IR makes effects
   syntactic: every host/IO path is one of five opcodes in
   reachable function bodies.
3. **A is not actually plumbing-free.** Both routes need the
   mode-flagged entry rule; A additionally needs aggregate global
   storage, an evaluator environment, let-marking in semantic
   bindings, a folding guard, and a split of the global-type
   allowlist — comparable churn in more delicate code, for a
   strictly smaller language.
4. **Config reuse.** Pure helpers (and pure stdlib functions) are
   the natural `.lnix` idiom; counts of scratch state stay
   deterministic under fresh-globals execution.

### 6.1 Sub-variants considered and rejected for v1

- **AST wrapper synthesis** (generate a synthetic record-returning
  function returning a constant/call expression): unnecessary when
  the entry is already a record-returning function, and fragile —
  semantic analysis mutates shared `Expr` nodes (constant folding
  `semantic.c:425`, string interning, `arg->field` assignment), so
  re-analysing an initializer in a second context is error-prone.
  Revisit only if phase 2 wants a constant-style entry.
- **Hand-built `IrFunction` wrapper** (emit `OP_CALL`+`OP_RETURN`
  directly): must satisfy SSA single-definition, dominance and
  reachable-definition checks (`lir.c:439-508,710-720`) by hand;
  lowered code gets this for free.
- **CFG-precise purity scan**: more precise, more coverage burden;
  call-graph v1 with the dead-branch caveat is sufficient.
- **Strict globals ban** (reject `OP_GLOBAL_STORE` too): viable
  one-line variant (§4.3); v1 allows internal state under
  fresh-globals determinism.

## 7. Open decisions (defaults chosen; revisit only if phase 2 disagrees)

1. Verb name `eval` (vs reusing `run`): default `eval`, plus
   `check` = analyze+lower+verify+scan, no execution.
2. Reachable `OP_GLOBAL_STORE`: default allow (§4.3).
3. Enum encoding as member **name** (first match): duplicate-valued
   members are indistinguishable by name — accepted lossy naming;
   integer encoding is the lossless alternative.
4. Entry restricted to `is_record` types: default yes; dropping
   the check also admits C-style structs at no IR cost.
5. Step budget = `L_MAX_STEPS` (10M), not configurable in v1.

## 8. Test plan

Gate for either route: `make test`, `make sanitize`,
`make coverage` (100% line/function/branch for Stage 0 C,
`tests/coverage.mjs:54-81`), `make fuzz` (already in `make test`).

### 8.1 Route B (recommended)

New `tests/lnix.mjs` (black-box CLI, fixtures written to a temp
manifest root like `tests/modes.mjs` does) + `tests/lnix.c`
(C unit, compiled/run lines added to `Makefile:79-110` mirroring
`hostcall.c`; note `tests/coverage.mjs:39-45` auto-discovers
`tests/lnix.c` if present, but `make test` needs the explicit
line). Update the mode matrix in `tests/run.sh:242-291`: `.lnix`
`check`/`eval` succeed, `run`/`compile`/`inspect` still 65,
`--mode nix` on `.l`, magic-wins unchanged.

Positive fixtures (exact stdout bytes asserted):

1. All field types (`int/bool/byte/string`/enum), named fields in
   scrambled written order → JSON in declaration order.
2. `let`/conditional/nested record; unselected `1/0` branch passes;
   division by zero in a selected branch and in an *unused* let
   initializer traps 70 (eager semantics).
3. Pure helper calls, bounded recursion, `do`/`while`/range loops
   computing fields.
4. Strings: empty, escapes, control bytes, `\x80`–`\xFF` bytes,
   string via let/conditional; enum with duplicate values.
5. Cross-module `pub` record type and helpers via manifest;
   scalar module constant folded into a field.
6. Impure helper present but **uncalled** → eval succeeds.
7. Determinism: two evals byte-identical (incl. a static-counter
   helper, pinning decision 7.2); 64-field record (unit).

Negative fixtures:

8. Reachable std.io write/read → 65 at the instruction location,
   stdout empty (scan precedes execution).
9. Reachable general `pub extern` host call → 65 (scan), even
   though the CLI binds nothing (which would trap 70).
10. Wrong entries: `int main()`, record `main` with a parameter,
    missing `main`, private record type as result (cf.
    `semantic.c:765`) → 65.
11. Selected-path overflow, `INT32_MIN / -1`, byte narrowing,
    string index out of bounds → 70 with source location;
    infinite loop → 70 step limit; recursion depth >256 → 70.
12. Dead-branch host call in a called helper → 65 (pins §4.3
    conservatism).

C unit (`tests/lnix.c`, `setjmp` pattern from `tests/hostcall.c:44-76`):

13. `execute_entry_cells` returns `width` cells matching a
    hand-computed record; small `step_limit` traps (cf.
    `tests/hostcall.c:249-260`).
14. Scan bypass: mutate a compiled `Program` to reintroduce
    `OP_HOST_CALL`/`OP_WRITE_STRING` in the entry → pure guard
    traps 70; bound-host context → harvest refuses.
15. Encoder rejects bogus cells (bool 2, byte 256, bad string
    pool index, unknown enum value) called directly.
16. `verify` (non-harvest) still rejects the record-entry program
    (bytecode path unaffected); `verify_ex(harvest)` accepts it;
    a 0-parameter non-struct harvest entry is rejected by the
    `lnix.c` caller check.

### 8.2 Route A (only if chosen over §6)

- Flip the ban assertions in §3.3 to positives; keep
  parameter/local-in-length rejections (`tests/modules.mjs:2161-2194`).
- Aggregate constant fixtures mirroring §8.1 cases 1–4 through the
  evaluator (written-order evaluation proven with a nested
  field whose initializer traps only when evaluated, selected
  branch, eager unused let), cycle diagnostics for mutually
  referencing record constants, runtime-use guard (§3.3.5),
  static record type rejection, shuffled declaration order.
- Parity spot-checks: same expression via `int main()` + `l run`
  and via `.lnix` constant must agree on value *and* on
  trap-vs-success for the §8.1.11 cases.
