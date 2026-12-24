# Stage 1 general hostcalls: design for `std.fs` parity

Status: design only. No code changes are proposed for commit in this
document; it specifies the Stage 1 compiler work that must land before a
`stdlib/stage1/fs.l` mirror of [`stdlib/fs.l`](../../stdlib/fs.l) can work.
Related: [Phase 2 plan](../PHASE2.md) WS2, [Bytecode](../BYTECODE.md)
(bytecode 1.10 host trailer), [Systems Roadmap](../SYSTEMS-ROADMAP.md)
§2 ("Stage 1: still `std.io`-only … parity is P3/P7 work").

## 1. Goal and non-goals

Goal: the provisional Stage 1 compiler
(`bootstrap/stage1/{compiler,intrinsics,compiler_main,units,project}.l`,
driven by `compile_project.mjs`) emits general `pub extern` host calls —
`OP_HOST_CALL` (37) plus a non-empty serialized host trailer — with
byte-for-byte the same trailer semantics Stage 0 produces, so that:

- a Stage 1 project importing `std.fs` compiles to BC 1.10 bytecode whose
  call sites bind against the same embedder names Stage 0 uses
  (`stdlib::std::fs::fs_open`, … — see `tests/hostfs.c:12-16`);
- the five `std.fs` signatures (scalar/string params, `int` results,
  one two-parameter function) lower without new language forms;
- `std.io` intrinsics keep their exact current behaviour.

Non-goals:

- No bytecode/IR version change. Stage 1 already emits 1.10; the trailer
  is currently written as a zero count
  (`bootstrap/stage1/compiler_main.l:110`).
- No enums, arrays, function-typed or list-typed extern parameters
  (Stage 1's executable slice has none of these types; §5).
- No change to Stage 1 function-name emission (leaf names only,
  `compiler.l:1000-1005`) or record-name emission (module-qualified, no
  package prefix, `records.l:84-94`). Both already diverge from Stage 0's
  `linked_name` (`bootstrap/stage0/lir.c:268-274`); neither is consulted
  by the VM's host binding, which matches the trailer name only
  (`bootstrap/stage0/vm.c:206-211`). Fixing them is separate parity work.
- No single-file (stdin) driver hostcalls (§4.3.4).
- No direct-at-call-site `OP_HOST_CALL` lowering (§7).

## 2. Verified current state

| Fact | Evidence |
| --- | --- |
| Stage 0: every non-`std.io` `pub extern` is a host call; `std.io` externs must match one of four exact signatures or compilation fails | `bootstrap/stage0/semantic.c:99-114` (`check_intrinsic`), `intrinsic_of` at `semantic.c:90-98` |
| Stage 0 lowering: each host extern becomes an ordinary wrapper function — load each parameter slot to a fresh register, contiguous argument vector, `OP_HOST_CALL`, `OP_RETURN` — and one trailer entry in function order; duplicate linked names rejected | `bootstrap/stage0/lir.c:329-349` |
| Stage 0 verifier: host result is `void` or a value type; parameters are value types only; ≤256 hosts, ≤1024 params/host; `OP_HOST_CALL` operand rules checked exactly like `OP_CALL` | `bootstrap/stage0/lir.c:524-531`, `lir.c:674-685`; limits `bootstrap/stage0/l.h:27,31` |
| Stage 1: only the four `std.io` signatures recognized; any other extern (including non-`pub`) rejected with `Error::Intrinsic` | `bootstrap/stage1/intrinsics.l:32-52`, gate at `compiler.l:738-743`, message `diagnostics.l:62` |
| Stage 1 signature model is single-parameter: `Signature{opcode,result,parameter}`; the parser discards every parameter type after the first | `intrinsics.l:15,42-43`; `units.l:85-104` (`parameter` set only when `arity == 0`, line 97) |
| Stage 1 intrinsic lowering assumes arity 0 or 1 and never touches the argument arena | `compiler.l:834-849` (`compile_intrinsic`) |
| Stage 1 writer always emits an empty trailer | `compiler_main.l:110` |
| Documented divergence is pinned by a test: Stage 1 rejects `pub extern int read_byte();` outside `std.io` (65) while Stage 0 runs it (42) | `tests/stage1-project.mjs:644-661`; invalid-`std.io` companions at `662-673` |
| `std.fs` is Stage 0-only today; its header says so | `stdlib/fs.l:10-11` |
| Host binding is by exact trailer name via `l_bind_host`; unbound host traps 70 at the call, not at load | `bootstrap/stage0/vm.c:206-225,256-263`; `docs/BYTECODE.md:122-142` |
| String parameters/results and string struct fields already cross as one cell; dynamic strings from host results flow back into L uniformly | `docs/BYTECODE.md:144-163`; `tests/hostcall.l:6-7`, `tests/hoststrings.l` |

Consequence: `stdlib/stage1/fs.l` cannot be added today. Even if the file
existed, `fs_write_string(int, string)` needs a two-parameter signature
the Stage 1 parser discards, and every `std.fs` extern fails the
`std.io`-only gate in `resolve_intrinsic`.

## 3. Target behaviour

For any reachable module, each `pub extern` declaration lowers exactly as
Stage 0 lowers it:

```l
// stdlib/stage1/fs.l (future mirror; text identical to stdlib/fs.l)
pub extern int fs_write_string(int handle, string data);
```

becomes a wrapper function with Stage 0's shape (`lir.c:339-349`):
slots `(int, string)`, registers holding loaded copies, one argument
vector `[handle_reg, data_reg]`, then

```text
host.call  dst=<int result reg>  a=<host index>  b=<arg vector offset>  c=2
return     a=<result reg>
```

and one trailer entry `stdlib::std::fs::fs_write_string → int (int, string)`.
Call sites are unchanged: `compile_call` (`compiler.l:260-290`) already
type-checks arguments against `parameter_types`/`function_results` and
emits `OP_CALL` to the wrapper; the verifier and VM see nothing new.
Unused externs still emit trailer entries (Stage 0 enumerates all
functions, `lir.c:316-364`; Stage 1 compiles every declared function,
`compiler.l:950-953`) — harmless, because binding lookup happens only
when a call executes.

## 4. Design

### 4.1 `units.l` — retain the full parameter list (prerequisite)

`units.l:85-104` parses extern parameters but keeps only the first type
node id. Change the storage, not the grammar:

- Add a per-declaration head field (e.g. `parameters`) to `units::Node`
  (`units.l:15-25`), replacing/augmenting the single `parameter` field.
- Retain the chain in units-owned pooled arrays
  (`param_heads[max_declarations]`, `param_types[…]`, `param_nexts[…]`),
  reset in `parse()` (`units.l:110-119`). The pool is bounded by the
  per-file expression arena (2048 nodes, `provisional/expressions.l:6`)
  because every parameter type already consumes nodes there during
  parsing; the pool only adds 2×`int` per parameter. `units` cannot link
  via `expressions` node `next` fields — the expressions module exposes
  no setter — hence units-owned arrays.
- Parameter names and the optional `const` qualifier remain parsed and
  discarded, as today (`units.l:94-96`): wrapper slots are anonymous,
  and Stage 0 serializes no parameter names either. No duplicate-name
  check for extern parameters (there is no body to scope them in);
  do not invent one.
- Node ids stay valid only for the current file (the expression arena is
  replayed per module, `compiler.l:1-3` comment and `compile_file`
  flow). Consumers must resolve them during that file's
  `resolve_signature` pass — which is where §4.3 resolves them, before
  `compile_body` and before the next `project::load` overwrites the
  source/expression arenas. This is the same lifetime contract
  `aliases.l`/`records.l` already rely on (`definitions` arrays,
  resolved in `resolve_file`).

### 4.2 `intrinsics.l` — classification only, no type resolution

`intrinsics.l` today both classifies and resolves (by `type_kind`
spelling, `intrinsics.l:37-50`). Host signatures need real type
resolution (named records, aliases), which lives in
`types.l`/`aliases.l`/`records.l` and depends on symbol state
`intrinsics.l` does not have. Split the responsibilities:

- Keep `standard_module` (`intrinsics.l:25-30`) and an exact-match
  `signature()` for `std.io`, unchanged in behaviour. A mismatching
  `std.io` extern is still a hard `Intrinsic` error and must **not**
  fall through to the host path — otherwise
  `pub extern void write_string(string, string)` inside module `std.io`
  would silently become bindable host `…::std::io::write_string`.
  The existing invalid-extern fixtures pin this (§8).
- Generalize the result used by the compiler: classification returns
  one of {exact intrinsic (with opcode), host candidate, invalid}.
  "Invalid" covers only shape errors decidable without type resolution:
  non-`pub` extern (Stage 0 requires public externs,
  `semantic.c:102`; Stage 1 already rejects via `intrinsics.l:34`).
- `Signature{opcode,result,parameter}` cannot express a parameter
  list; extend it (arity + head node id from §4.1) or replace it with a
  kind enum and let `compiler.l` read result/parameter type nodes from
  the `units::Node` directly. Either way, `intrinsics.l` stops at
  classification; scalar/record/alias ids are resolved in `compiler.l`
  via `types::annotation`, mirroring `resolve_signature` for ordinary
  functions (`compiler.l:795-815`).

### 4.3 `compiler.l` — host table, resolution, wrapper lowering

#### 4.3.1 State

- `opcode::HostCall = 37` in the opcode namespace (`compiler.l:29-57`).
  Stream opcodes 33–36 keep coming from `intrinsics.l:10-13`.
- A host table mirroring `records.l`'s retention pattern:
  `host_count` (cap 256 = `L_MAX_HOSTS`), per-host owner function,
  result type, and the linked name copied into a retained
  `byte[lexer::capacity]` (65535) pool with offset/length arrays.
  Parameter types need no new storage: they go into the existing
  program-wide `parameter_types` slice delimited by
  `parameter_starts[fn]..parameter_starts[fn+1]`
  (`compiler.l:88-89`), exactly as intrinsics and ordinary functions
  already store theirs. Accessors for the writer follow the existing
  `function_at`/`instruction_at` pattern (`compiler.l:991-1028`):
  `host_length()`, `host_name_length(byte)`, `host_result_at(h)`,
  `host_parameter_count_at(h)`, `host_parameter_type_at(h, j)`.
- `function_hosts[max_functions]`, initialized to −1, parallel to
  `function_intrinsics` (`compiler.l:85`) but separate: an extern is an
  intrinsic XOR a host XOR neither. Encoding hosts as opcode 37 inside
  `function_intrinsics` would conflate two code paths that must stay
  independently regression-testable; the separate array keeps
  `compile_intrinsic` untouched.
- `reset()` (`compiler.l:890-903`) clears `host_count`, the name pool,
  and re-initializes `function_hosts` to −1 (bounded `max_functions`
  loop, same style as `restore_bindings(0)`).

#### 4.3.2 Resolution (`resolve_intrinsic` → `resolve_extern`)

Called from the existing extern branch (`compiler.l:788-791`), inside
the per-file window after `aliases::resolve_file()` /
`records::resolve_file()` (`compiler.l:932-934`) and before the next
module load:

1. `std.io` module (`standard_io` from `compiler.l:925`): existing
   exact path, unchanged (`compiler.l:738-757`).
2. Non-`std.io`, non-`pub`: `Error::Intrinsic` at the declaration name.
3. Non-`std.io`, `pub`: host registration.
   - Result: `types::annotation(declaration.expression, true)`
     (admits `void`), then `types::check_public(result, true, …)` —
     externs are exported, so a private record or an alias exposing one
     is rejected exactly as for `pub` functions
     (`compiler.l:796,806`).
   - Each parameter type node (chain from §4.1, in written order —
     order is load-bearing for the flattened cell layout):
     `types::annotation(node, false)` + `check_public`. Append to
     `parameter_types[end++]` with the same guards as ordinary
     parameters: per-function `max_frame_slots` (1024) and global
     `expressions::max_nodes` (2048) → `Error::Limit`
     (`compiler.l:804,808`). Cross-check the walked count against
     `declaration.arity` (defensive; both come from the same parse).
   - Assign `hid = host_count++` (reject `Error::Limit` at 256 before
     assignment), `function_hosts[fn] = hid`,
     `function_results[fn] = result`, `parameter_starts[fn+1] = end`.
   - Build and retain the linked name (§4.3.3); reject `Error::Limit`
     if the name pool overflows, `Error::Duplicate` if an identical
     linked name already exists (linear scan over ≤256 entries;
     mirrors Stage 0's check at `lir.c:331-332` — unreachable via
     per-module symbol uniqueness in a single graph, but cheap and it
     keeps the invariant local).

#### 4.3.3 Linked names and the package qualifier

Stage 0's linked name is `package::module::…::name` with module dots
expanded to `::` (`lir.c:268-274`); embedders bind that exact string
(`tests/hostfs.c:12-16`). Stage 1 must produce the identical string for
host entries — this is the one place where Stage 1 parity is
load-bearing, because a miss traps 70 "unbound host function" at the
first call.

Available today without new transport: the module path components
(header nodes, still live during resolution — `records.l:85-90` already
copies them joined by `::`) and the leaf name (`symbols.l` retention).
Missing: the **package qualifier**. The Node adapter knows it per
module (`compile_project.mjs:80`, `modules.push({…, package})`) but the
transport sends only source bytes (tag 2, `compile_project.mjs:153-155`;
`project.l:74-85`).

Change (internal protocol only; driver and adapter are rebuilt together
via `Makefile:54-68`):

- Extend the tag-2 reply: `[u16 package_len][package bytes]`
  `[u16 source_len][source bytes]`. `project.l::load` stores the
  package once per module id into a retained pool
  (`pkg_offsets/lengths[max_modules]`, `byte[65535]` pool, reset in
  `discover()`); repeated loads of the same module (scan during
  `discover`, again during `compile_project`) must consume the bytes
  from the stream but store only on first sight.
- Expose `project::package_length(id)` / `package_byte(id, i)`;
  `compiler.l` reads them via `current_module` at host registration
  and copies `package :: comp1 :: comp2 :: name` into the host pool.
- Package strings are copied verbatim, including hyphens the manifest
  grammar admits (`compile_project.mjs:10`) — Stage 0 binds the same
  verbatim qualifier, so sanitizing here would fork the ABI.

#### 4.3.4 Single-file driver

`compiler::compile()` (stdin, `compiler_main.l:123-140`) has no
package, no imports (`compiler.l:916-920` rejects header items), and
already rejects every extern (`standard_io` requires
`current_module >= 0`, `compiler.l:925`). Keep it that way: general
externs in single-file mode remain `Error::Intrinsic`. Hostcalls are a
project-mode feature until the single-file driver grows a package
concept; do not synthesize a package-less linked name, which would
compile but never bind against Stage 0-named embedder registrations.

#### 4.3.5 Wrapper lowering (`compile_host`)

Dispatched from `compile_body` alongside the intrinsic branch
(`compiler.l:859-862`), before parameter binding (externs have no
body):

```text
start = argument_count; argument_count += arity   (Limit if > max_arguments)
for j in 0..arity:
    s_j = slot(parameter_types[start_j], at)        // at = declaration_name
    r_j = register(parameter_types[start_j], at)
    instruction(Load, r_j, s_j, 0, 0, at)
    argument_registers[start + j] = r_j
result = (result_type == Void) ? no_register : register(result_type, at)
instruction(HostCall, result, hid, start - argument_starts[fn], arity, at)
instruction(Return, no_register, result, 0, 0, at)
```

This is `lir.c:339-349` transliterated, including the source position
(the declaration name) on every wrapper instruction. No special cases:
struct parameters are record-typed slots/registers whose cells the VM
flattens by width at `OP_HOST_CALL` (`vm.c:212-216`); string parameters
are single cells resolved by the host via `string_view`
(`BYTECODE.md:144-153`). The function table entry (leaf name, result,
parameter count) is populated by the existing machinery, so
`compile_call` and the verifier need no host awareness at call sites —
the verifier checks the wrapper's `HOST_CALL` against the trailer
(`lir.c:674-685`) and the call against the wrapper like any other call.

### 4.4 `compiler_main.l` — trailer emission

Replace the constant zero (`compiler_main.l:110`) with the real table,
in the writer's existing style (`emit_record`, `compiler_main.l:73-85`):

```text
write_int(host_length)
for h in hosts:
    write_int(name_length); name bytes          // via host_name_byte
    write_int(result_type)
    write_int(parameter_count)
    for j in parameters: write_int(parameter_type)
```

Field order is fixed by the reader (`bytecode.c:85-92,190-199`) and
`BYTECODE.md:51-56`: count, then per host name/result/param-count/params.
No header change (host count is not a header field), no version change.
`project_main.l` needs no change — it already calls `emit_bytecode`
after the transport tag-0 byte (`project_main.l:24-25`).

### 4.5 Diagnostics

Reuse existing kinds; no enum additions (`diagnostics.l:6-10`):

| Failure | Kind | Site |
| --- | --- | --- |
| Non-`pub` extern; `std.io` signature mismatch; host extern in single-file mode | `Intrinsic` | declaration name |
| Bad result/parameter type form (fn/list/record-literal/`void` param) | `Unsupported` / `RecordType` via `types::annotation` | type node |
| `pub` host exposing private record/alias | `ExposedType` / `AliasExposure` via `check_public` / alias resolution | type node |
| Host count > 256; parameter/argument/slot/register arena overflow; name-pool overflow | `Limit` | declaration name (or parameter node, matching `compiler.l:804`) |
| Duplicate linked host name | `Duplicate` | declaration name |

The `Intrinsic` message text (`diagnostics.l:62`) must be updated —
it currently claims only `std.io` signatures are supported — and the
one test regex that pins the old text updated with it (§8).

## 5. Signature validation scope

Admitted for host parameters and results, i.e. exactly the verifier's
"value types" (`lir.c:386-391,527-530`) intersected with what Stage 1's
`types::annotation` can produce:

| Type | Parameter | Result | Notes |
| --- | --- | --- | --- |
| `int`, `bool`, `byte` | ✓ | ✓ | `scalar.l:7-11` ids 1, 2, 517 |
| `string` | ✓ | ✓ | id 518; pooled or dynamic cell, uniform (`BYTECODE.md:144-163`) |
| Nominal record (direct or via alias) | ✓ | ✓ | id `5+n`; fields already scalar-only incl. `string` (`records.l:113-117`); no nested records, no record equality — unchanged |
| `void` | ✗ (`Unsupported` via `annotation(…, false)`) | ✓ | matches `lir.c:527` (void result allowed, void param is not a value type) |
| Enum | ✗ (no enum types in the executable slice; `Named` resolving to neither record nor alias → `RecordType`) | ✗ | Verifier would accept enum ids; Stage 1 cannot name them. Excluded explicitly, not silently |
| `fn(…)` type, `[T]` list, record-literal type `{…}` | ✗ (`Unsupported`) | ✗ | `scalar::annotation` rejects all non-scalar kinds (`scalar.l:13-23`) |
| Private record / alias exposing one, in a (necessarily `pub`) host signature | ✗ `ExposedType`/`AliasExposure` | ✗ | `types::check_public` with `exported=true` |

Call-site checking needs no new code: `compile_call` compares each
argument register's type to `parameter_types[fn]` in order
(`compiler.l:278-281`), and `void` results yield `no_register`
(`compiler.l:285-288`), which the wrapper mirrors with
`dst == L_NONE` for the verifier's void-host rule (`lir.c:679-680`).

## 6. Arena and budget analysis (the "host table emission in L" constraint)

Everything the writer emits is produced by the Stage 1 compiler program
itself, running on the Stage 0 VM under its fixed static arenas. The
host table adds four program-wide consumers; none is heap-allocated:

| Arena | Size | Existing consumers | Host cost |
| --- | --- | --- | --- |
| `parameter_types` (`compiler.l:89`) | 2048 entries, program-wide | all function + intrinsic parameters | `arity` per host extern |
| argument vector (`compiler.l:108`) | 2048, program-wide | every call site + record literal | `arity` per wrapper (its `HOST_CALL` vector) |
| slots / registers / instructions (`compiler.l:95-104`) | 2048 / 4096 / 16384, program-wide | all function bodies | per wrapper: `arity` slots, `arity`(+1) registers, `arity`+2 instructions |
| host name pool (new, §4.3.1) | 65535 bytes | — (own pool, cf. `records.l:20`, `symbols.l:21`) | linked-name length per host |
| host count (new) | 256 | — | 1 per host extern |

Consequences to document in code comments and pin in tests:

- The bytecode limits (256 hosts × 1024 params, `l.h:27,31`) are **not**
  reachable from Stage 1: the effective ceiling is the shared arenas
  above, so e.g. total host parameters plus all call-site arguments
  must fit 2048. Overflow is a clean `Error::Limit`, never invalid
  bytecode handed to the Stage 0 verifier. Tests therefore pin the
  diagnostic class and the first-rejected boundary for a stated
  fixture, not the BC limits.
- Function count is already capped at 256 (`units.l:12`,
  `declare_function` at `compiler.l:760`), so the 257th extern fails
  with `Limit` as a *function* before the host-count check can fire;
  the host-count guard is still required (a 256-function program could
  in principle be all hosts).
- Name-pool exhaustion needs ≥65535 bytes of linked names across ≤256
  hosts from ≤65535-byte sources — unreachable in practice per module
  (source cap bounds each module's contribution) but checked anyway;
  do not write a fixture that pretends otherwise.
- Writer cost is O(total name bytes + total parameters) `write_byte`
  calls inside the compiler's own 10M-step budget (`README` executable
  slice: the VM budget applies to the compiler itself) — negligible
  next to parsing, and bounded by the same arenas. No streaming or
  two-pass emission is needed: the trailer is emitted last, after all
  functions, from retained tables only.
- `check_dead_tail` rollback (`compiler.l:553-568`) already saves and
  restores `argument_count`/register/slot counts around dead code;
  host *calls* in dead tails roll back correctly with no change.
  Host *declarations* are not expressions and never enter dead tails.

## 7. Alternatives considered

- **Direct `OP_HOST_CALL` at call sites, no wrapper.** Saves
  `arity` slots/registers/arguments per host, but special-cases
  `compile_call`, drops the function-table entry `inspect` shows,
  changes per-call instruction counts vs Stage 0, and tempts skipping
  trailer entries for uncalled externs — diverging from Stage 0.
  Rejected; wrapper parity first. (If arena pressure ever demands it,
  it is a localised change behind the same host table.)
- **Package-less linked names** (`std::fs::fs_open`). Compiles, never
  binds: embedders register Stage 0 names (`stdlib::…`). Would fork
  the binding ABI per compiler. Rejected (§4.3.3 transport instead).
- **Leaf-only trailer names** (like Stage 1 function names today).
  Same binding failure, plus cross-module collisions. Rejected.
- **Host classification inside `intrinsics.l` including type
  resolution.** Would duplicate `types::annotation` logic or smuggle
  symbol imports into a pure spelling module. Rejected (§4.2 split).
- **Detecting `std.io` by package+module instead of module path.**
  Stage 0 keys on module name only (`semantic.c:106`); keep Stage 1's
  path check (`intrinsics.l:25-30`) identical so the same manifest
  cannot classify differently per compiler.

## 8. Tests

Anchored on the existing divergence block in
`tests/stage1-project.mjs:644-673` and its `pair()` harness
(compile both syntaxes, `check` the Stage 1 artifact, compare
stdout/stderr/exit, `stage1-project.mjs:42-83`). Note the harness runs
artifacts with the plain CLI, which binds **no** hosts — so in `pair()`
a *called* host traps 70 "unbound host function" on both compilers.
That proves compile+verify parity, not binding; binding needs the C
harness below.

Positive cases (new `pair()` entries, Stage 1 `pub extern` spelling is
textually identical to Stage 0's):

- Scalar/multi-param: `host_add(int,int)->int`,
  `host_note(int)->void`, uncalled-declared variant (both exit 42 —
  trailer entry present, never called; proves unused hosts don't trap).
- Struct: `host_move(Point,int)->Point` (called → trap parity 70;
  bound execution in the C harness proves cell flattening).
- String: `host_len(string)->int`, `host_shout(string)->string`
  (dynamic-string result cell passed onward, mirroring
  `tests/hoststrings.l`).
- `std.fs` five-function project importing a fixture `std.fs` module
  (transient test root, not the real mirror): called → trap 70 parity.

Negative cases (`pair(…, {error})`, Stage 1 must fail at compile with
the stated diagnostic; Stage 0 reference noted per case):

- Non-`pub` host extern → `Intrinsic` (Stage 0: "extern declarations
  must be public").
- `void` parameter; `fn(…)` parameter; `[int]` parameter →
  `Unsupported`/`Type` from `annotation`.
- `pub` host with private-record parameter (and alias-to-private
  variant) → `ExposedType`/`AliasExposure`.
- Host/arena limits: 257 externs in one module → `Limit` (function
  cap); one wide-arity extern in an otherwise full program →
  `Limit` diagnostic class (pin fixture-specific first-rejected
  behaviour per §6, not BC limits).
- Existing invalid-`std.io` fixtures (`stage1-project.mjs:662-673`)
  must keep failing with `Intrinsic` — in particular
  `write_string(string, string)` declared inside module `std.io` —
  now also serving as the no-fall-through pin (§4.2). The
  `extern-outside-std-io` divergence case (`644-661`) is deleted or
  converted: its "Stage 1 rejects, Stage 0 runs" assertion is the
  behaviour this work removes. The `Intrinsic` message regex
  (`stage1-project.mjs:658`) moves with the new message (§4.5).

Trailer structure (independent walker in `stage1-project.mjs`, in the
style of the string-pool assertions at `stage1-project.mjs:445-446`
and `hostcall.c:317-355`): parse the emitted `.lbc` trailer and assert
count, exact linked names, result ids, parameter ids/counts for the
`std.fs` fixture — including that a record-typed parameter serializes
as its `5+n` id. Do **not** assert byte-equality with the Stage 0
artifact (function/record naming diverges, §1).

Bound-execution harness (new `tests/hostfs_stage1.c`, modelled on
`tests/hostfs.c` / `tests/hostcall.c`): loads a Stage 1-compiled
`std.fs` artifact, asserts the five trailer entries by name, binds the
`stdlib::std::fs::*` handlers, executes to 42, checks file contents —
proving the §4.3.3 linked names bind. Wiring: `stage1-project.mjs`
writes the artifact under `build/`; the `Makefile` `test` target
compiles and runs the harness after `node tests/stage1-project.mjs`
(ordering explicit in the target, cf. `Makefile:89-109`). The harness
must fail loudly if the artifact is missing/stale rather than reuse a
previous build's.

Regression: all existing `stream-*`, record, alias, and constant
`pair()` cases unchanged; `make stage1` rebuilds both drivers from the
touched sources (`Makefile:54-68` dependency lists already cover
`units/intrinsics/compiler/compiler_main/project` — verify
`compiler_main.l` is in the project-driver target, it is, line 67);
`make test`, `make sanitize` green. Stage 0 C coverage gate unaffected
(no Stage 0 changes).

## 9. Migration order

```text
1. Stage 1 hostcall parity (this design)     — compiler only, no stdlib change
2. stdlib/stage1/fs.l mirror + comment/docs  — one file, text = stdlib/fs.l decls
3. (existing) embedders/CLI policy           — unchanged: CLI still binds nothing
```

1. Lands as one bisectable commit: `units.l` retention →
   `intrinsics.l` classification → `compiler.l` host table/resolution →
   `compiler_main.l` trailer → test updates (§8). BC stays 1.10; prior
   Stage 1 artifacts remain valid (their trailers are legitimately
   zero-host). Until this lands, `std.fs` stays Stage 0-only:
   `stdlib/fs.l:10-11` comment remains accurate, and Stage 1 projects
   importing `std.fs` fail closed (adapter "module not found" while
   `stdlib/stage1/fs.l` is absent under the `std`-prefix root,
   `examples/new_project/package.json:4-8`).
2. Mirror file is declaration-identical to `stdlib/fs.l` (same extern
   spellings parse in both grammars); only the root mapping differs
   (`stdlib/stage1/` is already the `std` root for Stage 1 projects).
   Update `stdlib/fs.l:10-11`, `bootstrap/stage1/README.md:1187-1188`
   and `:1296-1298`, and PHASE2 WS2 risks wording in the same commit.
   Do not add the mirror before step 1: a Stage 1 project would then
   fail at the `Intrinsic` gate instead of module resolution — either
   way broken, but the parity-first order keeps each commit green.
3. No embedder change: `tests/hostfs.c` handlers already bind the exact
   names; the Stage 1 artifact binds against them unchanged. CLI
   policy (binds nothing, traps 70) is untouched.

## 10. Risks and open questions

- **Transport framing drift.** The tag-2 change couples
  `compile_project.mjs` and `project.l` atomically; a mismatched pair
  fails loudly (unknown/garbled framing) rather than silently. There
  is no external compat constraint — both are rebuilt together — but
  the change should land in the same commit as its consumer.
- **Package qualifier edge cases.** Empty package (root without
  `package`?) is impossible: manifest validation requires a name
  (`compile_project.mjs:19-21,26-27`). Single-component module
  (`module app; pub extern …`) yields `pkg::app::name` — fine, and
  identical to Stage 0.
- **Namespaces.** Stage 1's executable slice has no namespace
  declarations, so no scope component is needed today. If namespaces
  reach `units.l` later, linked names must insert the scope exactly as
  Stage 0's `join_name(scope, …)` does (`lir.c:269`); externs in
  namespaces are rejected by Stage 0 outright (`semantic.c:103`).
  Flagged, not designed here.
- **Host named `main`.** An extern `main` never sets the entry point
  (`is_main` is only consulted on the definition path,
  `compiler.l:820-826`), so such a program fails with `Entry` unless a
  real `main` exists. This matches today's intrinsic behaviour; pin
  with a test case rather than redesigning entry selection.
- **Arena ceiling surprise.** §6's shared-arena limits mean a future
  wide `std.fs` (or a project with many hosts + heavy call sites) hits
  `Limit` where Stage 0 would compile. That is acceptable for the
  experimental compiler, but the effective limits should be stated in
  the Stage 1 README alongside the existing arena budgets when this
  lands, so nobody reads "256 hosts" as a Stage 1 promise.

## Acceptance checklist (for the implementing change)

- [ ] `units.l` retains extern parameter type chains; `intrinsics.l`
      classifies without resolving named types; `std.io` exactness and
      no-fall-through preserved.
- [ ] `compiler.l` registers hosts with resolved scalar/string/record
      types, `check_public`, arena guards, retained linked names
      (`package::module::name` via extended tag-2 transport), and
      wrapper lowering identical in shape to `lir.c:339-349`.
- [ ] `compiler_main.l` emits the BC 1.10 trailer (count, name, result,
      param count, param types) for every registered host, in
      registration order.
- [ ] `tests/stage1-project.mjs`: divergence case converted, positive
      scalar/struct/string/multi-param pairs, negative set (§8),
      trailer walker assertions; `tests/hostfs_stage1.c` binds and
      executes a Stage 1 `std.fs` artifact to 42.
- [ ] `make stage1 && make test && make sanitize` green;
      `stdlib/fs.l` deferral comment and Stage 1 README updated only
      when the mirror lands (step 2, §9).
