# Systems Roadmap: Phase-0 Audit and Roadmap (P0–P7)

Status: Phase-0 audit freeze. This document is the P0 deliverable together
with the LWM-1 definition in section 4/P4. It records only verified facts
about the tree at audit time and the plan built on them. Anything not
verified here is marked as proposal or open decision.

Audit basis: 20-agent audit of HEAD `d8a955b`, followed up against
`origin/main` `3809c9d`. The follow-up adds Stage 0 `let`, conditional
expressions and named records; bytecode is still BC 1.9 pre-change.
Where HEAD and `origin/main` differ, both are noted.

## 1. Verified current state

### 1.1 Stage 0 (C11 compiler + VM)

- Pipeline: lexer/parser/semantic analysis/lowering/verifier/register VM.
  Artifacts are bytecode **BC 1.9, 37 opcodes numbered 0–36**.
- VM: `int32` cells by value, no aliasing. Limits: 10M steps, 256 call
  depth, 128 MiB managed working memory (`ctx`).
- Only four std.io intrinsics exist (`read_byte`, `write_byte`,
  `write_string`, `write_string_err`); explicitly "not an FFI".
- `execute_program` runs `main` once with fresh globals. No persistent
  entry, no re-entry, no callback invocation from C into L.
- Observer callback is observe-only: it cannot supply, veto or extend
  execution. It is not a host-call mechanism.
- Embedding = compile the Stage 0 C sources with `-DL_NO_MAIN`. There is
  no native linking path for L programs.

### 1.2 Stage 1 (L frontend)

- Not self-hosted. Stage 0 still builds and runs every Stage 1 tool.
- Subset only: scalars + nominal records. No enums, statics, arrays,
  `switch`, or emitted globals. It rejects non-`std.io` externs.
- Host is Node.js for project/filesystem access and `lpkg`. There is no
  native driver.
- Two grammars coexist during migration (bootstrap C-style and the
  replacement Nix-style forms). Neither is permanent; convergence is
  P7 work, not assumed done.

### 1.3 Types and values

- Primitive types: `int` (exactly 32-bit), `bool`, `byte`, `string`,
  `void`. No implicit conversions.
- Nominal structs/records: 1–64 scalar fields, copied by value,
  256-type budget. Scoped nominal enums exist in Stage 0 only.
  Transparent scalar aliases (`using` / `Name = alias Type;`).
- Fixed arrays exist in Stage 0 only and are not passable (no array
  parameters, returns, or whole-array assignment).
- Absent everywhere: `float`, `u32`, `i64`, bitwise/shift operators,
  pointers/slices, function values/closures, `Option`/`Result`,
  generics, dynamic strings, dynamic lists.

### 1.4 Standard library

- Five modules, 20 functions total: `std.io` (4 externs), `std.math`,
  `std.ascii`, `std.strings` (search-only), `std.fmt` (`write_int`).
- No filesystem, time, network, environment/`argv`, or process module.
  Host access beyond std.io does not exist yet.

### 1.5 Modules

- Explicit manifest (v1 JSON) required for every source command.
  Longest-prefix root mapping; no fallback search.
- `pub` is opt-in, default-private. DAG only: no cycles, no
  re-exports, no wildcard imports, no module `init`. Dependencies must
  be declared directly, not assumed transitively.
- Seed budgets: 256 modules, 1024 imports/module, 256 functions,
  1024 constants/statics/aliases, 256 structs/enums. These are
  seed-profile limits, not language limits (see P3).

### 1.6 Tests, build, platform, git

- Tests: 100% line/function/branch coverage gate applies to Stage 0 C
  only. Stage 1/L/JS coverage is black-box only.
- Build: `Makefile` plus Nix pinned to `nixos-26.05`, CI in place.
  Verified commands available now: `make test`, `make sanitize`,
  `make coverage`, `make fuzz`.
- wlroots on the dev machine (Nix store, **not** in the repo flake):
  wlroots 0.20.2, wayland-server 1.26.0, xkbcommon 1.13.2, pixman,
  libdrm. A parent Wayland session is present, so nested testing is
  possible today. `-DWLR_USE_UNSTABLE` is required; the wlroots API
  churns per release and must be pinned.
- Git: at audit time the local checkout was 101 commits behind
  `origin/main`. Async BC 1.10 task opcodes exist only on an unmerged
  review branch. That numbering collides with this change's BC 1.10
  hostcall; the collision is resolved in favour of hostcall, and any
  merged async work must renumber to a later minor.

## 2. This change (P1): the hostcall spine

BC 1.10, exactly version-checked (no range acceptance):

- `OP_HOST_CALL` plus a serialized host trailer in the artifact.
- `l_bind_host(...)` registers a host module (scalar/struct arguments
  and results only; no pointers cross the boundary).
- `ctx` gains a per-call `step_limit` so host-driven execution can be
  budgeted per call instead of only per program.
- Stage 0: general `pub extern` with scalar/struct signatures.
- Stage 1: still `std.io`-only. This divergence is documented and
  intentional; Stage 1 parity is P3/P7 work, not smuggled into P1.

Explicitly out of scope here: persistent VM exports (P2), string
crossing beyond the existing model (P3 design), any wlroots code (P4).

## 3. Roadmap P0–P7

Each phase lists: goal, acceptance criteria, dependencies, risks.
A phase is done only when its acceptance criteria pass under the
quality gates in section 6.

### P0 — Audit and spec freeze (done)

- Goal: verified baseline + this document + LWM-1 definition (sec. 4).
- Acceptance: every claim in section 1 traceable to the audit;
  BC 1.10 numbering and the async-branch collision recorded.
- Dependencies: none. Risks: audit drift — mitigated by following up
  against `3809c9d` and re-verifying BC version at P1 merge.

### P1 — Hostcall spine (this change)

- Goal: one narrow, versioned host boundary: `OP_HOST_CALL`,
  serialized trailer, `l_bind_host`, per-call step budget, general
  Stage 0 `pub extern`.
- Acceptance: `make test` green, `make sanitize` green, `make coverage`
  at 100% for Stage 0 C (new code included), BC 1.9 artifacts rejected
  and BC 1.10 emitted exactly, at least one non-std.io host module
  exercised end-to-end by a test with no pre-existing FFI.
- Dependencies: P0. Risks: trailer format becoming a de-facto ABI —
  keep it serialized/opaque and versioned; step-limit accounting must
  not be bypassable via nested host calls.

### P2 — Persistent VM exports

- Goal: call an exported L function from C with persistent globals and
  per-call budgets (alternative to a blocking poll in P4).
- Acceptance: C test calls an exported L function repeatedly across
  many host events with globals surviving between calls, each call
  independently step-limited, traps contained to that call.
- Dependencies: P1. Decide by LWM need: P2 is built only if the
  blocking-poll MVP (sec. 4) proves insufficient. Risks: re-entrancy
  and global-lifetime semantics becoming accidental language surface —
  specify before implementing.

### P3 — Systems slice pulled by LWM

- Goal: only the language/compiler features LWM (P4) actually needs:
  `u32`, bitwise and shift operators; arrays-of-structs and statics in
  Stage 1 **or** a Stage-0-syntax LWM decision (explicit choice, see
  sec. 7); string crossing design; raising the 256 seed limits where
  LWM hits them.
- Acceptance: each feature lands with negative tests (wrong type,
  overflow, out-of-bounds) under the same coverage gate; string
  crossing has a written encoding/ownership contract before code.
- Dependencies: P1 (hostcall is the consumer). Risks: scope creep
  into a general systems language — each item must name its LWM use
  case or be deferred.

### P4 — LWM: Wayland compositor bridge (separate repo `../lwm`)

- Goal: LWM-1 — one output, xdg-shell, tiling, focus, key handling,
  clean shutdown — with a C wlroots bridge and L policy.
- Size estimate: ~450–650 lines of C (setup/scene/xkb/cursor/seat/
  listener trampolines/handle registry) and ~200–300 lines of L policy.
- Acceptance: nested backend first; headless automated test; a test
  client in the LWM repo opens a toplevel, receives focus, tiles,
  handles a key en route, and LWM shuts down cleanly. wlroots version
  pinned (0.20.2 baseline); build does not silently float.
- Dependencies: P1, and the P3 items LWM needs. Risks: wlroots API
  churn per release (pin required), event-loop shape (sec. 4),
  xkbcommon keymap handling bugs.

### P5 — LWM features

- Goal: workspaces, floating, multi-output, config file, IPC;
  XWayland is a stretch goal only.
- Acceptance: each feature has a nested/headless test; no feature
  ships as a stub ("no fake features", sec. 6).
- Dependencies: P4 stable. Risks: multi-output doubles the handle/
  scene surface; config/IPC pull in P6 stdlib modules — sequence P6
  items on demand rather than all upfront.

### P6 — Stdlib systems modules

- Goal: `fs` (via hostcalls), `time`, `env`/`argv`, `process`, `net` —
  each as a host module, consumed from L stdlib over the P1 bridge or
  as VM intrinsics where that is demonstrably cheaper.
- Example projects mapping (target state):
  - `lfetch` (system info): needs `fs`/`env`/process output — P6 `fs`+`env`.
  - `lwatch` (watch a file/command): needs `fs` notify/`time`/`process`.
  - `lsock` (socket tool): needs P6 `net`.
  - `lbar` (status bar): needs P4/P5 IPC + `time`/`env`.
  - `lconfig` (config tool): needs P6 `fs` + strings work.
- Buildable today, verified: **only stdin filters** (byte-stream
  programs over the four std.io intrinsics, e.g. `rot13`, `wc`). Every
  other example above is blocked on a named P6 module; none may be
  presented as working before it lands.
- Acceptance: per module, a real implementation + black-box test
  through `make test`; documentation states mechanism (hostcall vs
  intrinsic) per module.
- Dependencies: P1; P4/P5 for `lbar`. Risks: designing six modules at
  once — land one module per pull (its example project is the test).

### P7 — Hardening and native gate

- Goal: decide performance/native strategy on evidence, not preference:
  bytecode→C transpile spike vs. VM perf measurements; Stage 1 parity
  or single grammar; self-hosting only after LWM runs.
- Acceptance: a written measurement report (same workloads, VM vs
  transpile spike) and an explicit decision; grammar convergence has
  a migration note + version bump if the 0.1.0 project subset changes.
- Dependencies: P4 running (self-hosting gate), P1–P3 landed.
  Risks: premature native codegen freezing the wrong IR — the spike
  informs, it does not commit.

Phase dependencies at a glance:

```text
P0 ──> P1 ──> P2 (only if LWM needs it) ──┐
              └──────> P3 ──> P4 ──> P5   │
                         └────> P6 ──────┘ (lbar also needs P5)
P4 (running) ──> P7
```

## 4. LWM architecture boundary (LWM-1)

Principle: **C owns mechanism, L owns policy.**

- C side (`../lwm`, wlroots bridge): server/output/scene setup,
  xkbcommon keymaps, cursor/seat plumbing, wlroots listener
  trampolines, and a **handle registry**. wlroots objects never cross
  into L: L sees only **generational integer handles** (index +
  generation), never pointers. A stale handle is a defined error,
  not a dangling-pointer risk. Expect ~450–650 lines of C.
- L side (policy, ~200–300 lines): layout/tiling tables, focus rules,
  key bindings, workspace bookkeeping. Pure decisions over handles
  and plain scalars/structs; no wayland types in L source.
- Event flow, two options:
  1. **Blocking poll (preferred MVP):** L calls a host
     `host_next_event(...)` that blocks in the C event loop and
     returns the next event as a struct; L dispatches and calls back
     for effects. One thread, no re-entrancy, fits P1 as-is.
  2. **Exported callback:** C calls back into an exported L
     `on_event` (requires P2 persistent exports). More flexible,
     more lifetime risk.
  Decision rule: start with (1); adopt (2) only if LWM-1 shows a
  concrete need P2 can name. Record the choice in the LWM repo.
- LWM-1 scope (freeze for P4): exactly 1 output, xdg-shell toplevels,
  tiling layout, focus follows rules, keyboard shortcuts, clean
  shutdown.Everything else is P5.

## 5. Repository structure proposals

### 5.1 This repo (`l-systems`) during P1–P7

```text
docs/SYSTEMS-ROADMAP.md      this document
docs/BYTECODE.md             BC 1.10 hostcall trailer (update in P1)
spec/                        hostcall + string-crossing contracts
src/stage0/                  OP_HOST_CALL, l_bind_host, step_limit
stdlib/                      std.io stays intrinsic; P6 modules added here
examples/                    replacement/ stays; stdin filters only until P6
tests/                       hostcall tests must meet Stage 0 coverage gate
```

No LWM code lands here. No second grammar work beyond P3/P7 decisions.

### 5.2 New repo (`../lwm`)

```text
../lwm/
  flake.nix / Makefile       pins wlroots 0.20.2 set (mirror, do not float)
  c/
    bridge.c/.h              generational handle registry
    wlroots_setup.c          backend, renderer, scene, output
    seat.c                   xkbcommon, cursor, keyboard, listeners
    trampolines.c            wlroots listeners -> hostcall events
  l/
    policy.l                 LWM-1 tiling/focus/keys (host_next_event loop)
    handles.l                handle types + stale-handle checks
  tests/
    headless/                automated LWM-1 run, no display needed
    client/                  tiny xdg-shell test client (in-repo)
  README.md                  nested/headless run instructions, pinned versions
```

The `l/` policy code consumes `l-systems` bytecode through the P1
hostcall bridge; the bridge links Stage 0 sources with `-DL_NO_MAIN`
until/unless P7 changes the embedding story.

## 6. Quality gates (all phases)

- `make test`, `make sanitize`, `make coverage` green; Stage 0 C stays
  at **100% line/function/branch** coverage, new code included.
- Bytecode is **exact-version** checked: BC 1.10 artifacts only after
  P1; older versions rejected with recompile guidance. No range
  acceptance, ever, without a spec change.
- **No fake features:** no stubs, no placeholder modules, no
  documented-but-unimplemented APIs. If P6 has not landed `net`,
  `lsock` does not exist yet — not even as a demo.
- Negative tests for every new boundary (bad handle, bad trailer,
  step-limit exhaustion, type mismatch) in the same change.
- One clean, bisectable commit per landable unit; docs updated in the
  same change as the behaviour they describe.

## 7. Open decisions

1. **Event flow:** blocking `host_next_event` (preferred) vs. P2
   exported `on_event`. Decide at P4 start by named LWM-1 need.
2. **Stage 1 hostcall:** when/if Stage 1 emits non-std.io externs, and
   whether LWM policy is written in Stage 0 syntax instead (P3 choice).
3. **String crossing:** encoding, ownership, length limits, and error
   model for strings over `OP_HOST_CALL`. Design before P3 code.
4. **Async renumbering:** unmerged BC 1.10 task opcodes must move to a
   later minor; owner and target version TBD at merge time.
5. **256-limit raises:** which seed budgets LWM actually hits, and the
   new values, decided per-feature in P3 (not a blanket raise).
6. **wlroots pinning:** 0.20.2 baseline; upgrade cadence and who owns
   API-churn fixes. `-DWLR_USE_UNSTABLE` stays until wlroots says no.
7. **P6 mechanism per module:** hostcall-hosted vs. VM intrinsic,
   decided per module with its example project as the acceptance test.
8. **P7 native gate:** transpile-to-C vs. VM optimization, decided by
   measurements; self-hosting explicitly gated on "LWM runs".
9. **Config/IPC formats (P5):** pull in P6 `fs` when P5 needs them;
   not designed in advance here.

## 8. Non-goals

- No general FFI, no pointers across any boundary, no GC, no generics,
  no dynamic typing in this roadmap.
- No embedding rewrite before P7 evidence; `-DL_NO_MAIN` stays.
- No promise that Stage 1, the stdlib, or LWM features exist until
  their phase's acceptance criteria pass. Today's buildable set is
  Stage 0 programs and stdin filters, exactly as audited above.
