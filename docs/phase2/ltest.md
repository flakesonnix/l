# `.ltest` mode — design

Status: **design only, not implemented.** This note specifies a Phase 2a
core (`l test`, one file, Stage 0 grammar), a Phase 2b project layer
(`lpkg test`), and reserved future extensions. No code, fixtures, or
registrations change with this document.

Decisions up front:

| Area | Decision (2a unless stated) |
| --- | --- |
| File shape | Ordinary Stage 0 L source, `.ltest` extension, one `int main()` per file, return `0` = pass / nonzero = failed assertion id. No new syntax, tokens, intrinsics, or bytecode version. |
| Assertions | Return codes in L (primary). Captured stdout/stderr/stdin compared host-side. Embedder `expect_*` hostcalls are Phase 2b, embedder-only. |
| Expected failure | Sibling sidecar `<input>.expected` (`expect=pass\|fail\|trap\|compile-error`, …). No comment directives, no grammar annotation. |
| Setup/teardown | Per-file isolation by the runner (fresh context/globals/streams/step budget). In-file helpers callable from `main`. Runner-invoked `setup`/`teardown`/`test_*` are reserved for 2b (need a non-entry call API). |
| Discovery | Core: `l test FILE` (single file, no directory walk in C). Project: `lpkg test` discovers `test/**/*.ltest` (2b). `l pkg test` works for free via existing `l pkg` exec passthrough. |
| Output | Text default; `--format json` stable schema v1 (base64 captures). `lpkg test` aggregates per-file JSON. |
| Exit codes | `0` pass, **`1` test failure (new)**, `65` compile/load error, `70` unexpected trap, `64` usage, `74` I/O, `71` startup OOM (existing). Precedence for aggregates documented in §10. |
| Verbs mask | `test` mode: `V_TEST\|V_CHECK\|V_INSPECT` (was `0`). Bytecode mode gains `V_TEST`. `run`/`compile` on `.ltest` stay `65` (escape hatch `--mode l`). |

## 1. Current state (grounding)

- **Mode registry.** `bootstrap/stage0/main.c:19-30`: verb bits
  `V_CHECK=1, V_RUN=2, V_COMPILE=4, V_INSPECT=8`; the `test` row is
  `{"test", ".ltest", "L test", 0}` (`main.c:27`). With mask `0` every
  verb is rejected at the mode gate (`main.c:126`, status 65) before the
  manifest requirement (`main.c:129`). `docs/MODES.md:44-56` documents
  this matrix; `tests/run.sh:242-259` asserts it.
- **CLI parsing.** Only `check|run|compile|inspect` plus the early
  `pkg` exec dispatch are recognised (`main.c:85-93`); anything else is
  usage `64` (`main.c:11-17`). Options are post-verb, single-instance
  (`--manifest`, `--mode`, `-o`); duplicates/missing values are `64`
  (`main.c:96-107`). `l pkg …` resolves `/proc/self/exe`, swaps in the
  sibling `lpkg`, and `execv`s it verbatim — streams and status pass
  through, sibling-missing is `74` (`main.c:44-58`). SIGPIPE is ignored
  so broken pipes surface as I/O errors (`main.c:81-84`).
- **Mode precedence** (`docs/MODES.md:21-38`, `main.c:125`): LBC magic >
  `--mode` > extension > legacy `l`. A `.ltest` file containing LBC
  bytes therefore runs as bytecode under any verb gate that admits it.
- **Source pipeline is mode-agnostic once the gate passes:**
  manifest required → `load_modules` → `analyze` → `lower` → `verify`
  (`main.c:128-135`). `run` execution truncates the entry result to a
  byte (`main.c:138`, `(uint32_t)execute_program(...) & 255u`) — a test
  runner must not reuse that truncation as its verdict (see §10).
- **Entry rule.** The entry module must contain unscoped
  `int main()` with no parameters (`bootstrap/stage0/semantic.c:784-791`),
  enforced for every compilation today. There is no API to call a
  non-entry function: `execute_program*` enters `p->entry` only
  (`bootstrap/stage0/vm.c:265-289`); the callee runner `run()` is static.
- **Module-file mapping.** Imports resolve by appending `.l`
  (`bootstrap/stage0/modules.c:22-29`), so a `.ltest` file can never be
  imported. The *entry* file is exempt from the canonical `.l` path
  when its extension is foreign and it sits inside a manifest root
  (`modules.c:105-117`): a `.ltest` entry already loads today subject
  to the mode gate, provided the manifest has a root covering it and
  the module declaration matches that root's prefix.
- **Limits are inherited:** 10M steps default (embedder-settable
  `ctx->step_limit`, `bootstrap/stage0/l.h:50`), call depth 256,
  128 MiB managed memory (`docs/BYTECODE.md:105-110`). Traps set status
  `70` and `longjmp` via `fail()` (`vm.c:17-20`, `bootstrap/stage0/common.c:9-20`);
  `fail()` is also the single funnel for compiler/VM diagnostics —
  currently hard-coded to `stderr` (`common.c:10-17`), with one stray
  warning bypass (`semantic.c:669`).
- **I/O intrinsics** are the fixed `std.io` externs (`stdlib/io.l:4-14`,
  `semantic.c:99-114`); every other `pub extern` is a host call resolved
  only against embedder bindings (`vm.c:206-224`, `l_bind_host`
  `vm.c:256-263`). The CLI binds no hosts at all (`docs/MODES.md:131-134`).
  `execute_program_io` already accepts caller-owned stdin/stdout/stderr
  `FILE *`s (`vm.c:269-271`) — the capture mechanism a runner needs.
- **Observation.** `execute_program_observed` reports each instruction
  before it executes, including trapping instructions and returns
  (`docs/BYTECODE.md:185-189`). With the `Program` in hand an observer
  can identify the trapping / returning instruction and read its
  line/column (`l.h:219`) and `source_path` (`lir.c:318`) — failure
  locations without any L-visible change.
- **Existing test pattern.** `tests/stdlib/{math,ascii,strings,fmt}.l`
  are the template: `module app.<name>;`, imports, helpers, and
  `int main()` that `return N` at the first failed check (`N` is a
  per-file assertion-group id, e.g. `math.l:9-37` returns 1–6) and
  `return 0` at the end. `tests/run.sh:168-182` runs each from source
  (exit 0 expected), compares stdout byte-exactly (empty except `fmt`,
  whose expected bytes are generated inline at `run.sh:172-173`), then
  recompiles to `.lbc` and re-runs to prove source/bytecode parity.
  Inline `program N '…'` cases (`run.sh:27-151`) additionally assert
  VM traps: exit `70` plus a `VM trap: …` stderr substring.
- **Embedder test pattern.** `tests/hostcall.c` is the working model
  for an in-process harness: fresh `Context` per case, `setjmp`-guarded
  compile/execute helpers (`hostcall.c:44-76`), `l_bind_host` by exact
  linked name (`hostcall.c:177-183`), per-case step-limit override
  (`hostcall.c:256`).
- **`lpkg` today.** Verbs are `new|add|lock|fetch|check|build|run`
  (`bootstrap/lpkg/lpkg.mjs:33-40,292-297`); options are declared once
  in `parseArgs` (`lpkg.mjs:276-279`); the package is found by walking
  up to `lpkg.l` (`lpkg.mjs:84-92`); a temp workspace is provided by
  `sandbox()` (`lpkg.mjs:94-97`); subprocesses go through `launch()`
  with an 8 MiB buffer cap and no timeout (`lpkg.mjs:99-109`); the VM
  path is resolved per layout (`lpkg.mjs:20-25`); unhandled errors
  exit `65`, usage `64` (`lpkg.mjs:317-322`). The lock hash covers
  only files matching `^[A-Za-z_][A-Za-z_0-9]*\.l$`
  (`bootstrap/lpkg/source-hash.mjs:11-13`) — `.ltest` files are
  invisible to locking by construction.
- **Exit-code vocabulary.** `64` usage, `65` compile/format, `70` VM
  trap, `71` startup allocation failure, `74` file error
  (`docs/DEVELOPMENT.md:123-125`; `main.c:118` is the only `71`).
  Program results alias these today: `l run` of
  `int main(){return 65;}` exits 65 (`main.c:138`).

## 2. Scope

**Phase 2a (this design's normative core):**

1. New `test` verb in `l` for one `.ltest` source file (with
   `--manifest`) or one `.lbc` (no manifest), per §8.
2. Sidecar expectations + `--stdin`/`--expect-stdout`/`--step-limit`/
   `--format` options, per §5–§6.
3. The diagnostics-stream refactor prerequisite (§12) so diagnostics
   can be captured and matched in-process.
4. Migration of the four `tests/stdlib/*.l` fixtures and the
   `tests/run.sh` mode-matrix updates (§11).

**Phase 2b (specified, not 2a):**

5. `lpkg test` discovery/aggregation (§8.3) for Stage 0-grammar test
   files; Stage 1-grammar `.ltest` waits on the Stage 1 driver
   accepting `.ltest` entries (prerequisite, §13).
6. Embedder `expect_*` hostcalls via a C harness library (§4.3).

**Deferred / rejected for now:** multi-case files (`test_*` functions,
runner-invoked `setup`/`teardown`) — needs a non-entry execution API
and a semantic relaxation; wall-clock timeouts; TAP output; comment
directives; grammar annotations (§7, §13).

Non-goals: no new L syntax or keywords, no new VM intrinsics, no
bytecode/IR version bump, no host capability granted by the CLI,
no shelling out to user commands for setup/teardown.

## 3. File shape (2a, normative)

A `.ltest` file is an ordinary Stage 0 source file. Example — the
migrated `math` fixture, unchanged except for the filename:

```l
module app.math;

import std.math as math;

int main() {
    int min_int = -2147483648;
    int max_int = 2147483647;

    if (math::min(min_int, max_int) != min_int ||
        math::min(7, 7) != 7) return 1;

    if (math::sign(0) != 0) return 3;
    // … (ids 1–6 as today, see tests/stdlib/math.l)

    return 0;
}
```

Rules:

1. **Grammar:** the existing Stage 0 replacement syntax only — same
   lexer, parser, analyser, verifier as `.l`. (Stage 1 `fn`/`let`
   grammar is a different compiler's input; see §8.3/§13.)
2. **Module declaration** required as usual. The entry must sit inside
   a manifest module root; the foreign-extension allowance
   (`modules.c:113-116`) means `module app.math;` in `math.ltest`
   under a root with prefix `app` loads without a manifest change.
   Follow-up renames (`app.math_test` + `math_test.ltest`) must move
   module name and filename together; 2a keeps existing names to
   minimise diff (§11).
3. **Entry:** exactly one unscoped `int main()` in the entry module —
   already enforced (`semantic.c:784-791`), no relaxation in 2a.
   Test files are **leaves**: nothing may import a `.ltest` module
   (imports append `.l`, `modules.c:27`).
4. **Helpers/constants/imports** are ordinary module members, as in
   today's fixtures (`ascii.l:5-15`).
5. **Classification:** `.ltest` extension, or `--mode test` on any
   non-magic input. LBC magic still wins (`main.c:125`), so
   `l test x.ltest` on bytecode bytes is a bytecode test.
6. **Manifest required** for source tests, exactly as for `run`
   (`main.c:129`). Bytecode tests need none.

One file = one test case (verdict per file). Sub-checks inside the
file are sequenced by `main`, fail-fast, matching today's fixtures.

## 4. Assertions without new intrinsics

Three layers, in order of preference. Layers 1–2 need no new
intrinsics, opcodes, or L-visible API.

### 4.1 Return codes (primary)

- `return 0` = pass. Any other normal return = **failed**, and the
  raw `int32` is the assertion-group id (today's `return 1; … return 6;`
  discipline in `math.l`).
- Ids are small positive integers assigned in source order, **stable
  once committed** — renumbering silently breaks sidecar `return=`
  expectations and CI history. A comment above each return may carry
  a human label; comments are documentation only in 2a.
- Fail-fast is the semantics: the first failing check ends the case;
  later checks do not run. (Accumulate-all reporting is the 2b
  hostcall layer's job, §4.3.)
- **Location for free:** the runner installs an observer
  (`execute_program_observed`, `vm.c:273-289`) and records the
  `OP_RETURN` instruction executed in the entry function
  (`ev.function == p->entry`, opcode read from
  `p->functions[ev.function].code[ev.pc]`). Its line/column become
  `failure.line/column` in the report (§9). Best practice therefore
  remains: return the id directly from `main` (a helper's return
  propagated through `main` still localises to `main`'s return site).
- Negative return values are legal and reported raw; verdict is
  `raw != 0`. A test returning `70` as an assertion id is
  **unambiguous in-process** (normal return vs. trap `longjmp`,
  `vm.c:17-20`) and in JSON; only the process exit code needs care,
  handled by the new failure code `1` (§10).

### 4.2 Captured streams (host-side comparisons)

The runner executes with `execute_program_io` into per-case temp
streams (stdin/stdout/stderr `FILE *`s it owns and does not close
early — `docs/BYTECODE.md:114-120`):

- **stdin:** empty (immediate EOF) by default; `--stdin FILE` or
  sidecar `stdin_file=` (§5) supplies bytes. This replaces shell
  piping (cf. the `lconfig` stdin cases, `run.sh:185-188`).
- **stdout/stderr:** compared byte-exactly host-side. Defaults are
  strict — **empty stdout and empty stderr expected** — mirroring
  `run.sh:170-181` (`cmp` against empty, `test ! -s stderr`), so
  stray output is a failure, not noise. `--expect-stdout FILE` or
  sidecar `stdout_file=` relaxes stdout; stderr defaults stay strict
  (the runner's own compile/trap diagnostics travel on the separate
  diagnostics channel, §12, never into captured program stderr).
- Capture is disk-backed temp files, read back with a cap
  (suggested 8 MiB, matching `lpkg.mjs:100`'s buffer precedent):
  beyond the cap the report carries `truncated: true` plus total
  length, and any expectation comparison against truncated bytes
  fails rather than silently passing.

### 4.3 Embedder `expect_*` hostcalls (Phase 2b, embedder-only)

For C harnesses (the `tests/hostcall.c` lineage), a recorder host set
is specified but **not bound by the CLI in 2a**:

- Declarations live in a test-only L module, e.g.
  `pub extern void expect_int_eq(int actual, int expected, string label);`
  Every non-`std.io` extern is a host call (`semantic.c:112-113`), so
  no VM change is needed to declare them.
- The harness scans `Program.hosts` after verify and binds entries
  whose leaf name (after the last `::` of the linked name,
  `lir.c:269-272,334`) is in the reserved set
  (`expect_int_eq`, `expect_bool_eq`, `expect_string_eq`,
  `expect_true`, …), validating parameter count/types against the
  `IrHost` record (`l.h:238`). Signature mismatch ⇒ harness error,
  not a silent bind. Suffix matching is necessary because linked
  names embed the user manifest's package name — exact-string binding
  (as in `hostcall.c:14-21`) cannot be generic.
- Semantics: the host **records** the expectation (label, actual,
  expected) into per-case userdata and returns `0` so execution
  continues and collects all failures; an internal harness error
  returns nonzero ⇒ trap `70` "host function failed" (`vm.c:220`),
  which stays an *error*, distinct from recorded failures.
  After execution, any recorded failure makes the outcome `failed`
  even if `main` returned `0` (runner ANDs the channels; §9 shows
  both). Record count and string sizes are bounded (suggested caps:
  1024 records, `L_MAX_STRING` per string via `string_view`,
  `l.h:262-269`).
- **Location caveat:** `HostCall` carries no caller PC (`l.h:254-270`),
  so hostcall failures localise by `label` string only. Files should
  pass stable labels (`"min_int"`, …).
- **CLI stance:** 2a CLI binds nothing, preserving
  `docs/MODES.md:131-134`. Under `l test`, an unbound expect host
  traps `70` "unbound host function" (`vm.c:211`) ⇒ error outcome
  (or a matched `expect=trap`, §6). A future CLI binding of the
  recorder set is a capability decision — the recorder touches no
  filesystem/env but does become CLI surface — deferred to its own
  review (§13).

## 5. Expectations: sidecar + CLI flags

One optional sidecar per input, named **`<input path>.expected`**
(`math.ltest.expected`, `prog.lbc.expected`). Appending avoids ever
matching the `*.ltest` discovery glob. Absent sidecar = defaults:
`expect=pass`, empty stdout/stderr, empty stdin.

Sidecar grammar (v1): UTF-8 text, LF lines, `#` comments, blank lines
ignored, `key=value` per line. Unknown keys, duplicate keys, malformed
lines, or values outside the enums below are a format error ⇒ `65`
with a diagnostic naming the sidecar (same posture as a bad manifest).
Path values (`stdin_file`, `stdout_file`) must be relative to the
sidecar's directory and may not contain `..` components or be
absolute; violations are `65`. (Test files execute arbitrary VM code
anyway, so this is hygiene, not a sandbox boundary.)

| Key | Values | Meaning |
| --- | --- | --- |
| `expect` | `pass` (default) \| `fail` \| `trap` \| `compile-error` | §6 matrix |
| `return` | decimal int32 | With `expect=fail`: exact required raw return. With `expect=pass`: forbidden (`65`). |
| `trap_contains` | substring | With `expect=trap`: required substring of the trap diagnostic (§12 makes this matchable). |
| `diagnostic_contains` | substring | With `expect=compile-error`: required substring of the captured compile diagnostic (mirrors `grep -Fq` in `run.sh`). |
| `stdout_file` | relative path | Byte-exact expected stdout. Mismatch ⇒ failure regardless of `expect`. |
| `stdin_file` | relative path | Bytes fed as stdin. |

CLI flags (single-file `l test` only): `--stdin FILE`,
`--expect-stdout FILE`, `--step-limit N`, `--format text|json`.
Precedence: **CLI flag > sidecar > default** for the same datum
(e.g. `--expect-stdout` overrides `stdout_file=`), so a bytecode test
can reuse a source test's golden file explicitly. Repeating the same
flag is usage `64` (mirrors `--mode`, `main.c:102-104`).
`--step-limit N` sets `ctx->step_limit` before execution
(`hostcall.c:256` precedent); `0` = default 10M; non-numeric/negative
⇒ `64`. There is no wall-clock timeout in 2a (§13).

## 6. Expected failure

Outcomes are `passed | failed | error`. An expectation *met* is
always `passed` (exit `0`); the report records `expectation` verbatim
so CI can distinguish a plain pass from an expected failure that
happened to pass.

| `expect=` | Runner observation | `passed` iff | else |
| --- | --- | --- | --- |
| `pass` (default) | compile → execute | compiles, returns `0`, stdout/stderr match (default empty) | return≠0 / IO mismatch ⇒ `failed` (1); trap ⇒ `error` (70); compile error ⇒ `error` (65) |
| `fail` | compile → execute | returns nonzero (and `return=` matches if given), IO matches | returns `0` ⇒ `failed` (1); trap ⇒ `error` (70) |
| `trap` | compile → execute (trap expected) | VM traps (`70`) and `trap_contains` (if given) matches the captured diagnostic; observer's last instruction localises it | normal return ⇒ `failed` (1); compile error ⇒ `error` (65) |
| `compile-error` | compile only | compilation fails with status `65` and `diagnostic_contains` (if given) matches; no execution, no `.lbc` written | compiles ⇒ `failed` (1) |

Notes:

- `expect=trap` subsumes today's `program 70 '…' 'VM trap: …'`
  pattern (`run.sh:27-45`): e.g. division-by-zero, bounds, overflow,
  step-limit (`while(true){}`), unbound-host cases become committed
  `.ltest` fixtures with `expect=trap` + `trap_contains=division by zero`
  instead of generated shell strings.
- `expect=compile-error` likewise absorbs the `65` diagnostic cases
  (`run.sh:197-239`): type errors, `break` outside a loop, slot
  initialisation, bad bytecode — bytecode cases stay in the shell/C
  suites (they are not `.ltest`-shaped), but source-shape ones migrate.
- A matched expectation must never leak the underlying status to the
  process exit code: expected trap ⇒ exit `0`, not `70`; expected
  compile error ⇒ `0`, not `65` (§10).
- "Expected failure" in prose = `expect=fail|trap|compile-error`.
  There is no skip/xfail-running state in 2a: an expected-failure
  file always executes (or attempts compilation).

### Alternatives considered for expectation syntax

| Option | Verdict |
| --- | --- |
| Sidecar `<input>.expected` (chosen) | Survives `.lbc` (path-keyed), parseable identically in C and Node, diffable, doesn't touch the L grammar. Cost: a second file per special case. |
| Comment directives (`//@expect-trap …`) | Rejected for 2a: needs lexer-aware scanning (comments vs. string literals), is stripped from `.lbc`, and diverges between Stage 0/Stage 1 comment rules. Revisit only if sidecars prove annoying. |
| Filename suffixes (`*_trap.ltest`) | Rejected: encodes only a coarse class, no message/return detail, pollutes module/file naming. |
| Grammar annotation (`int main() expect trap`) | Rejected: parser + semantic + (eventually) bytecode-surface changes for what is runner metadata, not program semantics. |
| Sidecar as JSON (`<input>.expected.json`) | Deferred: the C runner has no general JSON parser (manifest parsing in `config.c` is schema-specific); the v1 line format parses trivially in both implementations. JSON sidecars can be added later without breaking v1 readers if keys stay identical. |

## 7. Setup/teardown and isolation

**2a — isolation is the runner's, helpers are the file's:**

- Per file, the runner creates a **fresh `Context`** (fresh
  allocations, `cleanup()` after), so host bindings, step budget,
  and diagnostics state cannot leak between files. This mirrors
  `hostcall.c`'s per-case `new_context`/`destroy` (`hostcall.c:32-41`)
  and is mandatory because `ctx->status` and the `setjmp` failure
  state are sticky (`common.c:18-19`).
- Per execution, globals/statics re-initialise from the program image
  (`vm.c:278-283`) and stream intrinsics go to fresh temp files —
  so static state mutated by one case is invisible to the next even
  within one process. There is no cross-file mutable state to tear
  down in the pure VM.
- In-file, setup/teardown are plain helpers invoked from `main`,
  e.g. `if (setup() != 0) return 100; … teardown(); return 0;`
  (return-id namespace is file-local; the `100+` offset is a style
  suggestion separating fixture setup from assertions).
  **Trap-path caveat, stated plainly:** a VM trap `longjmp`s past any
  in-L teardown (`vm.c:17-20`). In 2a nothing external exists to clean
  up (no hosts bound by the CLI, temp streams are runner-owned), so
  this is acceptable; files needing guaranteed teardown must not rely
  on it.
- External setup commands (sidecar `setup=sh …`) are **rejected**:
  arbitrary shell execution from a data file, non-portable, and a
  supply-chain hazard in `lpkg test` over dependency trees.

**Reserved for 2b (names reserved, semantics not yet active):**
runner-invoked `setup`/`teardown` and per-function `test_*` cases.
Prerequisites, neither in 2a: (i) a public embedder API to execute a
named non-entry function (`execute_function_io(ctx, p, linked_name,
args…)` wrapping the static `run()`, `vm.c:67`) — an `l.h` addition,
no bytecode change; (ii) a semantic relaxation of the `int main()`
requirement when mode is `test` and `test_*` functions are present
(`semantic.c:784-791` needs mode awareness). Designed migration:
a 2a file keeps working — the 2b runner synthesises the wrapper
`setup(); r = main(); teardown();` at load time when no `test_*`
functions exist, and calls `teardown` on assertion failure (still
not on trap; trap-path cleanup remains the embedder's fresh-context
reset). 2a files must therefore not define `setup`/`teardown`/`test_*`
expecting runner invocation — calling them from `main` remains legal.

## 8. Discovery and CLI surface

### 8.1 Core verb: `l test`

```sh
l test FILE.ltest --manifest PACKAGE.json [--mode MODE]
       [--format text|json] [--stdin FILE] [--expect-stdout FILE]
       [--step-limit N]
l test FILE.lbc [--format text|json] [--stdin FILE]
       [--expect-stdout FILE] [--step-limit N]
```

- Exactly **one** input file (the existing single-input argv shape,
  `main.c:94-108`, gains the `test` verb and its flags; unknown flags,
  duplicates, missing values ⇒ `64`). **No directory recursion in C**
  — discovery is the caller's job (§8.3), keeping the Stage 0 binary
  free of tree-walking policy (symlinks, ordering, caps).
- `MODES` changes: add `V_TEST=16`; `test` row mask becomes
  `V_TEST|V_CHECK|V_INSPECT`; `bytecode` row gains `V_TEST`.
  Consequences for the default-by-extension matrix:

  | Input | check | run | compile | inspect | **test** |
  | --- | --- | --- | --- | --- | --- |
  | `.ltest` / `--mode test` | source ✓ | **65** | **65** | source ✓ | **source, judged** |
  | `.lbc` / LBC magic | ✓ | ✓ | **65** | ✓ | **bytecode, judged** |

  `check`/`inspect` are granted because they are the non-executing
  tail of the shared pipeline (`main.c:128-144`) and cost nothing;
  `run`/`compile` stay gated so a test file is never silently just a
  program or a manifest-free `.lbc` (which would drop sidecar
  expectations). The documented escape hatch `--mode l` already
  permits all of them explicitly (`docs/MODES.md:37,80-82`) and the
  migration in §11 uses it for bytecode-parity checks.
- Execution branch: `test` runs the judged path (§4–§6) under the
  existing `setjmp` umbrella (`main.c:120`), with a fresh `Context`
  per invocation (single-file core) / per file (embedder, `lpkg`).
- `l test` on a plain `.l` file without `--mode test` ⇒ mode gate
  `65` mentioning mode `'l'` (consistent with `main.c:126`).
  `l test --mode test foo.l --manifest …` is the explicit form.

### 8.2 What `l test` does not do

No discovery, no parallelism, no aggregation, no `lpkg.l` reading
(Stage 0 never discovers manifests — `docs/LPKG.md:69-71`). Those
belong to `lpkg` (Node) or the invoking shell/`make`.

### 8.3 Project verb: `lpkg test` (Phase 2b)

```sh
lpkg test [--locked] [--offline] [--format text|json] [--step-limit N]
l pkg test …        # free: run_pkg forwards verbatim (main.c:85)
```

- **Discovery root:** `<package>/test/**/*.ltest` only (sibling of the
  manifest `source` dir). Rationale: `source/` is the shipped,
  lock-hashed tree (`source-hash.mjs:13` hashes only `*.l`, so tests
  there would neither pollute nor be pinned — invisible either way);
  a dedicated `test/` root keeps production sources clean and mirrors
  this repo's own `tests/` layout. Files elsewhere are ignored
  (documented), `target/` and VCS dirs excluded.
- **File policy** (mirroring `source-hash.mjs:15-45`): regular files
  only, no symlink directories, basename must match
  `^[A-Za-z_][A-Za-z_0-9]*\.ltest$`, sorted byte-order, caps
  (1024 files) exceeded ⇒ `lpkg` error `65` via the existing catch
  (`lpkg.mjs:320-322`). Zero discovered files ⇒ error `65`
  ("no test files") rather than a vacuous pass — a typo'd path must
  not look green. (Override hatch if ever needed: explicit file args
  are out of scope for the v1 verb.)
- **Manifest synthesis:** in the existing `sandbox()` temp workspace
  (`lpkg.mjs:94-97`), `lpkg test` writes a Stage 0 `package.json`
  derived from the resolved graph (the `build()` precedent writes
  `package.json` from resolver stdout, `lpkg.mjs:243-246`), extended
  with a test root `{package: <root>, prefix: "<prefix>_test",
  path: "<pkg>/test"}`. The `<prefix>_test` prefix namespaces test
  modules (`module wc_test.main;` in `test/main.ltest`) and cannot
  collide with the source root: prefix matching is boundary-aware
  (`modules.c:13`), and longest-prefix wins for `wc.*` imports from
  test files. Same-package edges need no new dependency declaration
  (`modules.c:40-45`). **No `lpkg.l` schema change in 2b** — the
  exact-keys check (`lpkg.mjs:65-72`) is untouched; a future
  `test = "…"` field is a manifest-version decision, not this one.
- **Execution:** per file, spawn the resolved VM
  (`lpkg.mjs:22`-style path) as `l test <file> --manifest <tmp> --format json`,
  capturing via `launch()` (add a per-file wall-clock backstop,
  suggested 30 s as in `tests/modes.mjs:16`; step limit remains the
  deterministic bound). Parse each JSON object, merge into the
  aggregate (§9.3), print aggregate (text default derives from the
  same objects), exit per §10 precedence. Sequential in 2b;
  files are independent processes so `--jobs` is a safe later add.
- **Grammar limitation, stated honestly:** `lpkg` projects compile
  with the Stage 1 (`fn`/`let`) driver, while 2a `.ltest` files are
  Stage 0 grammar. `lpkg test` in 2b therefore runs **Stage 0-grammar**
  test files against a project's Stage 0-visible sources only where
  those compile under Stage 0; full Stage 1 support waits on the
  Stage 1 driver accepting `.ltest` entries and emitting bytecode
  that `l test <file>.lbc` judges (the bytecode arm of §8.1 exists
  precisely for this). Until then, `lpkg test` on a pure Stage 1
  project reports compile errors (`65`) per file — visible, not
  silently green.

## 9. Machine-readable output

### 9.1 Text (default)

One line per file on stdout; a failing case adds indented detail
lines; captured program output is **not** echoed (it is data, §9.2).
Runner diagnostics for `error` outcomes go to stderr as today.

```text
PASS tests/stdlib/math.ltest
FAIL tests/stdlib/strings.ltest: return 4 at tests/stdlib/strings.ltest:29:9
FAIL tests/stdlib/fmt.ltest: stdout mismatch (expected 29 bytes, got 24, first difference at byte 12)
ERROR tests/stdlib/div.ltest: trap 70: division by zero at tests/stdlib/div.ltest:7:14
ERROR tests/stdlib/bad.ltest: compile error 65: tests/stdlib/bad.ltest:2:12: error: expected int, got bool
PASS tests/stdlib/legacy.ltest (expected trap: division by zero)
```

Broken-pipe/report-write failures ⇒ `74`, via the existing
`fflush` check pattern (`main.c:140-143`).

### 9.2 JSON (`--format json`, schema v1)

One object on stdout for single-file `l test`. Diagnostics never
pollute it (captured channel, §12); stderr stays empty on a judged
run except for report-write failures.

```json
{
  "version": 1,
  "tool": "l test",
  "file": "tests/stdlib/strings.ltest",
  "module": "app.strings",
  "expectation": {"expect": "pass", "source": "sidecar|cli|default"},
  "outcome": "failed",
  "return_code_raw": 4,
  "return_code": 4,
  "failure": {"line": 29, "column": 9},
  "trap": null,
  "compile_error": null,
  "stdout_base64": "",
  "stdout_length": 0,
  "stderr_base64": "",
  "stderr_length": 0,
  "stdout_match": true,
  "diagnostic": "",
  "instructions": 12345
}
```

Field rules:

- `outcome`: `passed|failed|error` (§6). `expectation_met` is
  derivable (`outcome == "passed"`); the raw expectation is echoed
  for CI archaeology.
- `return_code_raw`: the entry's actual `int32` on normal return,
  `null` on trap/compile-error. `return_code` = raw `& 255`
  (parity with `l run`, `main.c:138`) for consumers that think in
  exit bytes; the raw value is authoritative.
- `failure`: `{line, column}` of the entry `OP_RETURN` (§4.1) when
  `failed` by return; `null` otherwise. `line`/`column` are `null`
  for bytecode without source positions (loader-dependent; never
  fabricated).
- `trap`: `{status: 70, message: "division by zero", line, column}`
  when trapped — message without the `VM trap: ` prefix, line/column
  from the observer's last instruction. `compile_error`:
  `{status: 65, message: "…"}` with the first diagnostic line.
  `diagnostic` carries the full captured diagnostics text (possibly
  multi-line) in all outcomes.
- `stdout_base64`/`stderr_base64`: **base64, always.** Program
  output routinely contains NUL and non-UTF-8 bytes (`strings.l`
  payloads are `"\xC3\xA9\0\x80\xFF"`, `tests/stdlib/strings.l:34`);
  a JSON string field cannot represent them. `*_length` is the true
  byte count; truncation (§4.2) sets `"truncated": true` at top
  level (absent otherwise). `stdout_match`: byte-exact comparison
  result; `first_difference` (byte offset) present iff `false`.
- `instructions`: observer event count — optional in v1 emitters
  may omit; omitted rather than `0` when unobserved.
- Writing JSON in C needs a minimal escaper + base64 encoder
  (bounded, test-only code; no new dependency). `lpkg` merges
  objects with `JSON.parse` and passes base64 through untouched.

### 9.3 Aggregate (`lpkg test --format json`)

```json
{
  "version": 1,
  "tool": "lpkg test",
  "files": [ …per-file objects as §9.2… ],
  "summary": {"total": 4, "passed": 3, "failed": 1, "error": 0}
}
```

Text aggregate = the §9.1 lines plus a final
`summary: X passed, Y failed, Z error (N total)` line.

Rejected: TAP as the primary format (adds a second dialect to keep
stable for one consumer). A `--format tap` projection of §9.2 is a
trivial later add if a CI system demands it.

## 10. Exit codes

Single-file `l test`:

| Code | Meaning |
| --- | --- |
| `0` | Judged **passed** — including a matched expected failure (§6) |
| **`1`** | Judged **failed** — assertion return, wrong return, stdout/stderr mismatch, expected-trap/compile-error that did not occur, trap/diagnostic substring mismatch |
| `65` | Compile/load/verify error when not expected (includes bad sidecar, mode gate) |
| `70` | Unexpected VM trap (incl. unbound host, step-limit) |
| `64` | Usage: unknown/duplicate flag, bad `--format`/`--step-limit`, missing `--manifest` value… |
| `74` | I/O: missing input/manifest/stdin/expect file, unwritable report, capture failure |
| `71` | Startup allocation failure only (unchanged, `main.c:118`); allocation failure mid-compile keeps today's `65` via `fail()` (`common.c:18`) |

Why a new code `1` instead of reusing the spectrum:

- **Passthrough of the raw return** (`& 255`, `main.c:138`) is
  rejected: assertion ids `64/65/70/74` would impersonate tool
  errors, and a return of `70` would be indistinguishable at shell
  level from a trap. The raw id is preserved in JSON/text (§9).
- **`65` alone** conflates "your code doesn't compile" with "your
  assertion failed" — CI would need stderr scraping to tell a red
  test from a broken tree.
- **`70` alone** conflates assertion failure with VM misbehaviour.
- **`1`** is the conventional test-failure code (make/ctest-style),
  collides with nothing in the existing vocabulary
  (`docs/DEVELOPMENT.md:125`), and makes `status == 1` mean exactly
  one thing: *the test ran, the test judged, the test failed.*

Aggregate precedence (`lpkg test`, first match wins):
`64` (usage) > `74` (I/O, incl. per-file spawn failures) > `65`
(any compile error or `lpkg` package error, consistent with
`lpkg.mjs:321`) > `70` (any unexpected trap) > `1` (any failure) >
`0`. Tool/infrastructure breakage outranks red tests so a broken
toolchain can never masquerade as failing assertions. Zero-files
⇒ `65` (§8.3). A per-file wall-clock kill in `lpkg` (§8.3) counts
as `error`/`70`-class in its JSON object
(`"trap": {"status": 70, "message": "wall-clock timeout …"}`) rather
than inventing a code.

`l test` does not change `l run/check/compile/inspect` codes, and
`l pkg test` inherits `lpkg`'s status through `execv` passthrough
(`main.c:85`) with sibling-missing still `74`
(`tests/modes.mjs:82-89` precedent).

## 11. Migration from `tests/stdlib/*.l`

Repo tests are **not** an `lpkg` package (no root `lpkg.l`); they use
the Stage 0 manifest `tests/stdlib/package.json` directly
(`prefix "app"`, path `"."`, dependency on `stdlib`, lines 4–8).
Migration is therefore a pure Stage 0 change — `lpkg test` (§8.3)
is downstream dogfooding, not the vehicle.

| File | Move | Sidecar | Notes |
| --- | --- | --- | --- |
| `math.l` | `git mv` → `math.ltest` | none (defaults) | Return ids 1–6 unchanged; module `app.math` unchanged (foreign-extension rule, §3). |
| `ascii.l` | → `ascii.ltest` | none | 256-case loop unchanged. |
| `strings.l` | → `strings.ltest` | none | Binary payload cases unchanged; empty-stdout default matches today's `cmp` against empty (`run.sh:170-171`). |
| `fmt.l` | → `fmt.ltest` | `fmt.ltest.expected`:<br>`expect=pass`<br>`stdout_file=fmt.stdout` | New committed golden `fmt.stdout` with today's generated bytes `0\|1200-42\n-2147483648\n2147483647\n7\n` (`run.sh:173`), byte-exact including no trailing newline beyond the last `\n`. |

Harness changes (in the implementing commit, not here):

1. `tests/run.sh:168-182` — delete the stdlib loop; `Makefile`'s
   `test` target gains a `tests/ltest.mjs` step beside the other
   `node tests/*.mjs ./build/l` entries (`Makefile:81-110`).
2. New `tests/ltest.mjs` (style of `tests/modes.mjs`): for each
   migrated fixture assert (a) `l test <f>.ltest --manifest
   tests/stdlib/package.json --format json` exits `0`,
   `outcome=="passed"`, `stdout_match==true`, stderr empty;
   (b) bytecode parity — compile via the `--mode l` escape hatch,
   then `l test <tmp>.lbc --format json --expect-stdout <golden>`
   (fmt) / bare (others) also passes. This preserves the
   source/`.lbc` double-run guarantee of `run.sh:178-181` without
   granting `compile` to test mode.
3. `tests/run.sh:242-259` mode matrix: the `ltest` row changes —
   `check`/`inspect` now compile (the synthetic `module x;` file
   still exits `65`, but for missing `int main()` rather than the
   mode gate, so the `(mode 'test')` grep must go); `run`/`compile`
   stay `65` with the mode grep; add `test` verb cases (valid
   fixture `0`, assertion failure `1`, trap `70`, missing manifest
   `65` after gate). All other rows unchanged — they also prove
   `l test foo.lnix` etc. remain `65`.
4. New acceptance fixtures (small, committed under `tests/stdlib/`):
   a div-by-zero `expect=trap` file, a bounds `expect=trap` file,
   a type-error `expect=compile-error` file, and a deliberate
   `return 3` failure asserted to exit `1` by `ltest.mjs` (kept out
   of the passing discovery set — e.g. under `tests/ltest-failures/`
   with its own manifest root, invoked explicitly by the harness,
   never by glob discovery).
5. `docs/MODES.md` matrix + roadmap bullet (§8.1 table) and
   `docs/DEVELOPMENT.md` CLI table updated in the same commit.

Explicitly **not** migrated in 2a: the inline `program …` corpus
(`run.sh:27-151`) and `examples/*.l` (`run.sh:153-166`). The former
tests compiler/VM semantics with per-case bytecode parity and
generated sources — a poor fit for committed files; the latter are
programs, not tests. Both may adopt `.ltest` incrementally later.

## 12. Implementation map (for the implementing commit)

Design only — no code lands here. Smallest coherent change set:

1. **`bootstrap/stage0/l.h`** — add `FILE *diagnostics;` to
   `Context` (default `stderr`); declare the judged-run entry used by
   `main.c` (internal, e.g. `run_test_case(...)` returning the §10
   code and filling a report struct), plus observer/capture helpers.
2. **`bootstrap/stage0/common.c`** — `fail()` writes to
   `ctx->diagnostics` when set (`common.c:9-20`); route the stray
   warning at `semantic.c:669` through the same channel.
3. **`bootstrap/stage0/main.c`** — `V_TEST` bit + `MODES` masks
   (§8.1); verb/flag parsing for `test` (grammar/validation mirroring
   existing option handling); usage text; execution branch calling
   the judged runner instead of the truncating `run` branch
   (`main.c:138`). Core runner (temp streams, observer location,
   sidecar parsing, JSON/text emission, base64) can live in a new
   `bootstrap/stage0/test.c` added to `SOURCES` (`Makefile:6-10`) —
   coverage gate (`docs/DEVELOPMENT.md:35-37`) applies to it, so it
   must stay small and be exercised by `tests/ltest.mjs`.
4. **`tests/run.sh`, `tests/ltest.mjs`, `Makefile`** — §11.
5. **`docs/MODES.md`, `docs/DEVELOPMENT.md`** — §11.5, plus
   `docs/BYTECODE.md` embedding note if `Context.diagnostics` is
   documented as embedder-visible.

Runner algorithm per file (single-file core): fresh `Context` →
diagnostics → temp stream; `setjmp` guard → compile (source:
manifest+load+lower+verify; bytecode: `read_bytecode`) — on failure:
judge `compile-error` expectation, else `error`/65 → execute with
`execute_program_observed` (stdin temp primed from file or empty,
stdout/stderr temps, observer recording entry-return and last
instruction) → trap via `longjmp` ⇒ judge `trap` expectation →
normal return ⇒ judge `pass`/`fail` + IO comparisons → emit
text/JSON → exit per §10. This is `tests/hostcall.c:44-76`'s
structure lifted into the CLI, which is why no VM change is needed.

## 13. Risks and open questions

- **Stage 1 grammar under `lpkg test`.** The 2b project verb runs
  Stage 0 test files; projects written in Stage 1 `fn`/`let` syntax
  cannot use it until the Stage 1 driver resolves `.ltest` entry
  files (its source transport is `.l`-only today,
  `source-hash.mjs:13`). Decision needed before 2b: teach the driver
  an explicit entry *path* (like Stage 0's foreign-extension rule) —
  recommended — vs. compiling tests from a `.l` copy. The judged
  bytecode arm (§8.1) makes either work.
- **Diagnostics-stream refactor blast radius.** `fail()` is the
  funnel, but `main.c`'s own errors (`main.c:47,56,113,118`) and the
  `semantic.c:669` warning bypass it. 2a scope: capture compilation
  and VM diagnostics (sufficient for `trap_contains`/
  `diagnostic_contains`); CLI-usage errors stay on real stderr by
  design (they are not per-test data).
- **Capture caps.** Temp-file capture is unbounded on disk by
  default; the read-back cap (§4.2) bounds memory/report size but
  not disk. A per-case output byte budget enforced via the observer
  (counting `OP_WRITE_*` bytes, then… the observer cannot abort
  execution cleanly — only a hostcall failure traps) is genuinely
  awkward; accept disk-backed temps in 2a (step limit bounds total
  work) and revisit if abuse cases appear.
- **Wall-clock.** Deterministic step limits are the 2a bound.
  `lpkg test` adds a spawn timeout backstop; core `l test` has none
  (a hostcall-free pure VM program is bounded by steps, but a single
  instruction's host-side cost is trivial). Revisit only with an
  embedder-visible abort mechanism.
- **JSON emitter in C.** Hand-rolled escaping/base64 is net-new
  Stage 0 surface under a 100% coverage gate. Keep the emitter
  table-driven and byte-oriented; `tests/ltest.mjs` must exercise
  escaping (quotes/backslash/control bytes in labels and captures)
  to satisfy it.
- **Module rename churn.** Keeping `app.math` in `math.ltest` works
  today via the foreign-extension rule, but two same-module files
  (`.l` + `.ltest`) coexisting in one root would confuse future
  tooling that scans by module name. Migration moves (never copies)
  the files, so the collision window is one commit; a later rename
  to `app.<name>_test` remains available.
- **Return-id stability across refactors.** Sidecars pinning
  `return=` make renumbering a visible diff — intended. Teams that
  want location-only assertions can omit `return=` and pin by
  behaviour; the JSON `failure.line` then still changes under them
  textually but exit codes don't.
- **Compiled-test expectations.** `l compile` on `.ltest` is gated
  (§8.1); bytecode tests rely on `<input>.expected` siblings or CLI
  flags. If Stage 1 pipelines (§8.3) need expectations to travel
  *inside* artifacts, that is a bytecode-format decision (host-table
  precedent, `BYTECODE.md:51-56`) — explicitly out of scope here.
