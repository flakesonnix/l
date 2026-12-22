# Security Review — Dynamic String Transfer (`vm_string` / `host_intern` / `host_view`)

Scope: the uncommitted dynamic-string feature on `feat/hostcall-bc110` —
`bootstrap/stage0/vm.c` (`vm_string`, `host_intern`, `host_view`, `OP_HOST_CALL`),
`l.h:254-271` (`HostCall`), the semantic allowance in
`semantic.c:99-114` (`check_intrinsic`), and the verifier's acceptance of
`TY_STRING` in host signatures (`lir.c:524-531`, `lir.c:674-685`).
Read-only review; no code was modified. Verified by running the existing
`tests/hostcall.c` suite (passes) and a scratch probe harness (outside the
repo) driving hand-built, `verify()`-approved `Program`s through
`execute_program_io` — i.e. exactly what a crafted `.lbc` looks like after
`read_bytecode` (`bytecode.c:201` calls `verify`).

## Threat model

1. **Untrusted program** (crafted `.lbc`): must be confined to VM traps (70).
   It declares host names/signatures in bytecode; the embedder binds native
   functions **by name only**.
2. **Benign-but-buggy host** (embedder native code): trusted not to corrupt
   the host process directly, but its mistakes (forgetting to fill `result`,
   returning a raw integer, retaining a cell/pointer) should trap, not
   silently corrupt program state. A malicious host is out of scope — it can
   already scribble through `result`, cast away `args` constness, or crash.
3. **Embedder reusing one `Context`** across executions: per-execution limits
   must actually reset per execution.

Headline: **no memory-unsafe string dereference was found in the VM** — every
dereference goes through a bounds-checked resolver (good). The weaknesses are
at the host boundary: result cells are accepted unvalidated, cells have no
execution epoch, signatures are not bound to the embedder's expectation, and
the dynamic table's memory is never returned to the `Context` accounting.

## Findings summary

| # | Finding | Severity* | Probe |
|---|---------|-----------|-------|
| F1 | `OP_HOST_CALL` copies host `result` cells into registers with no validation (string/enum/bool/byte, incl. struct fields); zero-filled results silently alias pool[0] | Medium (High if a bound host treats cells as indices/lengths) | P1, P5, P6 |
| F2 | Dynamic cells carry no execution epoch — a cell retained by a host from execution N silently aliases a *different* string in execution N+1 | Medium | P2 |
| F3 | `string_view` pointers and the captured `HostCall` (`impl` = stack `Vm*`) are retainable past the call: stale reads, and post-execution `intern_string`/`string_view` dereference a dead stack frame | Medium (buggy host) | code |
| F4 | Dynamic-table exhaustion: no dedup, no aggregate byte budget (vs pool's 1 MiB), and up to ~64 MiB of dyn allocations are retained in the `Context` arena after execution ends — a second execution on the same `Context` OOMs | Medium | P3 |
| F5 | Binding is by name only (`l.h:317`, `vm.c:209-210`): crafted bytecode can redeclare a bound name's signature (e.g. `int→int` host redeclared `string→string`); verifier only checks bytecode-internal consistency; duplicate host names pass `verify` | Medium | P5 |
| F6 | `host_intern` allocation failure `longjmp`s **through the host frame** (`fail`, `common.c:19`), skipping host cleanup; capacity errors return a graceful sentinel, OOM does not | Medium-Low | P4 |
| F7 | Helpers don't guard `NULL` args: `host_intern(call,NULL,n>0)` crashes in `memcpy` (`vm.c:48`); `host_view(...,NULL,NULL)` dereferences (`vm.c:64`) | Low | code |

\* Conditional on threat model above.

---

## F1 — Host result cells are unvalidated at the boundary (forged cells)

**Where:** `vm.c:217-222`. `result` is allocated, handed to the host, and on
return `memcpy`d into the destination register(s) verbatim:

```c
if (binding->fn(&call)) trap(vm, i, "host function failed");
if (result) memcpy(&R(i.dst), result, result_cells * sizeof(int32_t));
```

No check is made against the declared result type (`host->result`: scalar or
struct, `lir.c:527`). Everything the verifier guarantees about *other*
producers of string/enum/bool/byte cells — `OP_CONST` bounds
(`lir.c:600-603`), string-global initials (`lir.c:563`), enum membership
(`lir.c:392-398`) — is bypassed for host results.

**Consequences, by cell kind:**

- **String (scalar):** an out-of-range forged cell (dyn index ≥ count, pool
  index ≥ `string_count`, or the `UINT32_MAX` intern sentinel stored by a
  buggy host) is *not* caught here. It traps later, at first dereference, via
  `vm_string` (`vm.c:37,40`) — safe, but late and at a misleading site. An
  *in-bounds* forged cell is indistinguishable from a legitimate one and
  silently aliases another string:
  - P5: an int-style host bound to a `string→string` signature returned
    `args[0]+42 = 42`; the program read pool[42] (length 42) with no trap.
  - P1 (below): a host that fills nothing aliases pool[0].
- **String (struct field):** `lir.c:545` allows `TY_STRING` struct fields, and
  structs flatten to `width` cells (`vm.c:30-32,217`). P6: host returned a
  struct with string field `0x80000400` and int field `7`; the program read
  only the int field and **executed successfully (result 7)** — the forged
  cell escaped into registers, and from there can be stored to a global/slot
  (`vm.c:116,122,160`), returned (`vm.c:227`), or marshalled into a later
  host call, all without validation. Only a `vm_string` dereference stops it.
- **Enum/bool/byte:** forged enum values propagate (verifier's
  `enum_value` check never re-runs; a `switch` on them falls to
  default/`unhandled switch value` trap, `vm.c:245`). A forged `byte` of e.g.
  999 reaches `OP_WRITE_BYTE`, which truncates via `(unsigned char)` cast
  (`vm.c:140`, comment claims "Verified byte values are in 0..255" — false
  for host-produced byte registers). A forged `bool` of 2 behaves as true in
  `OP_BRANCH` (`R(i.a) != 0`).

**Uninitialized-result question (asked explicitly): there is no garbage
leak.** `allocate` is `calloc` (`common.c:32`), so the result buffer
(`vm.c:218`), registers (`vm.c:77`), slots (`vm.c:85`), globals (`vm.c:282`),
and call argument buffers (calloc + full `memcpy`, `vm.c:196-201,214-216`)
are all zero-initialised or fully overwritten. Probe P1 confirms the actual
failure mode is deterministic **zero**, which is worse than garbage for
debugging: a host returning 0 without touching `result` makes a string
result silently become pool[0] — P1 with pool `["hello"]` returned length 5
with no trap (P1b with an empty pool trapped `invalid string value`, the
only reason today's code notices at all). Partially-filled struct results
are likewise indistinguishable from legitimate zero fields.

**Mitigations:**

1. Validate result cells after the host returns, before the `memcpy`
   (`vm.c:221`), by walking the declared result type (scalar, or struct
   fields one level — verifier restricts struct fields to scalars,
   `lir.c:545`): string cells via a non-trapping form of the `vm_string`
   predicate; bool ≤ 1; byte ≤ 255; enum membership (small loop mirroring
   `lir.c:392-398`). On failure, `trap(vm, i, "host returned invalid result cell")`.
   This converts late/misleading traps and silent aliasing into a callsite
   trap, and stops forged cells from entering globals/slots at all.
2. Poison the result buffer before the call (`memset(result, 0xFF, …)`) so a
   host that fills nothing is caught by (1) for every validated type
   (`0xFFFFFFFF` is an invalid string/bool/byte cell; for enums it is
   invalid unless −1 is a declared member — document that hosts must fill
   every cell either way). `int` fields cannot be poison-detected; that is
   acceptable since any int32 is valid.
3. Defence in depth: also validate string *argument* cells at marshal time
   (`vm.c:212-216`). With (1) in place every legitimate producer is already
   validated (const/global `lir.c:602,563`; host results by (1)), so this
   only guards verifier bugs and unverified in-memory `Program`s.

**Tests to add** (extend `host_bogus` modes in `tests/hostcall.c:134-176`,
which today cover only deref-time traps and sentinel handling):
no-fill host for string result with non-empty pool (must trap at callsite,
not alias pool[0]); sentinel `UINT32_MAX` stored as result; forged string
field in a struct result whose field is never read (P6 shape — must trap);
forged enum/bool/byte results (bool 2, byte 999, undeclared enum value);
partially-filled struct result.

## F2 — Dynamic cells persist (silently) across executions

**Where:** encoding is tag bit + 31-bit index (`vm.c:35-38,50`); each
execution builds a fresh stack `Vm` with `dyn_count = 0` (`vm.c:275`), and
globals are re-initialised from pool initials (`vm.c:282-283`), so a dyn
cell stored in a *global* correctly dies with the execution. But a cell
retained by the **host** (in `userdata`, a cache, a log — anywhere native)
is just a `uint32_t` with no epoch. Probe P2: run 1's host interned `"AAAA"`,
retained `0x80000000`, returned it; run 2 (same `Context`) interned
`"BBBBBBBB"` first (dyn[0] in run 2), then returned the retained cell — the
program printed `BBBBBBBB`. If run 2 has fewer dyn strings it traps instead;
either way the cell's meaning changed under the holder. The docs say the
cell "stays valid for the rest of the execution" (`docs/BYTECODE.md`), but
nothing enforces that boundary, and "opaque handle I cached in my state" is
a natural host-side mistake.

**Mitigation:** add an execution epoch to the encoding now, while the
feature is uncommitted. Only 10 bits are needed for the index
(`L_MAX_STRINGS` = 1024, `l.h:26`): e.g. bits 30..10 = generation
(21 bits), bits 9..0 = index, bit 31 = tag. Keep a per-`Context` generation
counter incremented in `execute_program_observed`, stash it in the `Vm`,
and require it to match in both `vm_string` and `host_view`. The
`UINT32_MAX` sentinel remains invalid under any generation. Nested
executions each get their own `Vm` generation, so they cannot alias each
other either.

**Test:** P2 shape as a regression test — retained cell replayed in a second
execution must trap (`invalid dynamic string`), even when the second
execution has interned enough strings to make the old index in-range.

## F3 — `string_view` / `HostCall` lifetime: retainable pointers, dangling `impl`

**Where:** `host_view` returns a borrowed pointer (`vm.c:64`); docs already
say "valid only during the call" (`l.h:267-269`). Reality is worse in both
directions:

- **Longer than documented:** dyn byte copies are separate `allocate`s that
  are *never freed* (see F4), and pool bytes live in the `Context` arena, so
  a retained `bytes` pointer keeps working after the call and after the
  execution — silently returning stale data from a dead execution — until
  `cleanup()` (`common.c:56-58`) frees the arena, after which it is a UAF.
  (One genuinely safe property: within a call, pointers survive later
  `intern_string`s in the same call, because `reserve` moves only the
  `IrString` table, not the byte copies, `vm.c:46-49`.)
- **Dangling `impl`:** `HostCall.impl` is `&vm` where `vm` is a stack local
  of `execute_program_observed` (`vm.c:275,219`). A host that copies the
  whole `HostCall` struct and calls `intern_string`/`string_view` on it
  after execution dereferences a dead stack frame — a write-UAF in
  `host_intern` (`vm.c:46` via `reserve` on a garbage `dyn_cap`). Same for
  retained `args`/`result` pointers (documented, unenforced). Note the
  clearing-on-exit fix is awkward: traps `longjmp` *past* the epilogue
  (`vm.c:287`), so a stack flag is never cleared on the trap path — a
  heap/`Context`-resident generation (as in F2), bumped on execute entry
  and in `trap()`, is the robust form.

**Mitigations:** generation-stamp the `HostCall` (new field) and have both
helpers reject stale stamps with the existing sentinel/`-1` (this also
fixes F2 if the stamp is the cell epoch's sibling). Freeing dyn storage at
execution end (F4) additionally turns retained-pointer misuse into a
detectable UAF under ASan instead of a silent stale read — preferable.

**Tests:** host retains `HostCall` and calls `intern_string` after execution
→ must return `UINT32_MAX`, ASan-clean; host retains a `string_view`
pointer across executions and re-reads it via a second call's fresh view of
its retained *cell* → F2 test above.

## F4 — Dynamic-table exhaustion and accounting

**Where:** `host_intern` (`vm.c:43-51`) caps entry count at
`L_MAX_STRINGS` (1024) and per-string length at `L_MAX_STRING` (65535), but:

- **No dedup.** The pool interner dedups by content (`semantic.c:326`);
  `host_intern` appends unconditionally. A *program* that loops calling a
  benign string-returning host with the same input (10M-step budget,
  `l.h:38`) burns one slot per call and traps at 1025 — program-triggered
  exhaustion of a shared per-execution resource, no host bug needed.
- **No aggregate byte budget.** The pool is capped at
  `L_MAX_STRING_BYTES` = 1 MiB total (`lir.c:518-523`, `bytecode.c:139-141`;
  semantic `semantic.c:328`). Dyn strings can reach 1024 × 65535 =
  67,108,860 bytes (~64 MiB) in one execution, from a single host call
  (interning consumes no VM steps, so the step limit does not bound this).
- **Never freed.** `execute_program_observed` releases only globals/offsets
  (`vm.c:287`); the dyn table array and every byte copy stay charged to
  `ctx->allocated` until `cleanup()`. Probe P3: one execution interning
  1024 × 65535 B left `ctx->allocated` **67,124,224 bytes higher** after
  returning successfully; a second identical execution on the same
  `Context` then failed with the 128 MiB limit (`common.c:27-30`,
  status 65). This contradicts the documented "128 MiB per execution"
  (`docs/BYTECODE.md`) — the budget is per-`Context`-lifetime for dyn
  strings. Short executions accumulate too. The CLI hides this (one execute
  per `Context`, `main.c:120-148`); `tests/hostcall.c` hides it (fresh
  `Context` per case).

**Mitigations:**

1. Free the dyn table and copies at execution end. The normal path is
   `vm.c:287`; the trap path `longjmp`s past it, so wrap `run` in an inner
   `setjmp` inside `execute_program_observed` that frees dyn storage (and
   globals) and re-`longjmp`s to the caller's saved `jmp_buf`. Alternatively
   allocate dyn storage with plain `malloc/realloc` outside the arena for
   the same reason. (Trap-path retention until `cleanup()` is the minimum
   acceptable fallback — but then document it and reset the *accounting*.)
2. Add a dyn byte budget mirroring the pool (`vm->dyn_bytes`, cap
   `L_MAX_STRING_BYTES`), returning `UINT32_MAX` beyond it.
3. Dedup in `host_intern` (linear scan with `string_equal`; 1024 entries is
   small — worst-case compare cost is bounded by the byte budget in (2)).

**Tests:** after a successful execution that interns, `ctx->allocated`
returns to its pre-execution value; the same execution runs twice on one
`Context` (P3 shape, smaller sizes); a program looping a shout-style host
2000× with identical input completes (dedup) or traps cleanly at the byte
budget; same assertions after a *trapping* execution.

## F5 — Signature confusion: binding by name, bytecode declares the marshal contract

**Where:** `l_bind_host(ctx,name,fn,userdata)` (`l.h:317`) registers no
signature; dispatch is `strcmp` on name (`vm.c:209-210`). The verifier
checks that call sites match the *bytecode's own* `IrHost` declaration
(`lir.c:674-685`, widths derived from it at `vm.c:213,217`) — so typed
marshal is internally consistent for verified bytecode — but nothing ties
the declaration to what the bound native function expects. Probe P5 (above)
is the benign case; the symmetric case is a string-expecting host bound to
a name a crafted `.lbc` redeclares as `int→int`: it receives a pool index
as an "int" and returns an int that the VM copies into a string register.
Any host that treats a cell as an index/length into its own tables (legacy
style, pre-`string_view`) rather than calling `string_view` can be driven
out of bounds *in the host process* by crafted bytecode — the one path
where an untrusted program reaches native code with attacker-chosen cells.
Related: `verify` does not reject duplicate host names (the source lowerer
does, `lir.c:332`; the hosts loop at `lir.c:524-531` has no such check), so
crafted bytecode can declare the same name twice with different signatures
and first-match dispatch (`vm.c:210`) picks one.

Note the boundary condition for all marshal claims: `execute_program_*`
does not itself call `verify` (`vm.c:273`); safety relies on callers
(`main.c:127-134`, `bytecode.c:201`) having verified. An embedder executing
a hand-built unverified `Program` is outside the model — worth stating in
the API docs, or calling `verify` in `execute_program_observed`.

**Mitigations:** add `l_bind_host_sig` (result type + parameter types;
compare structurally — scalar kind, or struct field kinds recursively,
since struct type IDs are per-program) stored in `HostBinding`; preflight
every `Program` host against its binding at execute start and trap (70)
before any host runs on mismatch. Add the duplicate-host-name check to
`verify`'s hosts loop. Keep legacy `l_bind_host` as "unchecked" if needed,
but document it as such.

**Tests:** P5 must trap "host signature mismatch" with the host function
never invoked (assert a flag); patch a compiled `.lbc` host trailer
`int→string` (the roundtrip corruption harness in `tests/hostcall.c:307-355`
already patches host-count/parameter-count — extend it) and execute against
an int-binding; duplicate-name bytecode rejected by `verify` (status 65).

## F6 — `host_intern` OOM `longjmp`s through the host frame

**Where:** `host_intern` → `reserve`/`allocate` → `fail` → `longjmp`
(`vm.c:46-47`, `common.c:19,26-36`). This unwinds straight through the
calling host function: its cleanup never runs. Probe P4: with the 128 MiB
counter near the limit, a host that set `stage=1`, called
`intern_string`, then would set `stage=2` and `free` its scratch buffer was
left at `stage=1` — the buffer leaked (cf. `tests/hostcall.c:122-127`,
`malloc`ed text freed only after `intern_string` returns), and any lock or
C++ destructor in the host is bypassed. Docs already warn that *traps*
longjmp through frames, but an OOM inside a VM helper is VM-initiated: the
host cannot convert it to its own nonzero return. Inconsistent with the
graceful path: length/count overflow returns `UINT32_MAX` (`vm.c:45`) while
memory overflow longjmps (and with status 65, not the VM-trap 70 — see P3/P4).

**Mitigation:** give the helper a non-longjmping allocation path:
pre-check headroom (`ctx->allocated` vs limit for the copy plus table
growth) and return `UINT32_MAX` before allocating, or add a
`try_allocate` variant (`calloc` failure → `NULL` → sentinel) used by
`host_intern`/`reserve`-for-dyn. Hosts then handle it like other capacity
errors (return nonzero → clean trap 70 with host cleanup done).

**Test:** allocation-failure injection (the `tests/faults.c`
`--wrap=calloc` harness is the model): host interns under a failing
allocator → helper returns sentinel, host cleanup flag is reached, status
70 not 65, no leak under ASan.

## F7 — NULL arguments crash the helpers

**Where:** `vm.c:48` (`memcpy(copy, bytes, length)` with `bytes == NULL`,
`length > 0`) and `vm.c:64` (`*bytes = …` with a NULL out-pointer). A buggy
host segfaults the embedder instead of receiving `UINT32_MAX`/`-1`.
Severity is Low — the host is native code and can crash anyway — but the
helpers are presented as the *safe* way to handle cells, and two one-line
guards (`if (length && !bytes) return UINT32_MAX;` / check both
out-pointers) make them actually safe to call defensively. Add `host_bogus`
modes for both.

---

## Coverage audit — dereferences are complete (positive result)

Every `program->strings` use in `vm.c` is inside the two resolvers
(`vm_string` pool branch `vm.c:41`; `host_view` pool branch `vm.c:62`).
Grep confirms no other direct pool dereference exists in the VM. All
consumers go through them:

| Consumer | Site | Guard |
|----------|------|-------|
| `OP_STRING_LENGTH` | `vm.c:127` | `vm_string` bounds (`vm.c:37,40`) |
| `OP_STRING_INDEX` | `vm.c:129-131` | `vm_string` + index `< length` (negative → huge `uint32` → trap) |
| `OP_WRITE_STRING` / `OP_WRITE_ERROR` | `vm.c:143-146` | `vm_string`; zero-length guarded in `write_stream` (`vm.c:23`) |
| `OP_EQ` / `OP_NE` (string) | `vm.c:179-181` | both sides via `vm_string`; byte-wise `string_equal` (`common.c:129`), so pool↔dyn equality works |
| Host `string_view` | `vm.c:52-66` | same predicates, returns −1 instead of trapping |

Empty strings are safe throughout: pool bytes come from `copy_text`
(NUL-terminated allocation, `common.c:75-79`, `bytecode.c:142`) and dyn
empties allocate 1 byte (`vm.c:47`), so `memcmp`/index never see NULL.
Crafted bytecode cannot mint an out-of-range string cell on its own
(verified programs): `OP_CONST` string indices are `< string_count`
(`lir.c:602`, which also excludes the dyn tag bit since count ≤ 1024),
string-global initials likewise (`lir.c:563`), there is no int→string
conversion (`lir.c:605-607`), and the bytecode reader enforces pool length
and byte caps before `verify` (`bytecode.c:137-142`). The only unvalidated
mint is F1's host result. Non-dereferencing cell moves (global/slot/field
store, return, host marshal) are raw copies by design — their safety is
exactly F1's provenance argument.

One robustness note: `vm_string` (`vm.c:33-42`) and `host_view`
(`vm.c:52-66`) duplicate the same predicate. Refactor to one non-trapping
resolver `resolve_string(vm, cell, &out)` used by both, so a future fix
(epoch check, F2) cannot land in only one place.

The semantic allowance itself (`semantic.c:99-114`) introduces no new hole:
non-`std.io` externs may now declare string/struct-of-string signatures,
`std.io` intrinsics remain exact-signature (`semantic.c:93-110`), and
string expressions (`.length` `semantic.c:409-412`, indexing
`semantic.c:441-444`) lower to the covered opcodes above. `verify` is the
sole gate for bytecode, which F5 addresses.

## Suggested fix order

1. F1 result validation + poison (closes forged-cell ingress, incl. struct
   fields and the zero-fill alias).
2. F4 dyn freeing at execution end (inner-`setjmp` wrapper) — also makes
   F3 pointer misuse detectable instead of silently stale.
3. F4 byte budget + dedup; F6 non-longjmp allocation in `host_intern`.
4. F2 epoch encoding + F3 generation-stamped `HostCall` (share the
   generation plumbing; do before the encoding ossifies).
5. F5 signature registry + duplicate-host check in `verify`.
6. F7 NULL guards; single-resolver refactor.

All are contained in `vm.c`/`l.h`/`lir.c` plus tests; none changes the
`.lbc` format (dyn cells never serialise) or source syntax.

## Step-2 disposition

Status of F1–F7 against the Step-2 security + capabilities work now
in the working tree (`bootstrap/stage0/vm.c`, `lir.c`, `l.h`,
`main.c`; see [Host calls](../BYTECODE.md#host-calls) and
[CLI bindings](../BYTECODE.md#cli-bindings-l-run)). The findings above
are the historical record and are superseded by this table where they
conflict; F3/F5/F6/F7 were updated in this Step-2 pass (typed
bindings, `copy_string`, intern arena, `NULL` guards).

| # | Disposition | Reason |
|---|-------------|--------|
| F1 | **Fixed** | Result cells are type-checked before the `memcpy` into registers (`validate_value`, `vm.c:81-97`, called at `vm.c:270`): `bool` ≤ 1, `byte` ≤ 255, enum membership, string resolution (pool range or current-epoch dynamic), recursing into struct fields. Cells are poison-filled with `-1` before the call (`vm.c:266`), so an unfilled typed result traps instead of aliasing pool[0]. Documented limits: `int` cells admit every value including `-1`, so an unfilled `int` is indistinguishable — hosts must fill every result cell; likewise an enum declaring `-1` as a member validates the poison itself. |
| F2 | **Fixed** | Dynamic cells now encode `tag\|epoch<<23\|index` (bit 31 tag, bits 30..23 epoch, bits 22..0 index). The epoch is incremented per execution on the `Context` (`l.h:51`, `vm.c:333-334`; 8-bit, wrapping 255→1) and checked in both `vm_string` (`vm.c:36-37`) and `host_view` (`vm.c:105`): a foreign-epoch cell is invalid (`string_view`/`copy_string` −1, VM trap 70) even if its index is in range. |
| F3 | **Partially fixed** | Fixed half: the `copy_string` owned-copy API landed (`host_copy`, `vm.c:60-75`; `l.h:271-273`): it copies a cell's bytes into caller storage (return count, or −1), and that copy is caller-owned and retainable after the call — the safe alternative to retaining a borrowed pointer. Remaining caveat, contract-only: retention of the `HostCall` itself, its `impl`/`args`/`result`/`program` pointers, and `string_view` borrowed bytes is still **not enforced in C** (no generation stamp on `HostCall`); a buggy-but-trusted host (threat model 2) that copies the `HostCall` and calls the helpers afterwards still dereferences dead stack state. F2 removes the *silent* cell-aliasing variant; pointer retention remains the documented host duty. |
| F4 | **Fixed** | `host_intern` deduplicates by content (`vm.c:46-50`, returning the existing cell — no new slot/byte budget for repeats) and enforces an aggregate dynamic byte budget of 1 MiB (`L_MAX_STRING_BYTES`, `vm.c:51`) alongside the 1,024-entry and 65,535-byte caps. Dynamic storage (Step-2 arena + table, `vm.c:342-343`) is freed on the successful completion path (`vm.c:361-362`); on a trap it stays charged to the `Context` until `cleanup()`, per the embedding contract to clean the context after traps. |
| F5 | **Partially fixed; remainder documented-accepted** | Fixed half: typed bindings landed — `l_bind_host_typed` (`vm.c:313-321`, `l.h:326-329`) records result + parameter types (copied), and every execution validates each typed binding against the program's serialized host table at startup (`vm.c:348-359`): a mismatch traps 70 ("host binding signature mismatch") before the entry function runs, host never invoked. The verifier rejects duplicate host names (`lir.c:532`). All thirteen CLI hosts are typed (`main.c:338-355`), with a dispatch-level `arg_cells`/`result` guard as defence in depth (`main.c:316-320`). Remaining caveat by design: plain `l_bind_host` stays name-only and **unchecked** (documented host duty: check `arg_cells`, resolve strings via `string_view`/`copy_string`, never treat cells as indices/lengths); unbound/plain bindings skip the startup check (unbound still traps 70 at the callsite). Callers must also supply a verified `Program` (`execute_program_*` does not itself call `verify`). |
| F6 | **Fixed (intern path)** | The intern arena landed: the dynamic table (`L_MAX_STRINGS`) and 1 MiB byte arena are preallocated once per execution at execution start (`vm.c:342-343`), and `host_intern` (`vm.c:43-59`) performs **no allocation** — it dedups, then `memcpy`s into the next arena slice. Every intern failure is therefore the `UINT32_MAX` sentinel (capacity, oversize, `NULL` bytes), returned *to* the host, whose cleanup always runs; no `longjmp` through the host frame is possible from interning. Precise residual, acceptable: OOM in VM-owned allocations at execution start (arena/table/globals, `vm.c:336-344`; typed-binding parameter copies in `l_bind_host_typed`) still `fail()`-longjmps — but from the VM frame in `execute_program_observed`, never through an active host frame, which is the documented trap contract. |
| F7 | **Fixed** | `host_view` returns −1 when `bytes` or `length` is `NULL`, checked before any dereference (`vm.c:99`); `copy_string` returns −1 for a `NULL` destination, an invalid cell, or a too-small `cap` (`vm.c:72`); `host_intern` returns `UINT32_MAX` for `NULL` bytes with `len > 0` (`vm.c:45`; `NULL` with `len == 0` is a valid empty string). Residual footnote: a `NULL` `HostCall *` passed to a helper is still dereferenced (`call->impl`) — the caller passes the valid `HostCall` it was handed, as with any C API. |
