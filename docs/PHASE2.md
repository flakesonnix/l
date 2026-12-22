# Phase 2: L Self-Hosted Package Management

Status: WS1–WS5 implemented (this change, in the working tree);
WS6 remains later and is not implemented here — its acceptance
commands below are future tests, not part of this change.
This Phase 2 is the package-management programme. It is not "P2" in
[SYSTEMS-ROADMAP.md](SYSTEMS-ROADMAP.md) (persistent VM exports); WS2 below
is the analogue of that roadmap's P6 stdlib-systems-modules item.

## Goal and non-goals

Goal: the package manager's algorithms live in L, running on the Stage 0
VM over a narrow hostcall ABI, with only capability primitives (filesystem,
time, hash, process spawn) supplied by the host. Node.js shrinks from an
adapter that parses manifests, walks trees, hashes sources and drives Git
to — at most — a thin reference embedder.

Non-goals: no general FFI, no pointers or `dlsym` across the boundary, no
callbacks from C into L, no native codegen, no registry (WS6 is later),
no promise that Stage 1 (the experimental L compiler) gains hostcalls in
this phase. Nothing below is implemented until its acceptance commands pass.

## Layered architecture

```text
L layer            stdlib wrappers (std.fs/time/hash), pkg-manager L,
                   .lnix evaluator, user programs
----------------   --------------------------------------------- ---------
Hostcall ABI       BC 1.10 host trailer + host.call (37), l_bind_host,
                   HostCall cells, string_view / intern_string,
                   traps (70) and per-execution limits
----------------   --------------------------------------------- ---------
Host Capability    embedder C code: std.fs / std.time / std.hash /
layer              process+git spawn, allowlists, sandbox roots
----------------   --------------------------------------------- ---------
OS                 POSIX filesystem, clock, SHA-256, git, compiler binary
```

| Layer | Owns | May not do |
| --- | --- | --- |
| L | policy, parsing, graph algorithms, lock/manifest formats | touch OS, pointers, host memory |
| Hostcall ABI (Stage 0 VM) | cell marshalling, string ownership, limits, verifier checks | provide any capability itself |
| Host Capability | real syscalls, capability policy, error mapping to traps/status | leak host pointers; run unbound by default |
| OS | files, time, processes | — |

Invariants for every layer boundary: values cross as 32-bit cells
(scalars, enum, string, struct fields — [Host calls](BYTECODE.md#host-calls));
strings are explicit-length byte sequences (embedded NUL legal, no
terminator assumed); an unbound host name traps (70, "unbound host
function") — fail closed; bytecode stays exact-version (1.10) unless a
spec change says otherwise.

## Verified current state

| Fact | Evidence |
| --- | --- |
| General hostcalls exist (scalar/struct), BC 1.10, `l_bind_host`, per-call step budget | `bootstrap/stage0/vm.c:206`, `bootstrap/stage0/vm.c:256`; commit `8a7ea95` |
| String hostcall transfer: implemented (WS1), hardened Step 2 — result-cell validation + poison-fill, execution epoch, intern dedup + 1 MiB aggregate budget, duplicate-host-name verifier check | `bootstrap/stage0/l.h:254`, `bootstrap/stage0/vm.c:33`, `bootstrap/stage0/lir.c:531` |
| CLI `l run` binds only the five `std.fs` hosts (Core/bytecode only); any other host extern traps 70 | `bootstrap/stage0/main.c` (`bind_cli_fs`), `docs/MODES.md`; `tests/modules.mjs` |
| Stage 1 has **no** hostcalls: only the four `std.io` intrinsics; other externs rejected | `bootstrap/stage1/intrinsics.l`, `bootstrap/stage1/diagnostics.l:62` |
| `lpkg` is still Node: manifest parse, tree walk, Git fetch, SHA-256, lock I/O in `bootstrap/lpkg/*.mjs`; L resolver validates a host-supplied snapshot and emits compiler JSON | `bootstrap/lpkg/lpkg.mjs`, `bootstrap/lpkg/resolver.l`, [LPKG.md](LPKG.md) |
| `.lnix` accepts `eval` only (literal-only evaluator, exits 0/65/74); `.lbuild`/`.ltest`/`.lsh`/`.lui` remain reserved, every verb exits 65 | `bootstrap/stage0/main.c:26` (MODES table), `bootstrap/lpkg/lnix.l`, [MODES.md](MODES.md) |
| Stdlib today: `std.io` (4 intrinsics), `std.fs` (host externs), `math`, `ascii`, `strings`, `fmt` — no time/hash/env | `stdlib/` |

## WS1 — Hostcall string/byte transfer

Status: implemented (this change).

Goal: `pub extern` signatures may carry `string` parameters and results
(string struct fields included) in addition to scalars/structs, without
exposing addresses or a second string representation to L.

API (embedder side, `HostCall` in `bootstrap/stage0/l.h:254`):

- `call->string_view(call, cell, &bytes, &len)` — resolve a parameter cell
  (pool index or dynamic-encoded) to borrowed bytes; returns 0, or −1 for
  an invalid cell. Bytes valid only during the call; explicit length.
- `call->intern_string(call, bytes, len)` — copy bytes into VM-owned
  dynamic-string storage (deduplicated by content); store the returned
  encoded cell in `result[0]`. Returns `UINT32_MAX` when `len > 65535`
  (`L_MAX_STRING`), the execution already holds 1,024 distinct dynamic
  strings (`L_MAX_STRINGS`), the aggregate dynamic bytes would exceed
  1 MiB, or `len > 0` with `bytes == NULL`; treat as failure. Dynamic
  cells carry an execution epoch (`tag|epoch<<23|index`) and are valid
  only within their originating execution; host results are
  type-checked (poison-filled `-1` first) before use — see
  [BYTECODE.md](BYTECODE.md#host-calls).
- The VM resolves pool and dynamic strings uniformly (length, index,
  equality, `write_string`/`write_error`); a bogus cell traps (70) instead
  of resolving. `byte` values already cross as checked 0..255 cells; there
  are no dynamic byte arrays/slices — bulk data moves as string bytes or
  byte-at-a-time until a later design says otherwise.

Deliverables: semantic change admitting string externs
(`bootstrap/stage0/semantic.c:99`), `HostCall` helpers + VM dynamic table
(`bootstrap/stage0/vm.c:33`, `bootstrap/stage0/vm.c:43`), fixtures
(`tests/hoststrings.l`, `tests/hostbogus.l`, `tests/hostcall.l`), docs in
[BYTECODE.md](BYTECODE.md#host-calls)/[STAGE0.md](STAGE0.md)/[MODES.md](MODES.md).

Acceptance (target commands, after rebuild — do not reuse stale `build/`):

```sh
make && make test
make coverage   # Stage 0 C gate stays 100% lines/functions/branches
make sanitize
```

plus `tests/hostcall.c` cases: string round-trip (incl. empty and
host-result-passed-onward), bogus pool/dynamic cells, `string_view`
failure, intern cap and oversize — all trap 70 or return host failure.

Risks: the 1,024-dynamic-string / 65,535-byte caps become load-bearing for
WS2/WS4 (large files need chunked reads — design in WS2, don't raise caps
casually); host time is outside the step budget, so embedders must bound
their own work; coverage gate is the known remaining step before commit.

## WS2 — `std.fs` / `std.time` / `std.hash` over embedder bindings

Status: implemented (this change) — `std.fs` declarations in
`stdlib/fs.l` plus the CLI `l run` bindings in `main.c` (Core/bytecode
only; see [MODES.md](MODES.md)); embedders may bind the same names.

Goal: L-visible host modules declared as `pub extern` in `stdlib/*.l`,
implemented once in a reference C embedder, usable by any embedder that
binds them. Stage 0 first; Stage 1 stays std.io-only (see Risks).

Deliverables:

- Frozen signatures + error model per module (spec'd before code; L has
  no `Result`, so pick status-struct vs trap per function and record why).
  Indicative shape: `std.fs` read/write/list/stat over `string` paths and
  string/byte payloads; `std.time` wall + monotonic clocks (mind int32
  range — seconds since epoch overflows 2038; use a struct, do not
  truncate silently); `std.hash` SHA-256 hex-string result.
- Capability policy in the host layer: read-only vs write roots, path
  canonicalisation (reuse manifest-style rules, no symlink escape),
  size/step bounds per call.
- **CLI binding decision (gate for WS4):** today `l` binds nothing. Either
  (a) a small native `lpkg` embedder links Stage 0 with `-DL_NO_MAIN` and
  binds fs/time/hash (+ git/compiler spawn) — preferred; or (b) `l run`
  binds an explicit, opt-in subset behind flags. Default remains deny;
  the decision and its capability list are recorded here before WS4 code.

Acceptance:

```sh
make && make test && make sanitize
# reference embedder fixture (new): L program reads a file via std.fs,
# hashes it via std.hash, prints std.time; a non-std.fs unbound run
# still traps 70 (std.fs itself is bound by the CLI for `l run`)
./build/l run <fixture>.l --manifest <fixture.json>   # std.fs bound; other hosts: 70 unbound
```

Risks: writing hosts for two compilers (Stage 1 parity is a separate
decision — do not smuggle hostcalls into `intrinsics.l`); error-model
drift between modules; fs semantics quietly becoming a sandbox promise
they cannot keep (state "preflight checks, not a sandbox", as today).

## WS3 — `.lnix` config evaluator (pure, verifier scan)

Status: implemented (this change) — dedicated `l eval` verb running
the literal-only evaluator over the file as data
([MODES.md](MODES.md)); purity is by construction (fixed evaluator, no
host bindings), not a verifier reachability scan over user code.

Goal: evaluate `.lnix` configuration data to a canonical result with no
I/O and no hostcalls. The `eval` verb is implemented; every other verb
on `.lnix` still exits 65 (`docs/MODES.md`).

Deliverables:

- Verb contract (landed): a dedicated `l eval FILE.lnix` verb gated on
  mode `nix` (`V_EVAL`), exiting 0/65/74 — see MODES.md.
- Purity (landed form, superseding the earlier scan design): the
  evaluator is a fixed program (`lnix.l`, `std.io` only) run with no
  host bindings, and the user `.lnix` file is data on its stdin —
  never compiled — so purity holds by construction. The verifier
  reachability scan over user code described in earlier drafts is
  not implemented and not needed for this form.
- Evaluation runs with no host bindings, a bounded step limit, and a
  canonical serialisation of the result (stable key/field order).

Acceptance:

```sh
make && make test
./build/l eval cfg.lnix           # literal-only fixture: JSON output, exit 0
./build/l eval impure.lnix        # names/calls/non-literals: invalid input, exit 65, no side effect
node tests/modes.mjs ./build/l    # mode matrix updated for the new verb
```

Risks: scan/implementation mismatch (scan the verified bytecode that will
actually run, never the source); intrinsic bodies reached indirectly;
resource exhaustion inside an otherwise pure evaluator (bounds + tests).

## WS4 — Package-manager algorithms in L

Status: implemented (this change).

Goal: manifest/lock/tree algorithms move to L; the Node host shrinks to
primitives (read/write/list a file, spawn git/compiler, hash bytes).

Deliverables (in dependency order inside WS4):

- Manifest parse/format in L (the `lpkg.l` data subset now parsed by
  `bootstrap/lpkg/data.mjs`): records/lists/strings/ints/comments, exact
  error positions, byte-identical round-trip for existing `lpkg.l` files.
- Lock parse/verify/generate in L (today `bootstrap/lpkg/lock.mjs`):
  v1 shape checks, stale-lock detection, SHA-256 source digests via
  `std.hash` (WS2) using the existing `lpkg-source-hash-v1` framing.
- Tree snapshot assembly in L (today `lpkg.mjs` snapshot/sameRequests):
  deterministic ordering and existing bounds (256 packages, 1,024 edges,
  1,024 files, 4 MiB); reuse `bootstrap/lpkg/resolver.l`, which already
  validates the graph and emits the compiler manifest — don't rewrite it.
- Node retained only behind the WS2 host primitives; a line-count
  inventory in the change proves the shrink. New L code targets the
  Stage 0-executable subset (as `resolver.l` does via `build/lpkg.lbc`),
  not the Stage 1 experimental subset.

Acceptance:

```sh
make lpkg && make test
node tests/lpkg.mjs ./build/lpkg ./build/l
node tests/lpkg-git.mjs ./build/lpkg
node tests/cli-examples.mjs ./build/lpkg ./build/l
# golden equivalence: same lpkg.l/lpkg.lock in -> same manifest/lock out
```

Risks: silent format drift between the Node and L implementations
(golden tests are the mitigation — land them first); L subset limits
(static buffers, u16 wire framing) forcing awkward chunking; dual
maintenance during migration (time-box it; delete the Node path in the
same workstream, don't carry both permanently).

## WS5 — Native package structure (`.lnix` manifest / `.lbuild` / `.ltest`)

Status: implemented (this change) — `.lnix` evaluation via `l eval`
is in place; `.lbuild`/`.ltest` mode names remain reserved (see
[MODES.md](MODES.md)).

Goal: a package describable with the reserved modes, evaluated as data:
`.lnix` manifest (WS3-pure), `.lbuild` build description, `.ltest` test
description. Replaces `lpkg.l` + ad-hoc `target/` conventions for new
packages; `lpkg.l`/`lpkg.lock` v1 keep working (compat reader in WS4).

Deliverables: format specs (fields, bounds, canonical form) for the three
files; `lpkg new` scaffolding emitting them; build/test drivers in L
(`.lbuild`: entry/targets as data, never shell strings run unchecked;
`.ltest`: module, expected exit/output, fixtures); MODES.md + mode-matrix
tests updated from "reserved" to the real verbs.

Acceptance:

```sh
make lpkg && make test
lpkg new hello && cd hello && lpkg test && lpkg build && lpkg run
# legacy check: an lpkg.l + lpkg.lock v1 fixture still passes WS4 suites
node tests/modes.mjs ./build/l && sh tests/run.sh ./build/l
```

Risks: two manifest eras to support (migration note + version bump if
`lpkg.lock` v1 semantics change — prefer additive); `.lbuild` becoming a
shell escape hatch (evaluate as data, spawn only the compiler with
argv arrays); scope creep into a provisioning system (out of scope).

## WS6 — Semver, registry, global cache (later, not Phase-2 exit gate)

Status: later — not implemented in this change. The "Acceptance (for
that later phase, not now)" commands below are future tests, not a
claim about the current tree.

Goal (later phase): version ranges, a registry, and a global
content-addressed cache replacing per-project `target/.lpkg-git/`.

Deliverables when scheduled: semver parse/compare/range-solve in L (pure,
unit-tested, with a written backtracking/conflict policy); registry
metadata format (HTTPS, hash-pinned artifacts, yanked-version handling);
cache layout keyed by SHA-256 with atomic publish and corruption checks;
trust model carried over from [LPKG.md](LPKG.md) (DNS rebinding caveat
explicit, never presented as a sandbox).

Acceptance (for that later phase, not now): offline `fetch --locked`
from a cold cache reproduces a recorded build; a poisoned cache entry is
detected by hash before use; solver failures print the conflicting
requirements. Until then: `lpkg add` stays path/Git-rev only, exactly as
documented today — no fake registry client.

Risks: solver complexity dominating the project; cache poisoning and
concurrent writers; registry availability becoming a build dependency
(offline/locked mode must remain first-class).

## Sequencing and quality gates

```text
WS1 (implemented) -> WS2 (implemented) -> WS3 (implemented) --\
                   \-> WS4 (implemented) --------------------> WS5 (implemented) -> WS6 (later)
WS4 also needs WS2's CLI/embedder decision; WS5 needs WS3 + WS4.
```

Every workstream: `make test`, `make sanitize`, `make coverage` green
(100% Stage 0 C gate, new code included) before merge; negative tests at
each new boundary in the same commit; docs updated in the same commit as
the behaviour they describe; one clean, bisectable commit per landable
unit. BC 1.10 is exact-version: any ABI change in WS1–WS2 needs a version
bump and recompile guidance, not silent acceptance of older artifacts.
