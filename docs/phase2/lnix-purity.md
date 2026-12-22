# `.lnix` purity: verifier reachability scan

Status: **design only** — no code in this note. It specifies a purity scan
for the planned pure `.lnix` evaluator (see the `nix` roadmap entry in
[`../MODES.md`](../MODES.md)): before evaluation, reject any program that
can perform an effect, using the existing Stage 0 verifier in
`bootstrap/stage0/lir.c` (`verify()`, `lir.c:510`) as the single choke
point. Every opcode/effect claim below is grounded in `vm.c` dispatch and
in `lir.c` lowering/verification; line references are to
`bootstrap/stage0/` unless stated otherwise.

## 1. Definition of "pure" here

A program is pure (for `.lnix` evaluation) iff running its entry point
can only:

- compute over its arguments, locals, the string pool, and global
  *initializers* (entry takes no arguments — `verify()` requires
  `int main()` with zero parameters, `lir.c:515`);
- trap (`vm.c:17`, status 70) on div-by-zero, overflow, bounds, etc.; or
- exhaust the existing step limit (`vm.c:93`) / call-depth limit.

Purity is **not** totality, trap-freedom, confidentiality, or timing
safety. A pure program may trap or loop until the step limit; a pure
program may encode anything in its `int` result. What purity excludes is
only *observable effects on the outside world and on shared state*:
stream I/O, embedder host code, and writes to static storage.

## 2. Opcode disposition (the ban list)

Opcodes are `l.h:211-218` (`OP_COUNT` = 38, IDs 0–37; display names in
`inspect()`, `bytecode.c:210-216`). Every opcode gets exactly one
disposition. "Banned" means: if the opcode occurs anywhere in a
*call-reachable* function (§4), verification for pure evaluation fails.

| Opcode (ID) | VM effect (`vm.c`) | Disposition |
| --- | --- | --- |
| `OP_READ_BYTE` (33) | `fgetc(vm->input)`, EOF/ferror semantics (`vm.c:133-138`) | **Banned** |
| `OP_WRITE_BYTE` (34) | writes 1 byte to `vm->output` (`vm.c:139-142`) | **Banned** |
| `OP_WRITE_STRING` (35) | writes pool string to `vm->output` (`vm.c:143-147`) | **Banned** |
| `OP_WRITE_ERROR` (36) | writes pool string to `vm->error` (`vm.c:143-147`) | **Banned** |
| `OP_HOST_CALL` (37) | resolves `ctx->hosts` by name, calls arbitrary embedder `HostFn`; host may mutate `userdata`, intern strings, observe the clock/filesystem… (`vm.c:206-225`) | **Banned** |
| `OP_GLOBAL_STORE` (25) | `vm->globals[offset] = …` — writes VM-persistent static storage (`vm.c:109-117`) | **Banned** |
| `OP_GLOBAL_LOAD` (24) | reads `vm->globals[offset]` (`vm.c:100-108`) | **Conditional — see §3** |
| `OP_CALL` (18) | calls IR function `i.a` (`vm.c:193-205`) | Allowed as a *closure edge* only (§4); purity of the callee decides |
| `OP_CONST`, `OP_ADD…OP_GE`, `OP_NEG`, `OP_NOT`, `OP_TO_BYTE`, `OP_TO_INT` | pure integer/bool/byte computation (traps are still pure) | Allowed |
| `OP_LOAD`, `OP_STORE`, `OP_CLEAR`, `OP_STRUCT`, `OP_FIELD`, `OP_FIELD_STORE` | frame-local slots; fresh arrays/registers per call, no aliasing (`vm.c:67-92`) | Allowed (local mutation is not an effect) |
| `OP_STRING_LENGTH`, `OP_STRING_INDEX`, string equality in `OP_EQ/OP_NE` | read-only over the pool (dynamic strings are only creatable by hosts — banned) | Allowed |
| `OP_JUMP`, `OP_BRANCH`, `OP_SWITCH`, `OP_RETURN`, `OP_BOUNDS`, `OP_TRAP` | control flow / trapping only | Allowed |
| `op >= OP_COUNT` | — | Already rejected structurally ("unknown opcode", `lir.c:591`) before any purity scan |

Source-level shape mismatch is irrelevant: `std.io` intrinsics and host
externs are *lowered to ordinary wrapper functions* whose bodies are a
single effect opcode (`OP_HOST_CALL`: `lir.c:348`; read: `lir.c:352`;
writes: `lir.c:357-358`). The scan therefore sees effects only inside
wrapper bodies, which is exactly why the closure (§4) must follow
`OP_CALL` into them. There is no name-based shortcut: the scan never
matches on function or host *names*.

**Fail-closed rule for future opcodes:** adding an opcode means adding a
row to this table and to the classification test (§9, `P_OPCODE_TABLE`);
until then the test fails. New opcodes default to *banned* in the scan's
predicate — an allow-by-omission bug must not silently admit an effect.

## 3. Decision: `OP_GLOBAL_LOAD` of statics

**Decision: `OP_GLOBAL_LOAD` is allowed iff no reachable function
contains `OP_GLOBAL_STORE`. `OP_GLOBAL_STORE` is banned unconditionally
whenever reachable (even write-only, even to a different global than any
load).**

Rationale, from the ground truth:

1. *There is no immutable-global opcode to allow instead.* Only
   `static` globals are serialized into `Program.globals`
   (`lir.c:306-313`); non-static module constants are folded to
   `OP_CONST`/`EX_INT` at semantic time (`semantic.c:421-427`, symbols
   assigned only to statics, `semantic.c:723`). So **every**
   `OP_GLOBAL_LOAD` in IR/bytecode names a mutable static cell.
2. *A load of a never-stored cell is nevertheless pure.* The VM
   allocates `vm->globals` fresh per `execute_program_observed` call and
   seeds it from the serialized initializers (`vm.c:278-283`; array
   initializers must be zero, `lir.c:557`); `Program` itself holds no
   cell values. With no reachable store, every load observes exactly
   that initializer — a function of the artifact bytes only. This keeps
   read-only static tables (the only array globals that exist) usable
   in config data.
3. *The condition is decidable before execution.* The scan (§4) runs to
   completion over the whole closure before the evaluator executes
   anything, so "no reachable store anywhere" is known statically. A
   per-global analysis (load of *g* pure iff *g* itself is never stored)
   is unnecessary: any reachable store is already banned on its own.
4. *Invariant dependency (must not regress silently):* this allowance
   rests on fresh-init-per-execution (`vm.c:282-283`) and on no other
   opcode writing `vm->globals`. If a future VM persists globals across
   evaluations, or a new opcode/host path writes them, this decision
   must flip to banning `OP_GLOBAL_LOAD` outright. The test
   `P_GLOBAL_LOAD_ONLY` (evaluate twice, same result, initializer
   unchanged — cf. `GLOBAL_RESET`, `tests/verifier.c:557`) guards it.

Rejected alternatives: *allow loads unconditionally* (unsound —
a callee's store would be observable through an entry load); *ban loads
unconditionally* (sound but overbroad — it rejects read-only tables
whose values are artifact constants, for no effect gained).

## 4. Reachability: transitive `OP_CALL` closure from entry

Algorithm (runs inside `verify()`, after all structural checks — §7):

1. Seed a worklist with `p->entry` (not function 0; entry is validated
   at `lir.c:512-515`). `visited[]` marks each function once, so
   self-recursion and mutual recursion terminate.
2. Pop functions FIFO (queue, discovery order ⇒ deterministic
   first-error, §8). For each, scan `code[0 .. code_count)` in pc order:
   - banned opcode (§2) ⇒ fail immediately with that instruction;
   - `OP_CALL` ⇒ enqueue `i.a` if unvisited. `i.a` is an *immediate*
     function index — the IR has no indirect/function-pointer calls —
     already range-checked (`lir.c:663`). The closure is therefore
     exact: no dynamic dispatch can escape it.
3. Functions never enqueued are never scanned for purity. An uncalled
   function containing `OP_WRITE_BYTE` is pure-irrelevant (contrast
   §5 for hosts). Note `verify()` still *structurally* validates every
   function, called or not (`lir.c:566` loop) — purity adds its own,
   narrower reachability on top.

Granularity decision: **function-level reachability, all pcs scanned.**
Dead instructions inside a reachable function (after `OP_RETURN`, behind
an unconditional jump, in a never-taken branch) still count, and an
`OP_CALL` in dead code still pulls in its callee. This is deliberately
conservative and matches the existing verifier's posture (it type-checks
every pc, `lir.c:589`, and even rejects SSA values defined only on
unreachable paths, `lir.c:712-720`). Pruning by the intra-function CFG
(`successors()`, `lir.c:421`; `dataflow()` seen-set) would be sound but
buys little — constant-dead branches are still CFG-reachable — and would
couple the scan to dominance analysis. Constant false positives
(e.g. `if (false) write_byte(…)`) are accepted for `.lnix`; see §10.

Bounds: `function_count ≤ 256` (`L_MAX_FUNCTIONS`, checked `lir.c:512`)
so `visited`/queue are fixed-size stack arrays `[L_MAX_FUNCTIONS]` —
no heap allocation, no longjmp-leak path, enqueue-once bounds the queue.
The scan reads only `functions[i]`, `code[pc]`, `i.a` for `OP_CALL`, and
`p->host_count`; it must not dereference host entries or use `OP_CALL`'s
`b/c` argument-vector fields (already validated, `lir.c:665-671`).

## 5. Host trailer: any declared host ⇒ impure

**If `p->host_count > 0`, pure verification fails before the closure
scan — regardless of whether any `OP_HOST_CALL` is reachable, and
regardless of host names.**

The trailer (count + per-host name/result/params, written
`bytecode.c:85-92`, read `bytecode.c:190-199`) is the artifact's
*capability declaration*: lowering appends an entry for every
host-extern, called or not (`lir.c:329-349`). For a pure artifact we
require self-containment — no external names at all — rather than
trusting reachability to excuse a declared-but-unused host. This is
stricter than the I/O wrappers (in-program functions, inert when
uncalled; §4) on purpose: §2's `OP_HOST_CALL` ban exists for the
*reachable* case, and this rule is defense-in-depth that needs no
call-graph correctness for hosts. The scan checks only the count; it
never compares names (crafted duplicate/spoofed names are irrelevant —
the existing loader/verifier don't de-duplicate trailer names either,
cf. checks at `lir.c:525-531`).

Known false positive, accepted: a source program that merely *declares*
an unused extern gets `host_count > 0` after lowering and is impure for
`.lnix`. `.lnix` sources must not declare externs; dead-extern stripping
in the compiler is out of scope (§10). Note the asymmetry is in the
artifact, not the scan: trailer entries cannot exist without being
serialized intent.

Ordering: structural host validation (`lir.c:524-531`) still happens
first, so a malformed trailer (e.g. count > 256, bad types) reports as
invalid bytecode, while a well-formed trailer reports as impure. Both
are exit 65; the message differs (§8) and tests distinguish them.

## 6. Crafted-bytecode coverage

Threat model: the `.lnix` evaluator loads *untrusted* `.lbc` bytes
(magic-selected at `main.c:125`, whatever the filename/`--mode` says).
The scan is safe against it because of ordering and index discipline:

- **Structural first, purity second.** `read_bytecode` parses with
  bounds checks, rejects trailing data (`bytecode.c:200`), then calls
  `verify()` (`bytecode.c:201`). The purity pass runs only at the tail
  of `verify()` after every index it might use has been validated:
  entry/table limits (`lir.c:512-516`), per-function limits
  (`lir.c:570`), unknown opcode (`lir.c:591`), callee range
  (`lir.c:663`), host range (`lir.c:675`), global shape (`lir.c:636-639`).
  A crafted `OP_CALL` to function 999 therefore fails structurally —
  the closure never indexes `functions[999]`.
- **Effects must survive structural typing to be the scan's problem.**
  Each ban case in §9 is built *otherwise-valid* (typed registers,
  dominating definitions) so only purity rejects it — otherwise the
  test would prove nothing about the scan.
- **Hiding spots covered:** effect in a depth-≥2 callee; effect inside a
  lowered intrinsic/host wrapper reached by `OP_CALL`; effect after
  `OP_RETURN`/dead branch in a reachable function (§4); store hidden in
  a callee or as an array/postfix store (`lir.c:116-128` emit
  `OP_GLOBAL_STORE` for `++` on statics); host capability with no call
  at all (§5); entry at index ≠ 0 with the impure function at 0
  (guards a hardcoded-0 bug); trailer count patched in bytes (cf.
  trailer-offset derivation in `tests/hostcall.c:317-352`).
- **Rename/mode bypass:** purity must be selected by *evaluation
  intent*, not by extension. LBC magic wins over `--mode`/extension
  (`main.c:125`, `docs/MODES.md:23-29`), so a pure-eval verb on
  `evil.lbc` (or an impure `.lbc` renamed `.lnix`) must still set the
  flag (§7). Extension alone must never *clear* it.
- **In-memory crafted `Program`** (verifier fixtures): scan reads only
  within validated `function_count`/`code_count`; fixtures allocate
  exactly those bounds, so an over-read would be a test-visible fault
  under the sanitizer target, not silent UB in production loading.

## 7. Where the flag lives

**Decision: a `bool require_pure` field on `Context`
(`l.h:43-54`, beside `step_limit`), read at the tail of `verify()`;
selected by the CLI's `.lnix`/eval dispatch in `main.c`.** Default
`false` (all existing `calloc` contexts — `main.c:117`, every test —
keep today's behavior bit-for-bit).

Why this shape:

- `verify(ctx, p)` (`l.h:310`) is already the single choke point for
  both load paths: source (`main.c:134`, after `lower`) and bytecode
  (`bytecode.c:201`, inside `read_bytecode`). One tail check in
  `verify()` covers both, and a caller that sets the field cannot
  forget a second step (the failure mode of a standalone
  `check_pure()` that the evaluator must remember to call).
- It requires **no signature changes**: `read_bytecode(ctx, data, size)`
  and all existing `verify(ctx, p)` call sites in `tests/verifier.c`,
  `tests/hostcall.c`, `tests/faults.c`, `tests/fuzz.c` are untouched.
  A `verify(ctx, p, pure)` parameter would have to be threaded through
  `read_bytecode` too, breaking every embedder/test caller — more
  places to forget, not fewer.
- Precedent: embedders already tune behavior through `Context`
  (`step_limit`, `l.h:50`; host bindings, `l.h:51-53`). The field is
  *not* serialized: no `Program` flag, no bytecode version bump
  (format/IR unchanged). The same artifact can be `check`/`run`ne
  impure today and pure-checked by the evaluator tomorrow — policy is
  per-load, which is correct.
- CLI trigger: `main.c` sets `ctx->require_pure = true` after context
  creation (`main.c:117-120`), when the resolved mode is `nix` **or**
  the verb is the future pure-eval verb, and never clears it afterward
  (§6 rename-proofing). The existing mode gate (`main.c:126`, `nix`
  accepts no verb yet, `main.c:25`) still runs first; purity applies
  only once a verb/mode combination actually loads a program. When the
  evaluator verb lands, this is a two-line dispatch change; until then
  the scan is exercised directly by `tests/verifier.c` (§9).
- Caveat, documented for embedders: `Context` is reusable, so the flag
  is sticky across loads on one context. The CLI uses one program per
  process; embedders toggling between pure and impure loads on a shared
  `Context` must reset the field explicitly. (Execution entry points
  `execute_program_*` do not re-verify — `docs/BYTECODE.md:117` already
  requires a verified `Program`; the evaluator's contract is to load
  *through* `verify`/`read_bytecode` with the flag set, never to
  hand-build a `Program` and execute it directly.)

## 8. Error format and exit code

All purity failures go through `fail()` (`common.c:9-20`): message to
stderr, `ctx->status` defaults to **65** (`common.c:18`), `longjmp` to
the caller's `setjmp` (`main.c:120`) — the process exits 65 via
`main.c:146-149` without executing anything. Status 65 deliberately
matches existing invalid-bytecode/mode-gate failures. It is **not** 64
(usage), 70 (VM trap, `vm.c:18` — purity is pre-execution), or 74 (I/O).

Templates (`<file>` is `ctx->filename`; line/column printed only when
nonzero, `common.c:11`):

```
<file>: error: impure LIR/bytecode: host functions are not allowed in pure evaluation (N host(s) declared)
<file>:<line>:<col>: error: impure LIR/bytecode: <opname> is not allowed in pure evaluation (function f<idx>, pc <pc>)
```

- `<opname>` ∈ `io.read_byte`, `io.write_byte`, `io.write_string`,
  `io.write_error`, `host.call`, `global.store` (reuse `inspect()`'s
  vocabulary, `bytecode.c:210-216`). Prefix `impure LIR/bytecode:`
  parallels the structural `invalid LIR/bytecode:` (`lir.c:369`) so the
  two 65s are distinguishable by substring in tests.
- First-error determinism: host-trailer check first (§5), then BFS
  closure order with pcs ascending (§4). A program with several
  violations always reports the same one.
- No raw names in messages: function/host *names* from crafted bytes
  may contain newlines/control bytes (only NUL is rejected,
  `bytecode.c:17-19`) — log injection. Indices (`f<idx>`, `pc`, host
  count) only. For source-lowered programs the helper sets
  `ctx->filename` to the offending function's `source_path` before
  failing, mirroring `lir.c:568`, and uses the instruction's own
  line/column (token positions from lowering, `lir.c:28`). For loaded
  bytecode `source_path` is null and the input filename is used;
  crafted line/column values are printed as-is (numeric, bounded by
  the `:%u:%u` format — no injection surface).
- A `OP_GLOBAL_LOAD` never produces an error under §3: if a store
  exists it is reported at the store.

## 9. Test matrix (`tests/verifier.c`)

Follow the existing suite pattern (`check_io`/`check_global_array`,
`tests/verifier.c:992-1047`, `1109-1128`): a new `P_*` enum +
`check_pure(which, serialized)` run **twice per case** — `verify(ctx, p)`
directly, and serialized through `write_bytecode`/`read_bytecode` — to
prove the bytecode path (`bytecode.c:201`) enforces identically. Each
case uses a fresh `calloc` context with `require_pure` set explicitly;
assert `ctx->status` (0 pass / 65 reject); for pass cases also execute
and expect the fixture's `42` with `ctx->allocated` unchanged (no leak
from the scan — stack arrays, §4). Message-format assertions live at
CLI level (status-only in-process, since `fail()` writes stderr
uncaptured, as all existing suites accept). Extend the final count
printf (`tests/verifier.c:1241`) with `P_COUNT`.

| ID | Fixture (otherwise structurally valid) | Pure? | Expected |
| --- | --- | --- | --- |
| `P_OPCODE_TABLE` | loop `op` in `0..OP_COUNT-1`: minimal valid program per §2 disposition (reuse `host_fixture` `tests/verifier.c:112-124`, `io_fixture` `:972-991`, `global_fixture` `:125-129` shapes) | per table | status matches table; guards future-opcode classification |
| `P_OFF_IO`, `P_OFF_HOST`, `P_OFF_GLOBAL_STORE` | flag **off**: reachable read/write, host call + trailer, global store | n/a | 0 (opt-in; regression guard — existing `I_*`/`HOST_*`/`GLOBAL_*` suites) |
| `P_CONST_CALC` | entry const/add/return | yes | 0, executes 42 |
| `P_CALL_PURE` | entry → helper returns 42 | yes | 0 |
| `P_SELF_CALL`, `P_CALL_CYCLE`, `P_LONG_CHAIN` | recursion / A→B→A / 256-function chain (needs a generated fixture beyond `Fixture`'s 2 functions, `tests/verifier.c:29-50`); last variant's final fn reads a byte | yes / yes / yes+no | 0 / 0 / 0 then 65 at final fn |
| `P_ENTRY_NOT_ZERO` | `entry=1`, f0 uncalled contains write; and inverse (entry=1 impure) | yes / no | 0 / 65 |
| `P_UNCALLED_IO_FN` | uncalled fn with valid read/write body; entry pure | yes | 0 (closure, not whole-program ban) |
| `P_IO_WRAPPER` | entry calls wrapper `LOAD;WRITE_STRING;RETURN` (mirrors `lir.c:356-359`) | no | 65, `io.write_string` at wrapper pc |
| `P_READ_ENTRY`, `P_WRITE_BYTE_ENTRY`, `P_WRITE_ERROR_ENTRY` | single banned op in entry, isolated from `io_fixture` | no | 65 each, distinct opname |
| `P_WRITE_DEPTH2` | entry→f1→f2(write) | no | 65 |
| `P_DEAD_AFTER_RETURN` | `CONST r0; RETURN r0; WRITE_BYTE r0` in entry (structurally valid dead pc, cf. `lir.c:712`) | no | 65 (conservative §4) |
| `P_DEAD_CALL` | `RETURN` before `CALL` impure helper in entry | no | 65 (dead call still enqueues) |
| `P_GLOBAL_LOAD_ONLY` | scalar load, return it (42) | yes | 0; execute ×2 same result, `globals[0].initial` unchanged (guards §3 invariant) |
| `P_GLOBAL_LOAD_ARRAY` | array load `c=1`, no store (zero-init) | yes | 0 |
| `P_GLOBAL_LOAD_IN_CALLEE` | load only in called helper | yes | 0 |
| `P_GLOBAL_STORE_SCALAR` | store in entry | no | 65, `global.store` |
| `P_GLOBAL_STORE_ARRAY`, `P_GLOBAL_POSTINC` | indexed store (`c=1`); load/add/store sequence (`lir.c:125-128` shape) in callee | no | 65 |
| `P_GLOBAL_LOAD_AND_STORE` | entry loads g0, callee stores g0 (or g1) | no | 65 at the store |
| `P_GLOBAL_STORE_UNREACHABLE_FN` | store only in uncalled fn; entry loads | yes | 0 |
| `P_LOCAL_MUTATION` | slot `STORE`/`LOAD`, `OP_CLEAR` local array, `FIELD_STORE` — no globals | yes | 0 (local state ≠ effect) |
| `P_STRING_OPS`, `P_STRUCT`, `P_SWITCH`, `P_TRAP_ARM` | pool length/index/equality; struct make/field; switch; `OP_TRAP` on one arm | yes | 0 (trap is execution semantics, not impurity) |
| `P_HOST_TRAILER_ONLY` | `host_count=1` valid entry, no `OP_HOST_CALL` anywhere | no | 65, host-trailer message, N=1 |
| `P_HOST_TRAILER_UNCALLED` | trailer + uncalled host-wrapper fn containing `OP_HOST_CALL` | no | 65, trailer message (precedence §5) |
| `P_HOST_CALL_REACHABLE` | `host_fixture` with call in entry | no | 65, trailer message (not `host.call`) |
| `P_HOST_DUP_NAMES` | `host_count=2`, identical names, no calls | no | 65, N=2 (names ignored §5) |
| `P_HOST_BOUND_BUT_PURE_PROG` | pure program, `ctx` hosts bound via `l_bind_host` (`vm.c:256`) | yes | 0 (binds are embedder-side; trailer is program-side) |
| `P_BAD_CALL_INDEX` | pure on, `OP_CALL a=999` | — | 65 **structural** "unknown callee" (`lir.c:663`), no crash — scan never reached |
| `P_BAD_HOST_INDEX` | pure on, `host_count=0`, `OP_HOST_CALL a=0` | — | 65 structural "unknown host function" (`lir.c:675`) |
| `P_UNKNOWN_OPCODE` | pure on, `op == OP_COUNT` | — | 65 structural "unknown opcode" (`lir.c:591`) |
| `P_BAD_ENTRY_PURE` | pure on, `function_count=0` / `entry` OOB | — | 65 structural `lir.c:512` |

Crafted-bytes cases (serialized arm + `check_bytes`-style, cf.
`tests/verifier.c:571-581`; offsets derived from layout in
`bytecode.c:79-92`, not magic numbers):

| ID | Mutation of a valid pure `.lbc` | Expected |
| --- | --- | --- |
| `P_BYTES_ENTRY_PATCH` | header entry (`bytecode.c:104`) patched to an impure fn index | 65 impure; patched OOB ⇒ 65 structural |
| `P_BYTES_HOST_COUNT` | trailer count patched to `L_MAX_HOSTS+1` (cf. `tests/hostcall.c:348`) | 65 structural host limit (`bytecode.c:191`) |
| `P_BYTES_HOST_APPEND` | valid host entry appended, count 0→1, exact EOF | 65 impure, trailer (§5) |
| `P_BYTES_TRUNCATED_TRAILER` | file ends after functions (no trailer) / trailing byte | 65 structural (`bytecode.c:200`), purity not reached |
| `P_BYTES_OPCODE_PATCH` | one instruction's opcode byte patched `OP_CONST`→banned op with operands kept structurally valid | 65 impure at that pc (dual-checks offset derivation via `inspect`-style layout) |

CLI/integration cases (added with the evaluator verb, `tests/run.sh`
mode-matrix style): impure `.lbc` renamed `.lnix` and impure `.lbc`
under a pure-eval verb both exit 65 with the `impure LIR/bytecode:`
substring and **empty stdout** (nothing executed); pure program exits
with its result; `l check x.lbc` (flag off) on the same impure bytes
still exits 0 — proving opt-in per-load policy (§7).

## 10. Non-goals and deferred refinements

- **Evaluator interface** (verb name, `.lnix` syntax/result encoding,
  trap propagation): owned by the evaluator design, not this note. This
  note only fixes *where* purity is enforced for it.
- **CFG/dead-code pruning** (§4) and **per-global load refinement**
  (§3): sound weakenings, deferred until a real `.lnix` corpus shows
  false positives. Both must keep §5's trailer rule unchanged.
- **Dead-extern stripping** at compile time so unused externs don't
  poison `host_count` (§5): compiler work, not scan work.
- **Source-level purity lint** for `.lnix` text: unnecessary — lowering
  to IR makes one bytecode-level scan authoritative for both source
  and crafted-bytecode inputs.
- **Resource policy** beyond existing step/depth/memory limits: purity
  does not bound time; the evaluator inherits `L_MAX_STEPS` /
  `ctx->step_limit` semantics (`vm.c:93`, `l.h:50`).

## 11. Implementation checklist (future slice, not this note)

1. `bootstrap/stage0/l.h`: add `bool require_pure;` to `Context`
   with a one-line comment (§7).
2. `bootstrap/stage0/lir.c`: static purity helper (banned-opcode
   predicate + name table for §8) called at the tail of `verify()`
   after the per-function loop (`lir.c:724`), gated on the flag;
   stack `visited`/queue; host-count check first.
3. `bootstrap/stage0/main.c`: set the flag in the future
   `nix`/eval dispatch (§7); no change until that verb lands.
4. `tests/verifier.c`: `P_*` suite per §9 (dual serialized arms).
5. `tests/run.sh`: CLI rename/mode cases per §9 once the verb exists.
6. Docs: link this note from `docs/MODES.md`'s `nix` roadmap entry;
   add one paragraph to `docs/BYTECODE.md` §Verification noting
   per-load purity policy. No bytecode/IR version bump.

Acceptance: `make test` green with all flag-off suites unchanged;
every `P_*` reject case exits 65 pre-execution (empty stdout at CLI
level); every `P_*` pass case executes to the fixture result.
