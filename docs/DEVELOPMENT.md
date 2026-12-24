# Building and testing

## Checkout and prerequisites

Run commands from the repository root. Native builds need a C11 compiler
and GNU Make. Tests also need Node.js 22+, Git and a POSIX shell. Git tests
use local fixtures. Coverage needs GCC and its matching gcov. Fault tests
use Linux facilities, including `/dev/full` and GNU linker wrapping.
Sanitizers need AddressSanitizer and UndefinedBehaviorSanitizer support.

Stage 0 compiles the landed replacement syntax. The six L-written syntax
drivers, including the #63 binding checker, do not evaluate their input.
The separate [experimental compiler](../bootstrap/stage1/README.md#executable-slice)
checks and compiles the original `fn`/`let`/`type` subset using private parser
modules in `bootstrap/stage1/provisional/`. Stage 0 builds and runs both sets
of tools; neither is self-hosted.

## Native workflow

| Command | What it does |
| --- | --- |
| `make` | Builds the Stage 0 compiler and VM (`build/l`). |
| `make stage1` | Builds the [syntax drivers](../bootstrap/stage1/README.md#build-and-run) and the [experimental compiler drivers](../bootstrap/stage1/README.md#executable-slice). |
| `make lpkg` | Builds [`lpkg`](LPKG.md) and its driver bytecode. |
| `make test` | Runs compiler, VM, Stage 1 and package manager suites, including deterministic mutation and model tests. No prior `make stage1` needed. |
| `make fuzz` | Runs just the deterministic mutation and model tests. See `build/fuzz.log`. |
| `make sanitize` | Rebuilds and runs `make test` with address and UB sanitizers. |
| `make coverage` | Runs tests with a separate GCC-instrumented build under `build/coverage/`. |

Run `make clean` after `make sanitize` before returning to a normal build;
Make does not track compiler flags. Do not run these suites concurrently in
one checkout: they share build artifacts and temporary serialization paths.

Negative tests print expected compiler errors and VM traps. Check the
exit status and suite summaries. The coverage gate requires 100% of Stage 0
C lines, functions and branches, without source exclusions. The report is
`build/coverage/report.json`. It does not measure L-source coverage or prove
correctness. Arbitrary bytecode mutants and potentially cyclic verifier
graphs are verified, not executed. Executed models use known results,
traps or explicit resource-limit expectations.

### Targeted checks

Run `make` first for compiler checks, or `make lpkg` for package manager
and CLI filter checks. Stage 1 tests build their own fixtures.

| Area | Command |
| --- | --- |
| CLI and integration | `sh tests/run.sh ./build/l` |
| Modules and imports | `node tests/modules.mjs ./build/l` |
| Stage 0 replacement syntax | `node tests/replacement.mjs ./build/l` |
| Stage 1 lexer | `node tests/stage1.mjs ./build/l` |
| Stage 1 syntax parsers | `node tests/stage1-expressions.mjs ./build/l` (also `stage1-statements`, `stage1-headers`, `stage1-functions`) |
| Stage 1 replacement binding checker | `node tests/stage1-bindings.mjs ./build/l` |
| Experimental Stage 1 compiler | `node tests/stage1-compiler.mjs ./build/l` and `node tests/stage1-project.mjs ./build/l` |
| CLI filters | `node tests/cli-examples.mjs ./build/lpkg ./build/l` |
| Package manager | `node tests/lpkg.mjs ./build/lpkg ./build/l` and `node tests/lpkg-git.mjs ./build/lpkg` |
| Workflow concurrency | `node tests/workflow.mjs` |
| Nix packaging | `node tests/nix-workflow.mjs` (add `--nix` to build) |

See the [`Makefile`](../Makefile) for C harnesses and focused Stage 1 unit
suites. The workflow checks are separate from `make test`.

The Stage 0 replacement suite checks exact types and visibility, written field
and argument order, aggregate copies, control flow, and source/bytecode
agreement. Keep module DAGs and bounded semantic models independent of the
implementation; compare trap recovery as well as successful results. The
binding suite checks syntax trees, spans, replay and rollback for Nix `do`
bodies, contextual `var`, range loops, `while` lookahead, conditionals, indexed
calls and `#` comments. Keep grouped-condition regressions, especially C blocks
followed by unrelated colons and lookahead over decoded string tokens. The
experimental compiler suites separately verify emitted bytecode and compare
results and diagnostics against equivalent Stage 0 programs.

#### Landed regression notes

- **Grouped/postfix `while` lookahead** (`tests/replacement.mjs`,
  `tests/modules.mjs`, `tests/stage1-bindings.mjs`): a leading group may
  continue through postfixes (fields, indexes, `++`/`--`, unit-`()` results),
  grouped calls/constructors and infix/application tails before `: do`, and
  `: do` still selects the Nix body over a C-style body. Delimiter lookahead
  is token-only (no speculative AST), stops at the first matching close, and
  must not let a C block borrow a following `:`; keep nested groups,
  record/array syntax, typed `let`, string-token boundaries, condition
  evaluation counts, record copies, lvalue checks and bounds/trap recovery.
  The binding parser applies the analogous first-matching-`}` gate after a
  grouped condition.
- **Manifest-prefix trivia** (`tests/modules.mjs`, `tests/fuzz.c`): a
  `module_roots` prefix is a decoded canonical name, not a source fragment.
  Whitespace or `#`/`//`/`/* */` comments anywhere in it — including
  JSON-escaped trivia, in unused roots and in either registration order —
  reject as `invalid module path prefix` (status 65) without replacing an
  existing `compile -o` output. Empty and valid canonical prefixes, and
  ordinary JSON formatting, still resolve.
- **Input-close/EOF models** (`tests/faults.c`): an interposed `fclose`
  failure after reading returns 74, publishes no length, and leaves
  inputs/existing outputs unchanged; a fresh retry returns the exact bytes
  and trailing NUL. This covers entry sources, manifests, imports and
  bytecode. Read errors and the 16 MiB limit precede EOF completion, and
  once a successful read reports EOF the reader must not allocate a larger
  unused buffer (EOF-budget models include 16 MiB minus one byte).
  Allocation-failure paths keep status 65 and their original diagnostic,
  with exactly one real close.

## CLI examples

| Command | Behavior |
| --- | --- |
| `check` | Compile or load and verify without execution. |
| `compile` | Compile source to the bytecode path given by `-o`. |
| `inspect` | Compile or load and verify, then print IR without execution. |
| `run` | Compile or load and verify, then execute and return the result modulo 256. |

Source inputs need `--manifest`. `check`, `inspect` and `run` also accept
bytecode without a manifest. See the [README quick start](../README.md#building)
and the [Stage 1 driver guide](../bootstrap/stage1/README.md#build-and-run).
For a program that prints output instead of returning the answer:

```sh
printf 'abc' | ./build/l run examples/static_buffers.l --manifest examples/package.json
```

This prints `cba` without a newline. Diagnostics go to stderr. Program
results can overlap tool exit codes: usage 64, compilation or format error
65, VM trap 70, startup allocation failure 71, file error 74.

`compile -o` rejects an existing output that aliases the manifest or any
reachable source, including through relative paths, symlinks or hard
links. A rejected alias returns 64 without truncating input. File-identity
inspection errors return 74. These are preflight checks, not a guarantee of
atomic writes or safety under concurrent filesystem changes.

## Artifact compatibility

See [Bytecode and the VM](BYTECODE.md#artifact-compatibility) for the current
format and migration notes. Per-slice notes, condensed from the landed
history there:

| Slice | IR/bytecode | Note |
| --- | --- | --- |
| Literal-backed strings baseline | 1.7 | Exact-version loading only; `string` reserved. |
| Byte-oriented standard I/O | 1.8 | Four stream opcodes added to 1.7; recompile older artifacts. |
| Static arrays; models, observers, Nix and CI | 1.9 | Global length metadata and indexed global access. |
| Landed replacement slices | 1.9 | Name-first constants/aliases/namespaces/enums/records, scalar and aggregate `let`/conditionals, typed Nix functions, `var` locals, range and Nix `while` loops (including grouped/postfix condition continuations), hash comments, conditional-expression statements and indexed-call statements reuse existing AST/bytecode; no new runtime representation or serialized AST. |
| Syntax-only Stage 1 frontend; experimental compiler | 1.9 | Provisional syntax-driver ASTs are in-memory only; the experimental compiler emits the same current format (IR 1.9, bytecode 1.10). |
| Host calls | bytecode 1.10 (IR 1.9) | `host.call` (`OP_HOST_CALL`) and a serialized host trailer; recompile older `.lbc` artifacts — the loader is exact-version only. |

The table is history, not a list of formats the loader still accepts: only
the exact current bytecode version (1.10; IR is 1.9) loads, even for programs
that do not use the newest feature. Recompile older artifacts from source.

## Nix workflow

`flake.lock` pins nixpkgs for `x86_64-linux` and `aarch64-linux`. The shell
provides the compiler, Make, Node.js, Git, GitHub CLI, nixfmt and actionlint.

```sh
nix develop
nix build
nix flake check --print-build-logs
nix flake check --all-systems --no-build
nix fmt flake.nix
```

`nix flake check` runs regular tests, install checks, separate sanitizer
and coverage builds, Nix formatting and workflow lint. Coverage uses
`-O0`, so that derivation and the dev shell disable glibc fortification.
The installed compiler keeps standard Nix hardening.

`nix build` installs `result/bin/l` and copies examples, libraries, docs,
the specification and Stage 1 sources under `result/share/l/`. It does not
install precompiled Stage 1 drivers. Installed manifests keep their
relative source roots. The install checks exercise the replacement examples
and all six syntax-driver sources:

```sh
./result/bin/l check ./result/share/l/examples/io_demo.l \
  --manifest ./result/share/l/examples/package.json
```

To install the package manager, see [the Nix toolchain](LPKG.md#nix-toolchain).

## Continuous integration

[CI](https://github.com/flakesonnix/l/blob/main/.github/workflows/ci.yml)
runs regular tests, sanitizers and coverage in separate Ubuntu jobs with
GCC and Node.js 22. Another job runs the pinned Nix checks. The workflow runs
on `main` and `review/**` pushes, pull requests and manual dispatches. Only
superseded runs of the same trigger and branch or PR cancel one another.

Actions are pinned by commit. Permissions are read-only, checkout
credentials are not persisted, and no publishing secrets are needed.
Coverage and failure diagnostics are retained as artifacts for seven days.
Before merging, verify hosted results for the exact commit, separately
from local tests. See [Reviewing](REVIEWING.md).
