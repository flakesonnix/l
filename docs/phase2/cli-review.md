# Adversarial review: CLI `std.fs` bindings, `run_eval`, `exe_dir` refactor

Scope: `git diff HEAD -- bootstrap/stage0/main.c` (worktree state, including the
in-tree tests that accompany it: `tests/run.sh` CLI-fs block, `tests/faults.c`
eval/pkg fault cases, `tests/modes.mjs` layouts, `tests/coverage.mjs` sibling
compile). Read-only review; no code was changed. Line refs are to the worktree.

## Verdict summary

| # | Finding | Severity | Where |
|---|---------|----------|-------|
| 1 | `l run` now grants unrestricted filesystem r/w to any `.l`/`.lbc` program (name = capability, no containment, no opt-in flag beyond the verb itself) | **Design-critical context** (intended, but a privilege change vs. the old fail-closed CLI) | `bootstrap/stage0/main.c:255`, `:67` |
| 2 | `exe_dir` reserve (6) too small for `run_eval`'s `/lnix.lbc` suffix (10 incl. NUL): 1–3 byte stack overflow when the exe dir path is ≥4087 chars | **P1 memory safety** (narrow trigger) | `bootstrap/stage0/main.c:45`, `:153` |
| 3 | Crafted `.lbc` with a forged/wrong host signature reaches CLI handlers with no `arg_cells`/`result` guards: NULL `result[0]` deref (void result) and `args[]` heap over-read (0-ary/short calls) | **P1/P2** (crash/UB from untrusted BC; no privilege gain past finding 1) | `bootstrap/stage0/main.c:87`, `:102`, `:109`, `:121`, `:130` vs. `tests/hostfs.c:87` |
| 4 | `fs_close` ignores `fclose` failure, always returns 0 (spec + reference host return -1) — silent data-loss lie on close-time flush errors | P2 correctness | `bootstrap/stage0/main.c:125` |
| 5 | `fs_read_byte` conflates EOF and read error (no -3), and `fs_write_string` treats a failed `string_view` as an empty successful write | P2 correctness (divergence documented in `stdlib/fs.l:5` but contradicts `docs/phase2/fs-api.md:109`) | `bootstrap/stage0/main.c:105`, `:115` |
| 6 | Trap paths leak descriptors: `longjmp` skips `fclose` for CLI files and for the eval `tmpfile` — benign in the one-shot CLI, an unbounded FD leak for in-process `l_main` embedders | P2 embedder / P3 CLI | `bootstrap/stage0/main.c:170`, `:257`; `bootstrap/stage0/common.c:19` |
| 7 | `lnix.lbc` lookup prefers the sibling over the installed `libexec` path, and `access()`→`read_file()` is a TOCTOU pair; a directory/FIFO at the sibling path poisons the fallback | P2 trust ordering | `bootstrap/stage0/main.c:151` |
| 8 | `fs_open` falls back `r+b`→`w+b` on *any* failure, so a write-only existing file is truncated where the spec only sanctions create-on-missing | P3 | `bootstrap/stage0/main.c:93` |

No bypass was found that lets `check`/`compile`/`inspect`/`eval` or a reserved
mode reach `bind_cli_fs`/`run_eval` past the intended paths (see §1). The
exposure is: (a) `l run` is now a full filesystem capability, (b) a crafted
`.lbc` can crash rather than trap, (c) `exe_dir` can overrun its stack buffer.

## 1. Capability gating: who can reach `bind_cli_fs` / `run_eval`

Gate order in `l_main` (`bootstrap/stage0/main.c:236`): `read_file` → mode
resolution (`:241`, magic `LBC\0` beats `--mode` beats extension) → verb gate
(`:242`) → branch. `bind_cli_fs` runs only under `if (run)` at `:255`;
`run_eval` only under `if (evalv)` at `:243`. `compile`/`check`/`run`/`dump`/
`evalv` are mutually exclusive exact `strcmp`s on `argv[1]` (`:202`), so no
flag combination sets two.

| Verb | Modes passing the gate | Executes? | fs bound? |
|------|------------------------|-----------|-----------|
| `pkg` (early return `:200`) | n/a (bypasses mode logic entirely) | execs sibling `lpkg` | n/a (separate process) |
| `compile` | `l` source only (bytecode mode lacks `V_COMPILE`) | no | no |
| `check` | `l`, `bytecode` | no (verify only) | no |
| `inspect` | `l`, `bytecode` | no (dump only, `:259`) | no |
| `run` | `l`, `bytecode` | **yes** (`:257`) | **yes** (`:256`) |
| `eval` | `nix` only (`V_EVAL` granted solely to MODE_NIX, `:26`) | `lnix.lbc` via `tmpfile` stdin (`:243`) | **no** — fresh `Context` (`:233`), `bind_cli_fs` never called on this path |
| any | `shell`/`test`/`build`/`ui` (verbs = 0) | gate rejects 65 before any branch | no |

Adversarial combos checked against the gate:

- `l eval evil.lbc` / `l eval x.lnix` where the file starts `LBC\0`: magic
  forces bytecode mode (magic overrides `--mode`, `:241`), bytecode verbs
  exclude `V_EVAL` → rejected 65. Crafted BC cannot be smuggled in as
  evaluator *input*; input bytes are only ever fed to `lnix.lbc` as stdin data.
- `l eval f.l --mode nix`: passes the gate, but the `.l` *contents* are parsed
  by the literal-only `lnix.l` parser — rejected as invalid input, never
  executed as L. This is the user explicitly labelling data as nix; intended.
- `l eval f.lnix --mode l` / `--mode bytecode`: mode verbs exclude `V_EVAL` →
  65. `--mode nix` is redundant-but-allowed. `--manifest` with `eval` is
  parsed (`:212`) and ignored — harmless.
- `l run f.lnix --mode l --manifest …`: explicit `--mode l` overrides the
  extension (pre-existing semantics, pinned by `tests/run.sh:268`). The file
  is compiled as L source and executed with fs. This is an *argv* choice by
  the invoking user, not a file-crafted escalation — anyone who can pass
  `--mode l` could rename the file. Same for `--mode bytecode` on an
  extension-less file, which then must survive `read_bytecode`+`verify`.
- Duplicate `--mode`/`--manifest`/`-o` and missing values are usage errors
  (64) at `:213` — no last-wins ambiguity to exploit.
- `l check|compile|inspect` on an fs program: declarations verify fine, but
  nothing executes and no host is bound. `compile` then a separate `l run`
  by the victim is the normal two-step; `compile` itself grants nothing.

**The real capability change (finding 1).** Binding is by exact linked name
(`bootstrap/stage0/vm.c:234` `strcmp`; names at `main.c:139`). Any `.lbc` —
including a fully crafted one — can put `stdlib::std::fs::fs_open` etc. in its
host trailer; there is no signature attestation. When the victim runs
`l run crafted.lbc`, the program gets create/overwrite/read on arbitrary
paths as the invoking uid (§3). The comment at `main.c:67` frames this as
deliberate, but it inverts the documented prior posture ("The CLI binds
**no** hosts… `l run`… traps 70 — fail closed", `docs/phase2/fs-api.md:31`,
and `:428` "default remains deny"). Those doc lines are now stale and should
be corrected wherever this lands, so nobody keeps assuming `l run` on an
untrusted `.lbc` is sandboxed by the verifier. The verifier guarantees
memory safety of the VM; it does not constrain the fs capability.

**Signature confusion (finding 3).** `verify` enforces that a call site's
registers match the BC's *declared* host signature (`bootstrap/stage0/lir.c:676`),
and `read_bytecode` verifies (`bootstrap/stage0/bytecode.c:201`), but nothing
checks the declared signature against the binding's expectation — lookup is
name-only. The reference host in `tests/hostfs.c:87` guards
`!call || !call->result || arg_cells != N || !userdata` and returns 1 (trap
70). The CLI handlers dropped every guard (their `userdata` is NULL by
design, `main.c:139`, so that check would need adapting, not copying).
Reachable from crafted BC under `l run`:

- Host declared `-> void` (or any result the handler wasn't written for):
  VM passes `result = NULL` (`bootstrap/stage0/vm.c:241`); every CLI handler
  writes `call->result[0]` unconditionally (e.g. `main.c:89` presets -1
  before any validation) → NULL deref, process dies by signal instead of
  trap 70. `fs_exists` writes on both paths (`:132`, `:134`).
- Host declared with 0 params (or `fs_write_string` with 1): VM allocates
  `cells`-sized `args` (`vm.c:236`); handlers read `args[0]`/`args[1]` anyway
  (`main.c:90`, `:115`) → heap over-read. Normal builds usually see a garbage
  cell that fails `string_view` (→ len 0 → "" path → benign -1); ASan builds
  abort with heap-buffer-overflow. For 1-param `fs_write_string` the garbage
  cell fails `string_view`, len stays 0, and the handler returns **success**
  after `fflush` (see §2) — a silent-drop lie.
- `int`-typed param where a string cell is expected: the int is reinterpreted
  as a string-pool/dynamic index by `host_view` (`vm.c:76`). An in-range
  constant aliases a pool string. No authority gained past finding 1, but it
  shows the handlers must not trust register types beyond the name binding.
- Post-call `validate_value` (`vm.c:248`) can trap *after* side effects: e.g.
  `fs_open` declared `-> bool` returns handle 2..16 → trap 70 with the file
  already open and slotted (feeds the leak in §2).

Fix direction: per-handler expected-arity + non-NULL `result` checks
returning 1 (trap), mirroring `tests/hostfs.c`. That is a small, contained
change to the five handlers.

## 2. Handle table safety (`main.c:70`–`144`)

- **Bounds/cap:** `cli_lookup` (`:83`) accepts 1..16, else NULL → -2 for
  read/write/close. Open scans for the first free slot (`:91`) and falls
  through to the preset -1 when all 16 are taken (`:89`, `:100`) — never
  recycles a live slot. `tests/run.sh:327` pins the 17th-open -1 and the
  999/0-handle -2s. Negative handles (`INT_MIN`) take the same first
  sub-condition as 0; no test pins them (see §6).
- **ABA / stale-handle aliasing:** documented v1 caveat
  (`docs/phase2/fs-api.md:176`): handles are bare slot indices, first-free
  allocation reuses the lowest slot, so `close(h); h2=open(other)` typically
  returns the same integer and a stale `close(h)` closes the *new* file and
  returns 0. Deterministic low-numbered reuse makes this easy to hit
  accidentally (use-after-close writes land in the wrong file). No privilege
  gain — the program already holds the capability — but it is a data
  corruption footgun with no generational counter (contrast the new 8-bit
  epoch on dynamic string cells, `vm.c:37`). Accepted by spec; record as
  known-limitation, not a bypass.
- **Double close:** unreused double-close returns -2 correctly (slot NULL,
  `:124`); reused double-close is the ABA case above.
- **`fclose` failure swallowed (finding 4):** `cli_fs_close` (`:121`) calls
  `fclose`, NULLs the slot, and unconditionally sets result 0. Spec
  (`fs-api.md:136`, code table `:241`) and the reference host
  (`tests/hostfs.c:137`) return -1 on `fclose` failure while still freeing
  the slot. The CLI lies about close-time flush errors (NFS write-behind,
  `/dev/full` at close): callers proceeding on "0 = durable" lose data
  silently. `stdlib/fs.l:7` documents the CLI as "0 / -2 only", so code and
  header agree with each other but not with the spec/reference host — pick
  one contract. (Slot is freed either way; on glibc a failed `fclose` still
  closes the fd, so dropping the pointer does not leak there.)
- **Trap-path leaks (finding 6):** `execute_program` traps via
  `fail`→`longjmp` (`common.c:19`) straight to the `setjmp` at `main.c:236`,
  skipping any close. The 16 `FILE*`s stay open until process exit. For the
  shipped one-shot CLI this is benign: `return` from `main` flushes/closes
  all stdio streams at exit, and `fs_write_string` already `fflush`es per
  call (`:117`), so written data is OS-visible before any trap. The leak
  bites *embedders* that call `l_main` repeatedly in-process (the pattern in
  `tests/faults.c:211`): the next `bind_cli_fs` `memset`s the table (`:138`),
  orphaning the pointers — buffered-but-unflushed bytes (e.g. a partial
  `fwrite` that returned -1 without flushing, `:116`) are then **lost**
  forever, and each trapped run can strand up to 16 FDs with no way back.
  Same shape in `run_eval`: a trapping evaluator longjmps past `fclose(in)`
  (`:171`) and the `FILE*` is lost entirely (not even in a table) — one FD
  per trapped eval in a long-lived embedder. The reference host's embedder
  discipline (`close_all`, `tests/hostfs.c:180`; `fs-api.md:325`) has no
  equivalent in `main.c`. Minimal cure: after the `setjmp` block in `l_main`,
  close any remaining `cli_files` before `cleanup(ctx)`.
- **Read error conflated with EOF (finding 5a):** `cli_fs_read_byte` (`:105`)
  maps any `fgetc` EOF — including `ferror` — to -1. Spec requires -3 for
  errors (`fs-api.md:117`), reference host distinguishes (`hostfs.c:113`).
  A caller looping "until -1" treats a failed read (NFS error, dying device)
  as clean EOF and may accept truncated data as complete. `stdlib/fs.l:14`
  documents the CLI divergence; portable L code cannot rely on -3 from the
  CLI today.
- **Bad data cell returns success (finding 5b):** `cli_fs_write_string`
  ignores the `string_view` result (`:115`); on failure `len` stays 0, the
  `fwrite` is skipped, `fflush` succeeds, result 0. Spec/reference return -1
  (`hostfs.c:126`). Reachable via the signature confusion in §1
  (`fs_write_string(int,int)`), otherwise unreachable from verified source.
  Self-inflicted in that case, but "0" must mean "bytes landed".
- **Open fallback truncates (finding 8):** `fopen(path,"r+b")` failing for
  *any* reason retries `"w+b"` (`:93`), which truncates an existing file on
  success. The spec sanctions the fallback only when the file is missing
  (`fs-api.md:89`). Concrete divergence: an existing write-only file (0200)
  fails `r+b` (EACCES) and is silently truncated by `w+b`. Read-only files
  (0444) still fail both — safe. EMFILE fails both — no slot consumed,
  correct. Directories fail both — correct -1. Two handles on one path have
  independent positions; per-write flush makes cross-handle visibility work.
- **Update-stream mixing:** read-then-write on one handle without an
  intervening positioning/flush is UB by the C standard; the write-side
  `fflush` covers write→read. Glibc tolerates the other direction. Minor
  portability nit, spec §8 already limits supported idioms.

## 3. Path handling (`main.c:71`, callers `:90`, `:132`)

Verified correct:

- **Rejects ≥ cap, never truncates:** `if (len >= cap) return -1` (`:77`)
  with `cap = 1024` at both call sites. A 2000-byte path returns -1/0
  (pinned for open by `tests/run.sh:318`); it is *not* truncated to 1023 and
  opened as a different file. Exactly 1023 bytes fits `char path[1024]`
  plus NUL. (Boundary 1023-vs-1024 itself is unasserted, §6.)
- **Embedded NUL rejected:** `memchr(bytes, 0, len)` over the full explicit
  length (`:78`) rejects any NUL including a trailing one, before the copy.
  Data payloads are unaffected (`fwrite` with explicit length, `:116`).
- **Copy discipline:** borrowed `string_view` bytes are copied into a bounded
  stack buffer and never retained (`:79`); length is `uint32_t` vs `size_t`
  cap comparison is safe; return cast is safe because len < 1024 there.

Weaknesses:

- **Failed `string_view` conflated with empty:** the `(void)` cast (`:76`)
  plus zero-initialised `len` means an invalid cell becomes the empty path.
  For `fs_open`/`fs_exists` the outcome coincides with spec (empty →
  `fopen("")`/`stat("")` fail → -1/0, and `tests/run.sh:317` pins the codes),
  but the rejection is delegated to the OS rather than enforced. For
  `fs_write_string` the same conflation flips success (§2). Also
  `memcpy(buf, bytes, 0)` with `bytes == NULL` on the failure path is
  technically UB (null pointer argument even for n=0); glibc-tolerated,
  UBSan-adjacent. The reference `copy_path` (`tests/hostfs.c:66`) checks the
  view return first — the CLI copy should too.
- **No containment, by design:** paths go verbatim to `fopen`/`stat` —
  absolute paths, `../`, and symlink targets all honored; relative paths
  resolve against the process cwd at call time. This is the documented
  capability model (`fs-api.md:284`), but combined with finding 1 it means
  *any* path the uid can touch is reachable, including via a planted symlink
  in a directory the program merely writes into. There is no `O_NOFOLLOW`/
  `O_NONBLOCK` (a FIFO or device path can block or stream indefinitely —
  bounded only by the VM step budget, which does not charge host time,
  `fs-api.md:320`). `fs_exists` follows symlinks (`stat`, dangling → 0,
  directory → 1) per spec.

## 4. `tmpfile` eval input (`main.c:162`)

Verdict: **sound.** `tmpfile()` is anonymous — glibc uses `O_TMPFILE` with a
`mkstemp`+unlink fallback (O_EXCL, mode 0600, unlinked immediately). There is
no predictable pathname to pre-plant a symlink at and no name to race: an
attacker cannot swap the evaluator's input between the `fwrite` (`:164`) and
the VM's reads. `TMPDIR` influence on the fallback directory does not reopen
a symlink race (random O_EXCL names, owner-only).

Caveats, all minor:

- The trap-path FD leak (finding 6) applies here: `execute_program_io`
  longjmp skips `fclose(in)` (`:171`) and the pointer is unrecoverable.
- `rewind(in)` (`:169`) return is unchecked, and there is no `fflush` check:
  buffered `fwrite` can report full length while the underlying flush fails
  (ENOSPC on a full `/tmp`); the error then surfaces later as a VM input
  trap (70) instead of the intended 74 (`:166`). `tests/faults.c` wraps
  `fwrite` to a short count, which tests `:164` but not this buffered path.
- `fclose(in)` on the normal path ignores its return (`:171`) — harmless for
  an anonymous read-back stream.
- Cost shape: `read_file` accepts up to 16 MiB (`common.c:151`) and copies it
  into the tmpfile even though `lnix.l` caps input at 65535 and reports 65;
  a 16 MiB `.lnix` wastes disk+steps to reach "too large". Not unsafe.
- A trapping evaluator can leave partial JSON on stdout (two-pass validation
  prevents partial output on parse *errors* (65), not on mid-emit traps
  (70)). Consumers must gate on exit status — `tests/lnix.mjs` does.

## 5. `lnix.lbc` sibling trust (`main.c:151`) and `exe_dir` buffers (`main.c:45`)

**Search order and priority inversion (finding 7).** `run_eval` tries
`<exe_dir>/lnix.lbc` first, then `<exe_dir>/../libexec/lpkg/lnix.lbc`
(installed layout, `flake.nix:106`). The sibling is the *dev* convenience
(`Makefile` builds `build/lnix.lbc` beside `build/l`); the installed path is
the packaged canonical location. Sibling-first means a stray or stale
`lnix.lbc` in `bin/` *shadows* a patched `libexec` copy — a silent downgrade
vector. Both layouts survive flipping the order (dev: installed path absent →
falls through to sibling; installed: installed wins), as the two `modes.mjs`
stages demonstrate.

**Hijack preconditions.** `exe_dir` derives the directory from
`/proc/self/exe`, not `argv[0]`/`PATH`, so there is no PATH-style hijack via
cwd or invocation name. Planting a sibling requires write access to the exe
directory. Where the directory is owner-writable (dev `build/`), the attacker
could replace the `l` binary itself — no escalation. The gap case is a
**group-writable install dir containing a root-owned `l`**: a group member
cannot replace `l` but can drop `lnix.lbc` beside it and get their bytecode
executed by every victim's `l eval`. (The pre-existing sibling `lpkg` exec in
`run_pkg` has the identical shape.) Impact is bounded by the eval context:
no fs hosts are bound, so substituted bytecode gets only stdio intrinsics —
its stdin is the tmpfile (the `.lnix` input, intended), its writable surface
is stdout/stderr spoofing (fake JSON to downstream consumers) plus CPU/memory
within step/arena limits, and structural safety via `read_bytecode`+`verify`
(`bytecode.c:201`). No integrity check (hash/version pin) ties `lnix.lbc` to
the `l` binary; a version-skewed sibling fails BC version checks (65) rather
than being detected as foreign.

**`access` → open TOCTOU and false positives.** `path` is selected by
`access(…, R_OK)` (`:154`) and re-opened by `read_file` (`:160`): a symlink
swap in a writable dir between the two redirects the read. More mundanely,
`access` succeeds on a *directory* or *FIFO* named `lnix.lbc` — the former
makes `read_file` fail 74 with no fallback to the installed copy, the latter
blocks forever. A dangling symlink correctly falls through (`access` fails).
Checking `stat`/`S_ISREG` (the faults harness already wraps `stat`) closes
the directory/FIFO arm; the race itself only matters under the writable-dir
precondition above.

**Packaging gap:** the stage0 `compiler` flake derivation installs only
`bin/l` (`flake.nix:47`) — no `lnix.lbc` anywhere — so `l eval` always
returns 74 for `packages.default` users. Only the `lpkg` derivation ships
both (`flake.nix:105`). Worth a deliberate decision, not an accident.

**`exe_dir` buffer edges (finding 2).** `exe_dir` does
`readlink("/proc/self/exe", exe, capacity - 6)` (`:46`) — the 6-byte reserve
was sized for `run_pkg`'s suffix `/lpkg` + NUL (5+1) in the pre-refactor code.
`run_eval` now appends `/lnix.lbc` (9 chars + NUL = 10) to a 4096 buffer
(`:153`):

| exe path length | dir length after strip | sibling result | outcome |
|---|---|---|---|
| 4089 (`…/l`) | 4087 | chars end at 4095, NUL at 4096 | **1 byte past** `char[4096]` |
| 4090 (`…/l`) | 4088 | chars to 4096, NUL at 4097 | **2 bytes past** |
| >4090 (readlink truncated at 4090, last char `/`) | 4089 | chars to 4097, NUL at 4098 | **3 bytes past** |

The `installed[8192]` buffer is safe (4088 + 25 fits). Trigger needs a
~4089-char exe path (deep nesting ≈17×255-char components — constructible
within PATH_MAX, or via a deep cwd + relative exec). Self-inflicted in most
threat models, but it is a straight stack-buffer-overflow reachable by
`l eval`, caught by ASan, likely `__stack_chk_fail` in hardened builds.
Fix: reserve the maximum suffix (capacity − 10) in `exe_dir`, or
length-check before `strcat` and fail 74. Also: `readlink` truncation
(`n == capacity-6`) is undetectable as written and silently yields a bogus
ancestor dir (run_pkg/lnix then exec/find-fails 74 — fail-closed, but a
truncated prefix could resolve to an attacker-populated ancestor under the
writable-dir precondition). Treating `n == capacity-6` as failure is the
conservative read.

**Root-path handling is accidentally correct.** For exe at `/l`, `slash`
points at index 0 and `*slash = '\0'` makes the "directory" the empty string
(`:49`). This works only because *every* caller appends a leading-slash
suffix: `/lpkg` (`:57`), `/lnix.lbc` (`:153`), `/../libexec/lpkg/lnix.lbc`
(`:152`, kernel resolves `..` at root to root). Verified by inspection;
fragile as an undocumented invariant — any future caller that uses the
`exe_dir` result as a path prefix without its own slash breaks at root. A
comment or normalising to `/` would pin it.

## 6. Coverage branch risks

The gate is 100% lines/functions/branches over `bootstrap/stage0/`
(`tests/coverage.mjs:77`). Credit first: the accompanying tests are unusually
thorough — `tests/run.sh:296` pins fs codes 1–14 through the *actual CLI*
(create/w+b fallback, no-truncate reopen, embedded-NUL, empty, overlong
2000, `/dev/full` write+flush failures, 16-handle cap + 17th -1, double-close
-2, EOF vs invalid handle), `tests/faults.c:336` wraps `readlink`/`tmpfile`/
`fwrite` for pkg+eval, `tests/modes.mjs` covers dev/install/missing layouts
for both `pkg` and `eval`, and `tests/coverage.mjs:22` compiles `lnix.lbc`
beside the coverage binary so the eval arms are genuinely reachable there.

Branches in the new code that remain likely uncovered or unasserted:

1. **`cli_fs_exists` invalid-path arm (`main.c:132`, true branch).** Every
   `fs_exists` call in `run.sh` uses a valid path or `""` (empty returns
   len 0 from `cli_path`, *not* < 0, so it takes the `stat` path). The
   overlong/embedded-NUL exists cases from the fs-api test plan (§11 #5/#6)
   are asserted only for `fs_open`. This looks like a genuine gcov-branch
   miss against the 100% gate.
2. **`run_eval` zero-length input (`main.c:164`, `length &&` false side).**
   No test evals an empty `.lnix`. All fixtures have length > 0.
3. **`run_eval` between `access` and `tmpfile`:** sibling is a directory,
   FIFO, unreadable, or corrupt BC (`read_file`/`read_bytecode`/`verify`
   failure, `:160`) — no fixture. The installed-fallback ternary's branch
   *outcomes* are covered by modes.mjs (sibling-present vs sibling-absent),
   but the EACCES-fallthrough and poisoned-sibling semantics are unasserted;
   `access` is not in the faults wrap set, so it cannot be fault-injected.
4. **Trap-path cleanup arms:** fs program trapping with handles open, and
   evaluator trapping mid-run (the `longjmp` skipping `main.c:171`). No test
   asserts FD counts or post-trap flush state; line coverage of the normal
   `fclose` lines comes from the happy paths, so gcov cannot see this gap.
5. **Signature-confusion arms (§1):** void-result and short-`args` calls.
   No CLI test feeds a crafted BC with wrong host arity/result (the guards
   don't exist to be covered; `tests/hostfs.c` exercises guards on its own
   copy, not `main.c`'s handlers).
6. **`fclose`-failure and `ferror` arms (§2):** the code has no such branches
   (results are unconditional), so there is nothing to cover — but the
   *behaviour* is unpinned against spec; `run.sh:321` asserts
   `fs_close(/dev/full handle) == 0`, which would need revisiting if finding 4
   is fixed to return -1.
7. **`exe_dir` edges:** exe at `/l`, path length ≥4087 (finding 2), and
   `readlink` truncation (`n == capacity-6`) — faults wraps `readlink` to
   return -1 only, never a full buffer.
8. **CLI run of a compiled `.lbc` fs program:** `run.sh` runs the fs fixture
   from source; the BC-trailer → CLI-bind path (round-trip through
   `l compile` + `l run x.lbc`) is exercised only by the embedder harness
   against its own handlers. Same lines, different composition — unasserted.
9. **Semantic (gcov-invisible) gaps:** `fs_exists` overlong/NUL; path length
   exactly 1023 (accept) vs 1024 (reject); negative handles (`-1`,
   `INT_MIN`) to read/write/close; opening a directory or a write-only file
   (§2 finding 8); `eval` with `--mode l|bytecode|nix` combos and magic-BC
   named `.lnix`; `fs_write_string` invalid-cell success (§2). Several share
   lines with covered cases, so the 100% branch gate will pass over them —
   they need assertions, not just coverage.

One vacuity note: `tests/faults.c` eval cases assert only exit 74, which the
missing-`lnix.lbc` path also returns — in a harness without a sibling they
would pass without reaching the `tmpfile`/`fwrite` wraps named in the test.
`make test` (via the `lpkg` target) and `make coverage` (via
`coverage.mjs:22`) both provide the sibling, so today they are genuine; the
assertions would be stronger with a stderr match like modes.mjs uses.

## 7. Recommended minimal fixes (priority order, none applied)

1. `exe_dir`: reserve 10 bytes (max suffix) or bounds-check the `strcat`s in
   `run_eval`/`run_pkg`; treat `n == capacity - reserve` as truncation
   failure. (Finding 2.)
2. CLI fs handlers: add per-handler `arg_cells` + non-NULL `result` guards
   returning 1 (trap 70), mirroring `tests/hostfs.c:87` minus the userdata
   check. (Finding 3.)
3. Close remaining `cli_files` (and the eval tmpfile, via a cleanup hook)
   after the `setjmp` block in `l_main`, so embedder reuse doesn't orphan FDs.
   (Finding 6.)
4. Decide the `fs_close`/`fs_read_byte` contracts against `fs-api.md`
   (-1 on fclose failure with slot freed; -3 on read error) or amend the spec
   and `stdlib/fs.l` to bless the CLI divergence. Currently header, spec, and
   reference host disagree three ways. (Findings 4–5.)
5. `fs_open`: only fall back to `w+b` on ENOENT from the `r+b` attempt, per
   spec. (Finding 8.)
6. `run_eval`: try the installed `libexec` path before the sibling; require
   a regular file (`stat`/`S_ISREG`) instead of bare `access(R_OK)`.
   (Finding 7.) Decide whether the stage0 flake package should ship
   `lnix.lbc` or document `eval` as lpkg-package-only.
7. Tests: `fs_exists` overlong/NUL, empty `.lnix` eval, 1023/1024 boundary,
   negative handles, an fs program run from compiled `.lbc`, a trap-with-open-
   handles FD assertion, and one crafted-BC wrong-signature case asserting
   trap 70 (not a crash) once fix 2 lands.
8. Docs: correct `docs/phase2/fs-api.md:31` and `:428` (CLI now binds fs on
   `l run`) and state plainly in user-facing docs that `l run` on untrusted
   code grants full filesystem access as the invoking user.
