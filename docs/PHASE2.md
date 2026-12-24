# Phase 2: L Self-Hosted Package Management

Status: WS1–WS5 implemented. Step-2 security + capabilities are
implemented in the working tree (typed bindings with startup signature
validation, `copy_string`, the preallocated intern arena, helper
`NULL` guards, and CLI `std.fs`/`std.env`/`std.hash`/`std.http`/
`std.strings`/`std.git` bindings for `l run` — twenty-five typed
hosts: fs ×13, env ×3, hash ×4, http ×1, strings ×1, git ×3); Phase
3.1.1 (`local.l` truncate/atomic/canonical containment) is
implemented, Phase 3.2 semver-subset prep in `local.l` is partially
implemented, and Phase 3.3 (WS6 registry/download/cache) is
implemented — registry flow complete in `local.l`: registry protocol,
downloader, global + project caches, `--offline` (lock + cache) and
private registries via `registry.lnix`/per-dependency `registry`
(see [REGISTRY.md](REGISTRY.md) and Next steps). Phase 3.5 landed
core (after 3.4 consolidation): `l pkg` dispatch is fork+wait
(exit codes preserved, signal death re-raised, `EINTR` retry, 74
only on fork/wait/exec failure) with native routing for `install`,
name-form and `--git`-form `add`, and `tree`; git dependencies are
native in `local.l` over the `std.git` hosts; the Node sibling
remains the fallback for all other verbs (`new`/`check`/`build`/
`run`/`fetch`/`lock`/`remove`, …); TLS/SNI in the http host landed.
Self-hosting acceptance (a fresh checkout built by the new tools
alone) is **not yet claimed** — see the Phase 3.5 gaps under Next
steps. Remaining for 3.3/3.5: end-to-end registry-install-over-HTTPS
test coverage (host-level verified HTTPS + SNI cases exist but are
environment-conditional), multi-version coexistence, registry
signing/publishing, and Stage 1 stdlib mirrors for
env/hash/http/strings-slice/git.
This Phase 2 is the package-management programme. It is not "P2" in
[SYSTEMS-ROADMAP.md](SYSTEMS-ROADMAP.md) (persistent VM exports); WS2 below
is the analogue of that roadmap's P6 stdlib-systems-modules item.

## Goal and non-goals

Goal: the package manager's algorithms live in L, running on the Stage 0
VM over a narrow hostcall ABI, with only capability primitives (filesystem,
time, hash, process spawn, env, HTTP download) supplied by the host.
Node.js shrinks from an adapter that parses manifests, walks trees,
hashes sources and drives Git
to — at most — a thin reference embedder.

Non-goals: no general FFI, no pointers or `dlsym` across the boundary, no
callbacks from C into L, no native codegen, no registry in the Phase-2
core (WS6/Phase 3.3 registry arrived later — see [REGISTRY.md](REGISTRY.md)),
no promise that Stage 1 (the experimental L compiler) gains hostcalls in
this phase. Each workstream's acceptance commands must pass before
its status is claimed implemented.

## Layered architecture

```text
L layer            stdlib wrappers (std.fs/env/hash/http/strings/git),
                   pkg-manager L, .lnix evaluator,
                   user programs
----------------   --------------------------------------------- ---------
Hostcall ABI       BC 1.10 host trailer + host.call (37), l_bind_host,
                   l_bind_host_typed, HostCall cells, string_view /
                   copy_string / intern_string, traps (70) and
                   per-execution limits
----------------   --------------------------------------------- ---------
Host Capability    embedder C code: std.fs / std.env / std.hash /
layer              std.http / std.strings / std.git (CLI `l run`),
                   process spawn (git spawns are host-internal to std.git),
                   allowlists, sandbox roots
----------------   --------------------------------------------- ---------
OS                 POSIX filesystem, clock, SHA-256, git, compiler binary,
                   network sockets (plain HTTP; HTTPS via dlopen'ed libssl)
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
| General hostcalls exist (scalar/struct), BC 1.10, `l_bind_host` (plain, unchecked) + `l_bind_host_typed` with startup signature validation (mismatch trap 70 before entry), per-call step budget | `bootstrap/stage0/vm.c:307`, `bootstrap/stage0/vm.c:313`, `bootstrap/stage0/vm.c:348`; commit `8a7ea95` for the original `l_bind_host` |
| String hostcall transfer: implemented (WS1), hardened Step 2 — result-cell validation + poison-fill, execution epoch, intern dedup + 1 MiB aggregate budget, duplicate-host-name verifier check; Step-2 additions: `copy_string` owned-copy helper, preallocated intern arena (no allocation during intern), `NULL` guards in `host_view`/`copy_string` | `bootstrap/stage0/l.h:271`, `bootstrap/stage0/vm.c:43`, `bootstrap/stage0/vm.c:60`, `bootstrap/stage0/vm.c:342`, `bootstrap/stage0/lir.c:532` |
| CLI `l run` binds twenty-five typed hosts (Core/bytecode only): `std.fs` ×13 (incl. `fs_mkdir`/`fs_is_dir`/`fs_list`/`fs_join`/`fs_open_write`/`fs_realpath`/`fs_rename`/`fs_read_at`), `std.env` ×3 (`env_argc`/`env_arg` tail args after `--`, plus `env_getenv`), `std.hash` ×4 (`hash_new`/`hash_update`/`hash_final`, plus `hash_file`), `std.http` ×1 (`http_get_file`), `std.strings` ×1 (`str_slice`), `std.git` ×3 (`git_fetch`/`git_materialize`/`git_verify`); any other host extern traps 70 (unbound) or 70 (typed signature mismatch, before entry) | `bootstrap/stage0/main.c` (`l_bind_cli_fs`/`l_bind_cli_env`/`l_bind_cli_hash`/`l_bind_cli_http`/`l_bind_cli_strings`/`l_bind_cli_git`), `docs/MODES.md`; `tests/modules.mjs` |
| Stage 1 now emits general hostcalls: the four exact `std.io` signatures stay intrinsics, any other public extern is a host compiled to `host.call` (37) with a real serialized trailer (name/result/params); non-public externs are invalid, unbound hosts trap 70 at runtime. Single-file linked names are module-qualified only; project mode approximates the package qualifier (see stage1 README) | `bootstrap/stage1/compiler.l` (`resolve_extern`, `compile_host`, `retain_host_name`, `host_at`), `bootstrap/stage1/intrinsics.l:64`, `bootstrap/stage1/compiler_main.l:101` |
| The Node `lpkg` sibling still implements manifest parse, tree walk, Git fetch, SHA-256 and lock I/O in `bootstrap/lpkg/*.mjs` for the verbs routed to it (`l pkg` fallback, Phase 3.5); the native backend serves `install`, name-form and `--git`-form `add`, and `tree`. L resolver validates a host-supplied snapshot and emits compiler JSON | `bootstrap/lpkg/lpkg.mjs`, `bootstrap/lpkg/resolver.l`, `bootstrap/stage0/main.c` (`run_pkg`/`run_pkg_wait`), [LPKG.md](LPKG.md), [MODES.md](MODES.md) `l pkg` dispatch |
| Pure-L local installer `local.l` (`init`/`install`/`check`/`add`/`tree` via `l run build/lpkg-native.lbc -- ...`; `l pkg` routes only `install`/`add`/`tree` to it, Phase 3.5): local path deps plus Phase 3.3 registry deps and Phase 3.5 pinned git deps `{git, rev}` over `std.git` (`git_fetch`/`git_materialize`/`git_verify`; cache key `sha256(url\0rev)`, lock origin `{git, rev, path="."}` — see [REGISTRY.md](REGISTRY.md) Git sources; at most 64 packages), BFS/transitive resolution, Node-v1 `lpkg.lock`/`.lpkg/manifest.json` compat with Node-identical per-package source SHA-256; manifest/lock writes are truncate-to-temp + atomic rename (`fs_open_write`/`fs_rename`); package identity/dedup and source containment are by `fs_realpath` canonical path (manifest/lock paths stay lexical); semver-subset prep integrated (range deps `{path, range}` checked against `pkg_version` — at most 32 conjuncts/64 primitives, cores ≤ 999999, leading zeros rejected — compatible ranges dedup, conflicts error, single canonical version per package, no multi-version coexistence; ranges are not recorded in the v1 lock); Phase 3.3 adds registry resolution in `local.l`: `GET <registry>/<name>` metadata records `{version, sha256, file}`, max-satisfying selection, global content-addressed cache by bundle `sha256` (`hash_file`-verified before extraction), copy to `.lpkg/cache/<sha>`, lock `origin.path = ".lpkg/cache/<sha>"` with lock `sha256` = source hash, `--offline` via lock + cache, private registries via `registry.lnix`/per-dep `registry` ([REGISTRY.md](REGISTRY.md)) | `bootstrap/lpkg/local.l` (header), `bootstrap/lpkg/semver.l`, `stdlib/fs.l`, `stdlib/http.l`, `stdlib/git.l` |
| `.lnix` accepts `eval` only (literal-only evaluator, exits 0/65/74); `.lbuild`/`.ltest`/`.lsh`/`.lui` remain reserved, every verb exits 65 | `bootstrap/stage0/main.c:38-46` (MODES table), `bootstrap/lpkg/lnix.l`, [MODES.md](MODES.md) |
| Stdlib today: `std.io` (4 intrinsics), `std.fs` (13 hosts: `fs_open`/`fs_read_byte`/`fs_write_string`/`fs_close`/`fs_exists`/`fs_mkdir`/`fs_is_dir`/`fs_list`/`fs_join`/`fs_open_write`/`fs_realpath`/`fs_rename`/`fs_read_at`), `std.env` (3 hosts: `env_argc`/`env_arg`/`env_getenv`), `std.hash` (4 hosts: `hash_new`/`hash_update`/`hash_final`/`hash_file`), `std.http` (1 host: `http_get_file`), `std.strings` (1 host: `str_slice`, plus pure-L helpers), `std.git` (3 hosts: `git_fetch`/`git_materialize`/`git_verify`), `math`, `ascii`, `fmt` — no `std.time` | `stdlib/` |

## WS1 — Hostcall string/byte transfer

Status: implemented; Step-2 hardening (below) implemented in the
working tree.

Goal: `pub extern` signatures may carry `string` parameters and results
(string struct fields included) in addition to scalars/structs, without
exposing addresses or a second string representation to L.

API (embedder side, `HostCall` in `bootstrap/stage0/l.h:254`):

- `call->string_view(call, cell, &bytes, &len)` — resolve a parameter cell
  (pool index or dynamic-encoded) to borrowed bytes; returns 0, or −1 for
  an invalid cell or a `NULL` out-pointer. Bytes valid only during the
  call; explicit length.
- `call->copy_string(call, cell, dst, cap)` — owned-copy helper (Step 2,
  `vm.c:60`): resolve a cell as above and copy its bytes into caller
  storage, returning the byte count or −1 (invalid cell, `NULL` `dst`,
  or `cap` too small). The copy is caller-owned and retainable after
  the call, unlike the borrowed `string_view` pointer; the cell/`HostCall`
  themselves are still valid only during the call.
- `call->intern_string(call, bytes, len)` — copy bytes into VM-owned
  dynamic-string storage (deduplicated by content); store the returned
  encoded cell in `result[0]`. Returns `UINT32_MAX` when `len > 65535`
  (`L_MAX_STRING`), the execution already holds 1,024 distinct dynamic
  strings (`L_MAX_STRINGS`), the aggregate dynamic bytes would exceed
  1 MiB, or `len > 0` with `bytes == NULL`; treat as failure. Step 2:
  the table and 1 MiB arena are preallocated per execution
  (`vm.c:342`), so interning allocates nothing and cannot longjmp
  through the host frame — every failure is the sentinel. Dynamic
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
(`bootstrap/stage0/vm.c:33`, `bootstrap/stage0/vm.c:43`), Step-2 typed
bindings (`l_bind_host_typed`, `vm.c:313`, startup check `vm.c:348`),
fixtures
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
failure, intern cap and oversize — all trap 70 or return host failure;
Step 2 adds `copy_string` round-trip / too-small-cap / invalid-cell /
`NULL`-dst, `string_view` `NULL` out-pointer, and typed-binding
signature-mismatch cases (host never invoked).

Risks: the 1,024-dynamic-string / 65,535-byte caps become load-bearing for
WS2/WS4 (large files need chunked reads — design in WS2, don't raise caps
casually); host time is outside the step budget, so embedders must bound
their own work; the 100% coverage gate must pass before commit, new code
included.

## WS2 — `std.fs` / `std.time` / `std.hash` over embedder bindings

Status: implemented; Step-2 capabilities implemented in the working
tree — `std.fs` (13 hosts, incl. `fs_mkdir`/`fs_is_dir`/`fs_list`/
`fs_join`/`fs_open_write`/`fs_realpath`/`fs_rename`/`fs_read_at`),
`std.env` (3 hosts: tail args after `--` plus `env_getenv`),
`std.hash` (4 hosts: incremental SHA-256 plus `hash_file`),
`std.http` (1 host: `http_get_file`, Phase 3.3; [REGISTRY.md](REGISTRY.md)),
`std.strings` (1 host: `str_slice`) and `std.git` (3 hosts:
`git_fetch`/`git_materialize`/`git_verify`, Phase 3.5)
declarations in `stdlib/*.l` plus the typed CLI `l run` bindings in
`main.c` (Core/bytecode only; see [MODES.md](MODES.md)); embedders may
bind the same names (plain or typed).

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
- **CLI binding decision (gate for WS4) — landed (Step 2):** form (b),
  `l run`-only and typed: `l run` (Core/bytecode) binds `std.fs` ×13,
  `std.env` ×3, `std.hash` ×4, `std.http` ×1, `std.strings` ×1 and
  `std.git` ×3 — twenty-five hosts total
  (`l_bind_cli_fs`/`l_bind_cli_env`/`l_bind_cli_hash`/`l_bind_cli_http`/
  `l_bind_cli_strings`/`l_bind_cli_git`, `main.c`); every other host still traps 70
  (unbound), and a trailer disagreeing with a typed CLI signature
  traps 70 before entry. Default remains deny. A native `lpkg`
  embedder (form (a), linking Stage 0 with `-DL_NO_MAIN`) may still
  bind its own set (time, git/compiler spawn) for the package manager.

Acceptance:

```sh
make && make test && make sanitize
# reference embedder fixture (new): L program reads a file via std.fs,
# hashes it via std.hash, prints std.time; a non-std.fs unbound run
# still traps 70 (std.fs itself is bound by the CLI for `l run`)
./build/l run <fixture>.l --manifest <fixture.json>   # std.fs/env/hash/http/strings/git bound (typed); other hosts: 70 unbound/mismatch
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

Status: implemented. Its `std.hash` primitive is now also CLI-bound
for `l run` (WS2, Step 2), alongside `fs_mkdir`/`fs_list`/`fs_is_dir`,
`fs_read_at`, `std.env` tail args/`env_getenv`, `hash_file`,
`str_slice`, (Phase 3.3) `http_get_file` and (Phase 3.5) the three
`std.git` hosts — twenty-five typed CLI hosts total.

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

## WS6 — Semver, registry, global cache (Phase 3.3 implemented)

Status: **Phase 3.3 implemented** (see [REGISTRY.md](REGISTRY.md) and
Next steps): registry protocol (`GET <registry>/<name>` metadata
records `{version, sha256, file}`), downloader (`http_get_file`;
16 MiB cap, `Content-Length` only, no redirects, TLS via dlopen'ed
libssl with `L_TLS_LIB` override), max-satisfying selection over the
Phase 3.2 semver subset, global content-addressed cache keyed by
bundle `sha256` (precedence `$L_CACHE_DIR` > `$XDG_CACHE_HOME/lpkg` >
`$HOME/.cache/lpkg`), `hash_file` verification before extraction,
copy to project `.lpkg/cache/<sha>` with lock `origin.path` there and
lock `sha256` = source hash, `--offline` from lock + cache, and
private registries via project `registry.lnix` (`{url = "...";}`) or a
per-dependency `registry` field. The registry flow is complete in
`local.l` (metadata/lock/bundle-name extraction via `fs_read_at` +
`str_slice`; bundle entry names via `read_at` offsets — see
[REGISTRY.md](REGISTRY.md)). Git deps in `local.l` landed in
Phase 3.5 (pinned `{git, rev}` over `std.git`; see
[REGISTRY.md](REGISTRY.md) Git sources). Remaining: end-to-end
registry-install-over-HTTPS test coverage (host-level verified
HTTPS + SNI cases exist but are environment-conditional),
multi-version coexistence, registry signing/publishing, and Stage 1
stdlib mirrors for env/hash/http/strings-slice/git.

Goal (as landed in 3.3): version ranges, a registry, and a global
content-addressed cache.

Deliverables (as implemented in 3.3; see REGISTRY.md for the normative
protocol): semver subset in `local.l` selecting the maximum satisfying
version (single canonical version per package); registry metadata
format with hash-pinned `.lpkgx` bundles (plain `http` only for
loopback/RFC1918/`*.local` hosts, `https` required for public
registries — see [REGISTRY.md](REGISTRY.md) HTTP policy; the metadata
`sha256` does not authenticate the metadata itself, signing is
future work; yanked-version handling is not part of the protocol);
cache keyed by
SHA-256 (global) plus project `.lpkg/cache/<sha>`, with hash-corruption
checks before extraction; trust model carried over from
[LPKG.md](LPKG.md) (never presented as a sandbox).

Acceptance: offline install from lock + cache (no network) reproduces
the recorded packages; a tampered/poisoned bundle is detected by
`hash_file` against the metadata `sha256` before extraction; solver
failures report the conflicting requirements. The registry client
lives in the pure-L `local.l` installer, not in Node; the Node
`lpkg add` CLI remains path/Git-rev only, while native `add`
(name-form, `--git` form) and `install`/`tree` are routed to
`local.l` (Phase 3.5).

Risks: solver complexity dominating the project; cache poisoning and
concurrent writers; registry availability becoming a build dependency
(offline/locked mode must remain first-class).

## Step-2 security disposition (F3/F5/F6/F7)

Record of the Step-2 fixes against
[security-review.md](phase2/security-review.md) (which remains the
historical findings record; its disposition table is authoritative).
F1/F2/F4 were fixed in the earlier hardening; F3/F5/F6/F7 landed here:

| Finding | Disposition | What landed / remaining caveat |
| --- | --- | --- |
| F3 (retainable pointers) | **Partially fixed** | `copy_string` landed (`vm.c:60`, `l.h:271`): bytes copied into caller storage are caller-owned and retainable after the call. Retention of the `HostCall`/`impl`, `args`/`result`/`program` pointers, and `string_view` borrowed bytes is still contract-only (valid during the call, never enforced in C); the F2 epoch stops silent cell aliasing across executions. |
| F5 (name-only binding) | **Partially fixed** | Typed bindings landed: `l_bind_host_typed` (`vm.c:313`) records result + parameter types, validated at execution start (`vm.c:348`, trap 70 before entry, host never invoked on mismatch); the verifier rejects duplicate host names (`lir.c:532`); all CLI hosts are typed. The plain name-only `l_bind_host` remains by design, documented as unchecked (host must check `arg_cells`, resolve strings via `string_view`/`copy_string`). |
| F6 (intern OOM longjmps through host) | **Fixed (intern path)** | Intern arena landed: table + 1 MiB arena preallocated per execution (`vm.c:342`); `host_intern` (`vm.c:43`) allocates nothing, so failures are `UINT32_MAX` sentinel-only and host cleanup always runs. Residual, acceptable: OOM in VM-owned allocations at execution start still `fail()`-longjmps, but from the VM frame (`execute_program_observed`), never through an active host frame. |
| F7 (`NULL` helper args crash) | **Fixed** | `host_view` returns −1 for `NULL` out-pointers (`vm.c:99`); `copy_string` returns −1 for `NULL` dst / invalid cell / small cap (`vm.c:72`); `host_intern` returns the sentinel for `NULL` bytes with `len > 0` (`vm.c:45`). (A `NULL` `HostCall *` itself is still dereferenced — callers pass the valid `HostCall` they were given.) |

## Next steps

- **Phase 3.1.1 — `local.l` installer hardening: implemented.**
  `bootstrap/lpkg/local.l` (`init`/`install`/`check`/`add`/`tree` via
  `l run`) now
  writes `.lpkg/manifest.json` and `lpkg.lock` to a temporary sibling
  via `fs_open_write` (truncate/create), closes it, and renames it
  over the target with `fs_rename` (atomic replace on the same
  filesystem; temps `.lpkg/.tmp-manifest.json` / `.lpkg-tmp-lock`),
  so a shorter reinstall cannot leave a stale tail and readers see
  the complete old or new file; init templates are written in place
  via `fs_open_write`. There is no delete host: on write failure the
  temp file is left behind and install fails (65; rename failure is
  `lpkg: cannot replace <target>`). Package identity/dedup is by
  `fs_realpath(pkgDir)` (root: `fs_realpath(".")`, so symlink aliases
  deduplicate; an unresolvable dependency fails 65), and the source
  directory and every collected `.l` file must stay under the
  package/source canonical path (`source escapes package` /
  `source file escapes package`, 65). Node-v1 compatibility is
  retained: `lpkg.lock` keeps the Node v1 `formatData` shape,
  `.lpkg/manifest.json` keeps paths relative to the `.lpkg`
  directory (manifest/lock paths stay lexical; canonical forms are
  only for identity/dedup/containment), and per-package source
  SHA-256 remains Node-identical (`lpkg-source-hash-v1` framing).
  Containment is a preflight check, not a sandbox; remaining
  `local.l` limits are local path + Phase 3.3 registry + Phase 3.5
  git dependencies and at most 64 packages.
- **Phase 3.2 — semver subset in `local.l`: partially implemented.**
  Integrated prep (a local-only extension): dependency items may be
  plain path strings or records `{path = "..."; range = "...";}`
  (fields in any order), and a dep manifest may carry
  `pkg_version = "x.y.z"` (the Node installer would reject that
  field; lock/manifest output is unchanged and ranges are not
  recorded). Satisfaction is an inline semver subset mirroring
  `bootstrap/lpkg/semver.l` for a single candidate (partial versions
  and prereleases as there; limits: at most 32 conjuncts / 64
  primitives per range, core components capped at 999999, leading
  zeros rejected), applied over the already-transitive BFS install.
  Errors (65): a ranged dep whose package has no `pkg_version`, a
  `pkg_version` not satisfying the range, and a conflict when one
  canonical package is reached with two different ranges and its
  `pkg_version` violates one of them (compatible ranges dedup).
  Multi-version coexistence is **not** supported: there is a single
  canonical version per package. The lock remains reproducible
  (same graph → same `lpkg.lock`, Node-identical source SHA-256).
  Registry/download/cache landed in Phase 3.3 (next bullet).
- **Phase 3.3 — registry protocol, downloader, cache: implemented.**
  `local.l` resolves registry dependencies (max satisfying version)
  from `GET <registry>/<name>` metadata records
  `{version, sha256, file}` (`file` = `<name>-<version>.lpkgx`),
  downloads bundles via `http_get_file` (codes `0`/`-1`/`-2`/`-3`/`-4`;
  16 MiB cap, `Content-Length` only, no redirects; `https` via
  dlopen'ed libssl, `L_TLS_LIB` override, no `L_NO_TLS` switch),
  caches globally content-addressed by bundle `sha256`
  (`$L_CACHE_DIR` > `$XDG_CACHE_HOME/lpkg` > `$HOME/.cache/lpkg`),
  verifies with `hash_file` before extraction, extracts validated
  `.lpkgx` framed entries (no leading `/`, no `..` components, regular
  files only), copies to project `.lpkg/cache/<sha>`, and locks
  `origin.path = ".lpkg/cache/<sha>"` with lock `sha256` = source
  hash. `--offline` resolves from lock + cache with no network.
  Private registries: per-dependency `registry` field, else project
  `registry.lnix` (`{url = "...";}`). Metadata/lock parsing and
  bundle entry-name extraction in `local.l` use `fs_read_at` +
  `str_slice` (bundle names via `read_at` offsets; no argv tricks).
  Full spec: [REGISTRY.md](REGISTRY.md). Mid-body download failures
  are unlinked by the http host; a hash-mismatched completed download
  leaves `.lpkg/cache/.tmp-bundle` behind (no delete host).
- **Phase 3.4 — consolidation: routing landed, completed by 3.5
  below.** `l pkg` dispatch is fork+wait (`run_pkg_wait`): exit codes
  are preserved verbatim, a signal-killed child is re-raised in the
  parent (the shell sees 128 + signal), `waitpid` is retried on
  `EINTR`, and 74 occurs only on fork failure, wait failure, or exec
  failure. Native routing (beside `l` as `lpkg-native.lbc`, else
  `../libexec/lpkg/lpkg-native.lbc`) covers `install`, name-form and
  `--git`-form `add`, and `tree`; a missing native file falls back to
  the Node `lpkg` sibling, and 74 only if both are missing/
  unexecutable ([MODES.md](MODES.md) `l pkg` dispatch). TLS/SNI landed
  in the http host (`SSL_ctrl` 55 SNI plus peer/hostname
  verification; plain http confined to local hosts, https required
  for public registries — see [BYTECODE.md](BYTECODE.md) and
  [REGISTRY.md](REGISTRY.md)).
- **Phase 3.5 — tree/check + git native: landed core.** `tree` is
  native-routed. `check` is split: the native `local.l` `check` is
  resolve + source-hash only and is **not** routed from `l pkg` —
  `l pkg check` stays on the Node sibling, whose `check` remains the
  compile-check path. Git dependencies are native in `local.l` over
  the three `std.git` hosts (`git_fetch`/`git_materialize`/
  `git_verify`; public-https-only URLs, 40-hex pinned revs,
  `ls-tree` prevalidation, scrubbed child env and
  `L_GIT_TIMEOUT_SEC` timeout — see [BYTECODE.md](BYTECODE.md) Git
  hosts and [REGISTRY.md](REGISTRY.md) Git sources). Typed CLI hosts
  are now twenty-five (fs ×13, env ×3, hash ×4, http ×1, strings ×1,
  git ×3). The Node fallback remains for all other verbs (`new`,
  `check`, `build`, `run`, `fetch`, `lock`, `remove`, …).
  **Self-hosting acceptance is not yet claimed:** a fresh checkout
  built by the new tools alone has not been accepted. Remaining gaps:
  the Node `lpkg` is still used for the routed `build`/`run`/`fetch`
  verbs (and by direct Node `lpkg` users for `build`/`run`/`fetch`);
  the Stage 1 compiler is still written in Stage 0 syntax and built
  through the Stage 0 `l` compile chain (`stdlib/git.l` likewise
  defers its Stage 1 mirror); and there is no `make bootstrap`
  target (Makefile targets are `all`/`stage1`/`lpkg`/`test`/`fuzz`/
  `coverage`/`sanitize`/`clean`).
- **Remaining after 3.3/3.5:** end-to-end registry-install-over-HTTPS
  test coverage (host-level cases exist, environment-conditional);
  multi-version coexistence; registry signing and publishing; Stage 1
  stdlib mirrors for env/hash/http/strings-slice/git; the
  self-hosting gaps above.

## Sequencing and quality gates

```text
WS1 (implemented) -> WS2 (implemented) -> WS3 (implemented) --\
                   \-> WS4 (implemented) --------------------> WS5 (implemented) -> WS6/3.3 (registry flow complete in local.l; remaining: end-to-end registry-over-HTTPS tests, multi-version, signing/publishing, Stage1 stdlib mirrors for env/hash/http/strings-slice/git) -> 3.4/3.5 consolidation (landed core: fork+wait `l pkg` routing for install/add/tree, git native in local.l, Node fallback for other verbs; remaining: self-hosting acceptance gaps)
WS4 also needs WS2's CLI/embedder decision; WS5 needs WS3 + WS4.
```

Every workstream: `make test`, `make sanitize`, `make coverage` green
(100% Stage 0 C gate, new code included) before merge; negative tests at
each new boundary in the same commit; docs updated in the same commit as
the behaviour they describe; one clean, bisectable commit per landable
unit. BC 1.10 is exact-version: any ABI change in WS1–WS2 needs a version
bump and recompile guidance, not silent acceptance of older artifacts.
