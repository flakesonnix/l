# Phase 2 audit: crafted-bytecode safety of string host signatures

Scope: `bootstrap/stage0/lir.c` verifier, `bootstrap/stage0/vm.c` execution,
`bootstrap/stage0/bytecode.c` loader entry point, and the host ABI in
`bootstrap/stage0/l.h`. Code was not modified for this audit.

Threat model: `.lbc` bytes are untrusted and reach the VM through
`read_bytecode`, which ends in `verify(ctx, p)`
(`bootstrap/stage0/bytecode.c:98-202`, verify call at `:201`). Embedders are
expected to supply a verified `Program` to `execute_program*`
(`docs/BYTECODE.md:114-119`); executing a hand-built unverified `Program`
bypasses the loader/verifier entirely and is out of scope. Host bindings are
embedder-supplied native code: trusted to be the code that runs, but not
assumed bug-free. A host that returns garbage is a buggy host; the question
is whether the VM turns that into memory unsafety, and whether crafted
bytecode alone (with contract-conforming hosts) can forge an invalid string
cell.

## Verdict

| Area | Result |
| --- | --- |
| VM dereferences of string cells | **Pass.** Every interpreter dereference goes through bounds-checked `vm_string` (`bootstrap/stage0/vm.c:33-42`). No out-of-bounds read of the pool or dynamic table was found. |
| `OP_CONST` / global string initializers | **Pass.** Both reject out-of-range, negative, and dynamic-encoded (`0x8000_0000…`) cells at verify time. Crafted bytecode cannot mint a dynamic cell itself. |
| `OP_HOST_CALL` argument marshal | **Low** (conditional Medium, §5). Raw cells are handed to the host unvalidated, including dynamic cells inside struct fields. Safety depends on the documented `string_view`-only contract. |
| `OP_HOST_CALL` result copy | **Low** (§6). No validation at `memcpy`; invalid cells are caught only at first dereference, if ever. No memory unsafety in the current VM because sinks re-check, but the "verified ⇒ string values are valid" invariant does not hold after a buggy host return. |
| Overall | **No Critical/High memory-safety finding against crafted bytecode** under the verified-program + conforming-host assumptions. The two Low findings are trust-boundary/integrity issues at the host ABI. |

Severity key used below: Critical/High = crafted bytecode can corrupt memory
in the VM; Medium = memory unsafety reachable only via a plausible embedder
pattern the documentation does not fully foreclose; Low = no memory unsafety
in the VM, but silent wrong behaviour, delayed diagnostics, or reliance on
host discipline.

## 1. What the verifier now allows

`scalar_type` includes `TY_STRING` unconditionally, and `value_type` is
scalar-or-valid-struct (`bootstrap/stage0/lir.c:386-391`). Consequences:

- Host table: `result != TY_VOID` must satisfy `value_type`, every parameter
  must satisfy `value_type` (`lir.c:524-531`). So `TY_STRING` host
  parameters/results are admitted, as are structs containing string fields
  (struct field types must be scalar, which includes string:
  `lir.c:540-549`).
- `OP_HOST_CALL` itself is exactly typed: host index in range, arity equals
  `parameter_count`, argument vector in range, each argument register type
  equals the declared parameter type, result register type equals the
  declared result (`lir.c:674-685`). The same exactness holds for `OP_CALL`
  (`lir.c:662-673`), loads/stores (`lir.c:630-635`), globals
  (`lir.c:636-639`), struct make/field/field-store (`lir.c:618-629`).
- String-typed slots/registers/results/globals are admitted everywhere a
  scalar is (`lir.c:560, 569-587`), but string *arrays* are rejected both
  for slots (`lir.c:579-581`) and globals (`lir.c:555-556`). A string value
  therefore only ever occupies scalar slots, scalar globals, registers, and
  struct fields — each exactly one 32-bit cell.

Types guarantee *interpretation*, not *cell validity*. The verifier never
proves a `TY_STRING` register holds an in-range cell; that invariant is
established only for the two static producers (§3) and is re-established
dynamically at each sink (§2) — except across the host boundary (§5–§6).

## 2. Every VM site that dereferences a string cell

A grep of `bootstrap/stage0/vm.c` for `program->strings`, `dyn_strings`,
`vm_string`, `.bytes`, `.length` finds exactly these dereference sites.
All interpreter sinks resolve through `vm_string`:

```c
static IrString vm_string(Vm *vm, Instruction i, int32_t value) {   // vm.c:33-42
    uint32_t cell = (uint32_t)value;
    if (cell & UINT32_C(0x80000000)) {
        uint32_t index = cell & UINT32_C(0x7fffffff);
        if (index >= vm->dyn_count) trap(vm, i, "invalid dynamic string");
        return vm->dyn_strings[index];
    }
    if (cell >= vm->program->string_count) trap(vm, i, "invalid string value");
    return vm->program->strings[cell];
}
```

Encoding: a cell with bit 31 set is dynamic (`0x8000_0000 | index`); anything
else is a pool index. Negative `int32_t` values therefore take the dynamic
branch (`INT32_MIN` ⇒ dynamic index 0). Both branches bounds-check before
indexing; `dyn_count == 0` traps on any dynamic cell before touching the
(possibly null) `dyn_strings` array, and `string_count == 0` traps on any
pool cell. `trap` sets status 70 and longjmps (`vm.c:17-20`).

| # | Opcode(s) | Site | Guard before dereference |
| --- | --- | --- | --- |
| 1 | `OP_STRING_LENGTH` | `vm.c:127` | `vm_string(...).length` — resolved, then `.length` read |
| 2 | `OP_STRING_INDEX` | `vm.c:128-132` | `vm_string` at `:129`; byte index re-checked against resolved `string.length` at `:130` before `string.bytes[R(i.b)]` at `:131` |
| 3 | `OP_WRITE_STRING`, `OP_WRITE_ERROR` | `vm.c:143-146` | shared case; `vm_string` at `:144`, then `write_stream(bytes, length)` |
| 4 | `OP_EQ`, `OP_NE` | `vm.c:178-181` | only when `f->registers[i.a] == TY_STRING`; *both* operands resolved via `vm_string` (`:180`) before `string_equal` (`bootstrap/stage0/common.c:128-130`) runs `memcmp` |

Notes:

- Site 4 evaluates both `vm_string` calls as arguments to `string_equal`, so
  a bogus cell on either side traps before any comparison; there is no
  valid-side shortcut and no false equality between two identical bogus
  cells. (C argument evaluation order is unspecified, but both calls trap on
  a bogus cell, so the observable result is a trap either way.)
- `string_equal` itself (`common.c:129`) does
  `a.length == b.length && !memcmp(a.bytes, b.bytes, a.length)`; it is only
  reachable with already-resolved `IrString`s from site 4 (and from
  compile-time constant folding in `constants.c:53`, which operates on the
  verifier-checked pool, not runtime cells).
- Resolved lengths are trustworthy: pool entries are capped at
  `L_MAX_STRING` bytes each and `L_MAX_STRING_BYTES` total by both the
  loader (`bytecode.c:134-143`) and the verifier (`lir.c:516-523`), and pool
  bytes are loader-owned copies (`copy_text`, `common.c:75-79`, allocates
  `length + 1`); dynamic entries are capped at `L_MAX_STRING` by
  `host_intern` (`vm.c:45`). Empty strings have non-null bytes in both
  tables (pool: `copy_text(…, 0)` allocates 1 byte; dynamic: `vm.c:47`
  allocates `length ? length : 1`).

The only other places that read `program->strings` / `dyn_strings` in the VM
are the two host helpers, which are *not* interpreter sinks:

- `host_view` (`vm.c:52-66`) is a deliberate, bounds-checked mirror of
  `vm_string` for host code: same bit-31 split, same `>= dyn_count` /
  `>= string_count` tests, but returns `-1` instead of trapping. It is safe
  itself; its caller must check the return value (§5).
- `host_intern` (`vm.c:43-51`) appends after checking
  `length > L_MAX_STRING || dyn_count >= L_MAX_STRINGS` and growing the
  array with the tracked, fail-stop `reserve` (`common.c:60-73`). It returns
  `0x8000_0000 | dyn_count++`, i.e. a currently-valid dynamic cell, or
  `UINT32_MAX` on cap failure.

No other VM code dereferences string bytes. In particular the copy
instructions in §4 move cells without interpreting them.

**Finding F1 (Info/Pass): all VM string dereferences are bounds-checked at
the point of use.** This is what makes the deferred validation in §6
memory-safe.

## 3. Static producers: `OP_CONST` and global initializers

### `OP_CONST` into a string register (`lir.c:598-604`)

```c
if (f->registers[i.dst] == TY_STRING && i.a >= p->string_count)
    invalid(ctx, "invalid string constant");
```

`i.a` is the unsigned instruction field (`l.h:219`), and `string_count` is
already capped at `L_MAX_STRINGS` (1024) by `lir.c:516` / loader
`bytecode.c:112-113` before this loop runs. Therefore:

- `a == string_count` (first invalid pool index) is rejected;
- `a == 0x8000_0000` (dynamic cell 0), `a == 0x7fff_ffff`, and
  `a == UINT32_MAX` (−1) are all `>= string_count` and rejected — crafted
  bytecode cannot encode a dynamic cell, or any negative cell, via
  `OP_CONST`;
- with an empty pool, even `a == 0` is rejected (`0 >= 0`);
- the destination register index itself is bounds-checked by the generic
  `defines()` pre-pass at `lir.c:592-596` before `registers[i.dst]` is read.

The VM side (`vm.c:97-99`) converts the unsigned operand to the defined
two's-complement bit pattern, but for string destinations the verifier has
already reduced the reachable values to valid pool indices.

### Global string initializers (`lir.c:550-565`, seeded at `vm.c:278-283`)

```c
if (g->type == TY_STRING && (uint32_t)g->initial >= p->string_count)
    invalid(ctx, "invalid string global initializer");
```

`initial` is a signed `int32_t` (`l.h:233`, decoded by `get_signed`,
`bytecode.c:148`). Cast to `uint32_t`, negative initializers (`-1`,
`INT32_MIN` = dynamic 0) become huge and are rejected, as is
`initial == string_count`, and any initializer when the pool is empty.
String globals must be scalar: array globals are restricted to
int/bool/byte (`lir.c:555-556`) and array initializers must be zero
(`lir.c:557`).

At execution, `execute_program_observed` zero-allocates the global cell
storage and seeds each global from `p->globals[n].initial` (`vm.c:278-283`).
Runtime `OP_GLOBAL_LOAD`/`OP_GLOBAL_STORE` (`vm.c:100-117`) copy the raw
cell with no re-validation — but the verifier restricts the stored source to
a `TY_STRING`-typed register (`lir.c:638-639`), so a global can only become
bogus by being stored a bogus cell that originated elsewhere (§6). The
seeded value itself is always a valid pool index, and `Program` metadata is
never mutated by the VM (the running copy lives in `vm->globals`), so no
dynamic cell can persist across executions through a global: each run
re-seeds from the verified static initializer and starts with
`dyn_count == 0` (`vm.c:275-277`).

### No other forge path

No other opcode converts bits *into* a string register: arithmetic requires
`TY_INT` sources/destination (`lir.c:651-653`), `OP_TO_BYTE`/`OP_TO_INT`
require int↔byte (`lir.c:605-607`), comparisons produce bool, string ops
produce int/byte. The only producers of `TY_STRING` register values are
`OP_CONST` (checked), `OP_LOAD`/`OP_GLOBAL_LOAD`/`OP_FIELD` (copies),
`OP_CALL`/`OP_HOST_CALL` results (propagate/produce), and zero-filled
storage (`allocate` is `calloc`, `common.c:26-44`; registers `vm.c:77`,
slot elements `vm.c:85`). Dataflow dominance (`lir.c:439-508`, uses at
`:477-504`) forces slot loads to be preceded by a store/parameter, so a
verified program cannot launder an *uninitialised* string slot — but cell
`0` from zero-fill is still a possible value (pool index 0, or invalid if
the pool is empty), which is exactly the host-result hole in §6.4.

**Finding F2 (Info/Pass): crafted bytecode with conforming hosts cannot
forge an invalid string cell.** `OP_CONST` and globals only ever produce
valid pool indices; dynamic cells enter only from `host_intern`, and bogus
cells only from a host writing them into its result buffer.

## 4. Propagation sites (copy without interpretation)

These move raw cells between registers, slots, globals, struct fields, and
frames. None dereferences the string, so none can fault on a bogus cell —
and none cleans one up:

| Mechanism | Site |
| --- | --- |
| `OP_GLOBAL_LOAD` / `OP_GLOBAL_STORE` | `vm.c:100-117` |
| `OP_LOAD` / `OP_STORE` (whole-value `memcpy`, width cells) | `vm.c:148-166` |
| `OP_STRUCT` (assemble from argument registers) | `vm.c:118-120` |
| `OP_FIELD` / `OP_FIELD_STORE` (single cell at field offset) | `vm.c:121-122` |
| `OP_CALL` argument marshal + callee parameter seeding | `vm.c:193-205`, `:86-88` |
| `OP_RETURN` result copy | `vm.c:226-230` |
| `OP_HOST_CALL` argument marshal / result copy | `vm.c:206-225` (§5–§6) |

Consequence: once a bogus cell exists (only via §6), crafted bytecode can
store it in slots/globals/struct fields, pass it across calls, and return
it to callers indefinitely. It stays inert until a §2 sink or a host
`string_view` interprets it.

## 5. `OP_HOST_CALL` argument marshal, including struct string fields

Mechanics (`vm.c:206-225`):

- `cells` sums `width(register type)` over the argument registers (`:213`),
  where `width` is `field_count` for structs and 1 otherwise (`vm.c:30-32`).
  A `TY_STRING` width is exactly 1 cell; a struct containing string fields
  occupies `field_count` contiguous cells, fields in declaration order
  (register layout at `vm.c:72-76`, assembled by `OP_STRUCT` at `:118-120`).
- Each argument register's cells are `memcpy`'d verbatim into a fresh
  `arguments` buffer (`vm.c:214-216`) and handed to the host together with
  `program`, `arg_cells`, a `result` buffer, and the `intern_string` /
  `string_view` helpers (`vm.c:219`; ABI at `l.h:254-271`).
- **No validation happens at marshal.** A pool index, a dynamic-encoded cell
  (`0x8000_0000 | i`), or a bogus cell (from §6, stored in a slot/global/
  struct field) is copied byte-for-byte. Dynamic cells in struct fields are
  preserved opaquely across `OP_STRUCT`/`OP_FIELD`/`OP_FIELD_STORE`/
  `OP_LOAD`/`OP_CALL` copies, which is the intended pass-through: dyn
  indices are execution-global (append-only table, `vm.c:43-51`), not
  per-frame, so copies never need re-encoding.

Who checks, then? The host, via `string_view` (`vm.c:52-66`, §2), which is
bounds-checked and returns `-1` for bogus cells. Both in-tree string hosts
do this correctly (`host_len`, `tests/hostcall.c:105-112`; `host_shout`,
`:113-132`). The documentation states the contract explicitly: resolve a
parameter cell "only via `call->string_view`" and it may be a dynamic cell
when produced by an earlier host result (`docs/BYTECODE.md:144-149`; echoed
at `l.h:262-269`).

Residual risk is entirely a host-side contract risk:

- A host that indexes `call->program->strings[cell]` directly (the
  pre-dynamic-string pattern) will read wildly out of bounds
  (`0x8000_0000 | i` as a pool index) the first time crafted bytecode feeds
  it a dynamic cell — which it can now do legitimately, either directly
  (result of a string host passed to the next host: covered scalar-wise by
  `tests/hoststrings.l:5`) or inside a struct field. That crash/UB is in
  embedder code that violates the documented contract, not in the VM.
- A host that calls `string_view` but ignores a `-1` return and uses the
  (unwritten) out-params is likewise host UB.
- A host that mis-computes struct field offsets (the ABI flattens structs;
  `l.h:257`) may pass an `int` cell to `string_view`. That is still safe —
  worst case it resolves to a wrong-but-valid string or returns `-1` — so
  offset confusion is an integrity bug, not a memory bug, *provided* the
  host goes through `string_view`.

**Finding F3 (Low; conditional Medium).** The VM performs no string
validation when marshaling host arguments, scalar or struct-field. With
contract-conforming hosts this is safe and by design. For embedders whose
hosts predate dynamic cells and index the pool directly, newly-permitted
string/struct host signatures turn a previously impossible input (dynamic
cell reaching a host) into a host-side out-of-bounds read. Mitigations if
the embedder wants defence in depth: validate string arguments (and struct
string fields) with the §2 predicate before dispatch and trap at the
`OP_HOST_CALL` instead of handing a bogus cell to the host; or keep the
contract and audit hosts. Note the VM already traps a *missing* binding
(`vm.c:209-211`) and a nonzero host return (`vm.c:220`), so a conforming
host that propagates `string_view` failure gives a clean status-70 trap.

A related maintainability note: `vm_string` (`vm.c:33-42`) and `host_view`
(`vm.c:52-66`) duplicate the encoding/bounds logic with different failure
modes (trap vs. `-1`). They agree today; a future edit to one (e.g. a new
cell encoding) that misses the other would silently unsound the host
boundary. **Info:** factor one shared resolver/predicate.

## 6. Host result `memcpy`: validation deferred to first use

Mechanics (`vm.c:217-222`):

```c
uint32_t result_cells = host->result == TY_VOID ? 0 : width(vm->program, host->result);
int32_t *result = result_cells ? allocate(vm->ctx, result_cells * sizeof(*result)) : NULL;
HostCall call = { vm->program, arguments, cells, result, binding->userdata, vm, host_intern, host_view };
if (binding->fn(&call)) trap(vm, i, "host function failed");
if (result) memcpy(&R(i.dst), result, result_cells * sizeof(int32_t));
```

For a scalar string result, `result_cells == 1`; for a struct result it is
`field_count`, so every string field of a struct result is equally
unchecked. `allocate` is zero-filling (`common.c:32`), and on a zero host
return the buffer is copied into the destination register **unconditionally
and unvalidated** — no pool/dyn range check, no bool/byte/enum range check
(the latter is pre-existing for all host results). Whatever the host wrote
becomes a `TY_STRING` (or struct-field) value in the guest.

A buggy or sloppy host can therefore return, for a string result/field:

1. a valid dynamic cell from `intern_string` — intended;
2. a valid pool index written directly, bypassing `intern_string` — works,
   resolves like any pool string;
3. a bogus pool index (`999999`, or `== string_count`);
4. a bogus dynamic cell (`0x8000_0400` with few/no dynamic strings, or
   `INT32_MIN` = dynamic 0 with an empty dynamic table);
5. the `intern_string` failure sentinel `UINT32_MAX` stored as the result
   (the docs warn hosts to treat it as failure and return nonzero instead,
   `docs/BYTECODE.md:161-163`; the in-tree `host_shout` does,
   `tests/hostcall.c:129-130`, but nothing enforces it);
6. nothing at all (return 0 without touching `result`) — the destination
   gets cell `0`: pool string 0 if the pool is non-empty (silently wrong
   content), or an invalid cell if the pool is empty. Partial struct fills
   have the same per-field behaviour for unfilled string fields.

### Consequences of deferring validation to first use

a. **No VM memory unsafety today.** Each §2 sink re-resolves the cell
   through `vm_string` at use time, so a bogus result traps (status 70,
   "invalid string value" / "invalid dynamic string") instead of
   dereferencing. The safety argument is "every sink re-checks", not
   "values are valid". Any future opcode or helper that interprets a string
   cell without going through `vm_string`/`string_view` would immediately
   become an out-of-bounds read on this input — the invariant is fragile
   and currently only implicit.

b. **Trap attribution and timing.** The failure surfaces at the consuming
   instruction (length/index/write/equality), which may be many
   instructions — and several side-effecting host calls, writes, and global
   stores — after the offending `OP_HOST_CALL`. Diagnostics blame the sink
   line, not the host return. If the cell is instead fed to a conforming
   host, `string_view` returns `-1` there and (if the host propagates it)
   the trap is "host function failed" at that later call (`vm.c:220`).

c. **Silent acceptance if never dereferenced.** A bogus string that is only
   stored (`OP_STORE`, `OP_GLOBAL_STORE`, `OP_STRUCT`/`OP_FIELD_STORE`,
   `OP_CALL` argument, `OP_RETURN`) and never sunk — e.g. defined by the
   call and then ignored while the function returns a constant — lets the
   program run to a successful exit with an invalid value in flight. §4
   lists all the propagation paths; all are raw copies.

d. **Time-varying validity of dynamic cells (aliasing).** Dynamic validity
   is evaluated against `dyn_count` *at the moment of use*, and
   `dyn_count` only grows during an execution. A cell `0x8000_0000 | k`
   returned while `dyn_count <= k` is bogus at copy time, but if later
   `intern_string` calls push `dyn_count` past `k`, the same bits become a
   *valid* cell naming whichever string was interned at index `k`. Crafted
   bytecode plus a host that returns a not-yet-interned index (or garbage
   that happens to look like one) can thus be silently "upgraded" to a real,
   possibly unrelated string instead of trapping. Bounds: indices
   `>= L_MAX_STRINGS` (1024) can never become valid, because `host_intern`
   refuses to grow past the cap (`vm.c:45`); indices in
   `[dyn_count, 1024)` are the aliasing window. Static pool indices do not
   have this property (`string_count` is fixed for the execution). The same
   applies across executions: a dynamic cell cached by a host from a
   previous run is meaningless in a fresh `Vm` (`vm.c:275`) until the new
   run interns up to that index — then it aliases the new run's string.
   Conversely, a cell valid when returned stays valid and unchanged for the
   rest of the execution: entries are append-only, indices are never
   reused, and `reserve` growth copies the `IrString` structs while the
   byte buffers are separate allocations (`vm.c:46-49`, `common.c:69`), so
   growth does not dangle earlier cells.

e. **Zero-fill confusion** (item 6 above): an untouched result is cell 0.
   With a non-empty pool this is indistinguishable from legitimately
   returning pool string 0 — wrong-content, not a trap. Validation at copy
   time would not catch this case either (0 is in range); only a "host must
   fill" discipline does.

f. **No partial-write hazard at the sink itself.** A trapping
   `OP_WRITE_STRING`/`OP_WRITE_ERROR` resolves (and traps) before
   `write_stream` is called (`vm.c:144-146`), so a bogus cell never emits a
   partial string; only earlier, unrelated output has already escaped
   (see b).

g. **Proper hosts contain the problem.** A host that checks
   `intern_string`/`string_view` results and returns nonzero makes the VM
   trap at the call (`vm.c:220`) before the `memcpy` ever runs. The
   deferred-validation exposure exists only for hosts that return 0 with a
   bogus buffer — i.e. it needs a host bug to trigger, and crafted bytecode
   alone cannot create the bogus cell (F2).

**Finding F4 (Low).** Host string results (scalar and struct fields) are
copied into guest state without validation; invalid cells are caught only
at first dereference, may be silently accepted if never dereferenced (c),
and not-yet-valid dynamic cells may later alias a real string (d). No
memory unsafety in the current VM (F1), but the fix is cheap and removes
the fragile implicit invariant: before the `memcpy` at `vm.c:221`, check
each string cell of the result (scalar, or each `TY_STRING` field of a
struct result) against the *current* pool/dynamic counts using the same
predicate as `host_view`, and trap at the `OP_HOST_CALL` on failure. That
also closes (c) and (d). It does not close (e) (in-range-but-wrong 0), and
it would newly reject a host that intentionally returns a future dynamic
cell — which no correct host can do, since `intern_string` is the only
source of valid dynamic cells and returns already-interned indices.

Adjacent observation (out of strict scope, same root cause): non-string
host result fields get no validation either, and unlike strings they are
never re-checked at use — e.g. a bogus `byte` struct field reaching
`OP_WRITE_BYTE` is silently truncated by the cast at `vm.c:140` (whose
comment assumes verifier-range values), and a bogus enum/bool compares raw.
Only the string case has a trapping re-check; that asymmetry is worth a
decision, but it is not a string-signature regression.

## 7. Existing test coverage (what is already pinned)

- Verifier/static string cases (`tests/verifier.c`): fixture at
  `:812-834`; `OP_CONST` at/above count, `UINT32_MAX`, and empty pool
  (`T_CONST_HIGH/NEGATIVE/EMPTY`, `:907-914`); global initializer at count,
  negative, empty pool (`T_GLOBAL_HIGH/NEGATIVE/EMPTY`); string limits
  (count/length/total bytes); internal `OP_CALL` with string param/return
  (`T_CALL`, `:855-860`); struct make/field/field-store with a string field
  including global store + `OP_STRING_LENGTH` (`T_FIELD/T_FIELD_STORE`,
  `:861-880`), run both directly and through bytecode round-trip (`:1201`);
  type-mismatch rejections for arithmetic/negate/order/branch/switch/store/
  call/return/field (`:915-941`); string arrays rejected (`T_ARRAY`,
  `G_STRING` at `:1087`).
- I/O strings (`tests/verifier.c:972-991`): `OP_WRITE_STRING` /
  `OP_WRITE_ERROR` with a valid pool string only.
- Host strings, happy path (`tests/hostcall.c:262-276`,
  `tests/hoststrings.l:5`): scalar pool param → `host_len`; scalar
  `intern_string` result → `OP_WRITE_STRING`, chained as a parameter to
  another host (dynamic pass-through), and `OP_EQ` against a pool string.
  `hostcall.l:8` also covers empty-string intern + length.
- Host bogus results (`tests/hostcall.c:133-176, 278-297`,
  `tests/hostbogus.l:3`): mode 0 invalid dynamic result and mode 1 invalid
  pool result (`999999`) both trap status 70 — but the fixture consumes the
  result only via `s.length`, i.e. sink #1 only, immediately after the call.
  Modes 2/4 check `string_view` returns `-1` (host then returns nonzero);
  modes 3/5 check `intern_string` cap/overlong sentinel handling inside the
  host. No mode stores the sentinel as a successful result.
- Fuzz graph model (`tests/fuzz.c:3151-3169`): valid pool strings through
  slots/globals/const/index/length/write — no `OP_HOST_CALL`, no dynamic
  cells, no bogus cells (there is no `OP_HOST_CALL` in `tests/fuzz.c`).
- Corrupt-bytecode host trailer mutations (`tests/hostcall.c:345-353`):
  host count and parameter count only — not host result/parameter *types*.

Current tree status: the `hostcall` and `verifier` test binaries build and
pass (verifier reports 334 IR cases plus truncation/format mutations).

## 8. Missing test cases

Ordered by the finding each would pin. "Bogus values" below means at least:
`string_count` (boundary), `999999`-style large pool index, `-1` /
`UINT32_MAX` (intern sentinel), `0x8000_0000 | k` for `k == dyn_count`
(boundary), `INT32_MIN` (dynamic 0 with empty table), and `-2`.

1. **Sink matrix for bogus host results (F4a/F1).** Host returns each bogus
   value (scalar string result); consume it with each sink separately —
   `OP_STRING_LENGTH` (covered today only for two values), `OP_STRING_INDEX`
   (with a valid index register, so the string check is what fires),
   `OP_WRITE_STRING`, `OP_WRITE_ERROR`, `OP_EQ`/`OP_NE` with bogus on the
   left, on the right, and both sides. Expect trap 70 at the sink, no
   crash. Run under ASan/UBSan.
2. **Propagation matrix (F4c, §4).** Bogus host result → (a) slot
   `OP_STORE`/`OP_LOAD` → sink; (b) `OP_GLOBAL_STORE`/`OP_GLOBAL_LOAD` →
   sink, including across an `OP_CALL`; (c) `OP_STRUCT` + `OP_FIELD` →
   sink; (d) `OP_FIELD_STORE` into a struct slot + `OP_LOAD` + `OP_FIELD`
   → sink; (e) `OP_CALL` argument → callee sink; (f) callee `OP_RETURN` →
   caller sink. Expect trap 70 at the eventual sink.
3. **Never-dereferenced bogus result (F4c).** Bogus result stored to a
   global/slot, function returns a constant: pin today's behaviour
   (successful exit) or the post-fix behaviour (trap at the call) —
   either way it must be an explicit expectation, not an accident.
4. **Sentinel stored as success (F4 item 5).** Host calls `intern_string`
   past the cap (or overlong), ignores the `UINT32_MAX` return, stores it
   in `result[0]`, returns 0; fixture dereferences. Expect trap 70.
   (Today modes 3/5 only test a host that *checks* the sentinel.)
5. **`string_view` results inside the host (F3).** (a) Direct string
   parameter carrying a bogus cell (produced by a prior bogus host, then
   passed on): conforming host gets `-1`, returns nonzero → trap 70
   "host function failed". (b) Host that ignores `-1` and returns 0: pin
   whatever the VM then does (completes, or traps at a later sink).
6. **Struct-with-string-field host calls (F3, §5) — currently untested in
   both directions.** Fixture `struct P { string s; int n; }` (or similar):
   (a) pool string in field → host verifies via `string_view` at the right
   offset; (b) dynamic string (result of a prior string host) placed in the
   field → host resolves it; (c) bogus cell in field → `string_view` `-1`
   path; (d) host returns `P` with an `intern_string`'d field → guest
   `OP_FIELD` + length/write/equality; (e) host returns `P` with bogus
   pool/dynamic/sentinel field → trap at sink (and, post-fix, at the call);
   (f) multi-field struct where an `int` field's value numerically equals a
   valid pool/dyn index, passed to a host that (incorrectly) views the
   wrong offset — pin that the VM-side behaviour stays safe (wrong string
   or `-1`, never a crash).
7. **Host not filling its result (F4e).** Host returns 0 untouched:
   (a) scalar string, empty pool → trap at sink; (b) scalar string,
   non-empty pool → resolves to pool 0 (pin this); (c) struct result with
   the string field left zero-filled while other fields are set, both pool
   cases.
8. **Direct pool return (F4 item 2).** Host writes a valid pool index
   directly (no `intern_string`) → guest dereference succeeds. Pin as
   accepted behaviour.
9. **Future-dynamic aliasing (F4d).** Host A returns `0x8000_0000 | 1`
   while `dyn_count <= 1`; bytecode then calls a host that interns two
   strings; then dereferences A's cell. Today it resolves to the second
   interned string (pin), post-fix it must trap at A's call. Companion:
   host returns `0x8000_0000 | 1024` (== cap) → can never become valid →
   trap at sink regardless of later interning.
10. **Dynamic stability across table growth (§6d).** Intern a string, park
    its cell in a struct field and a global, intern enough further strings
    to force several `reserve` doublings (`common.c:60-73`), then deref the
    parked cell: content must be unchanged. Also boundary: cell for index
    1023 (last valid) dereferences; index 1024 traps.
11. **Cross-execution reuse (§6d).** Execute once, capture a dynamic cell
    (via a host), execute the same program again with a host that returns
    the captured bits: with no interning in run 2 it must trap at the sink;
    after run 2 interns past that index it aliases run 2's string (pin or
    post-fix trap). Also confirm globals re-seed to the verified pool
    initializer in run 2 even if run 1 stored a dynamic cell into them.
12. **Verifier / crafted-bytecode acceptance for string host signatures
    (§1).** Through `read_bytecode` (not just in-memory `verify`):
    host param/result `TY_STRING` accepted; `TY_VOID`/`TY_AUTO`/out-of-range
    struct/enum host param and result types rejected (65); `OP_HOST_CALL`
    arity, argument-vector bounds, argument type mismatch (string vs int,
    string vs struct-with-string-field, struct-with-string vs
    struct-with-int — same width, different type), and result-type mismatch
    rejected. Existing `HOST_PARAM_TYPE` covers only a `TY_VOID` int-host
    parameter (`tests/verifier.c:516, 523`).
13. **Patched-bytecode mutations (F2/F3).** Starting from a string-host
    `.lbc`: patch host trailer result type int→string (operand types now
    mismatch → 65, not a crash); patch an `OP_CONST` string operand to
    `0x8000_0000` and to `string_count` → 65 (today `UINT32_MAX` is covered
    in-memory, the dynamic boundary through the loader is not); patch a
    scalar string global's initializer to `INT32_MIN` → 65 (today `-1` and
    `== count` are covered in-memory); patch a struct field type
    int→string in a host signature and confirm verifier type-checks the
    flattened call accordingly.
14. **Empty-pool edge (F4/F1).** Program with `string_count == 0` and a
    string host: host returns cell `0` → sink traps; host returns a valid
    `intern_string` cell → sink succeeds (dynamic path with empty pool).
    The verifier side (const/global with empty pool) is already covered.
15. **Observer/diagnostic pin (F4b, optional).** For a trap deferred from a
    host result to a later sink, assert status 70 and that the trap's
    instruction position is the sink's — so a future move to copy-time
    validation shows up as a deliberate test change.

## 9. Bottom line

Crafted bytecode cannot corrupt VM memory through string cells: the two
static producers are range-checked, there is no int→string forge, and every
interpreter dereference re-checks both the pool and dynamic tables
(`vm.c:33-42, 127-146, 178-181`). The soft spots are at the host ABI, both
Low: arguments (including struct fields) are handed over raw and rely on
hosts honouring the `string_view` contract (F3), and results are copied
without validation so bogus cells live in guest state until first use —
with silent acceptance, delayed traps, and a future-dynamic aliasing quirk
as the consequences (F4). Validating string results (and optionally
arguments) at the `OP_HOST_CALL` copy/dispatch points, plus the test matrix
in §8, would close both without changing the wire format.
