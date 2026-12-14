# Building and testing

Run commands from the repository root. Native builds need a C11 compiler
and GNU Make. Tests also need Node.js 22+, Git and a POSIX shell. Git tests
use local fixtures. Coverage needs GCC and its matching gcov. Fault tests
use Linux facilities, including `/dev/full` and GNU linker wrapping.
Sanitizers need AddressSanitizer and UndefinedBehaviorSanitizer support.

## Native workflow

| Command | What it does |
| --- | --- |
| `make` | Builds the Stage 0 compiler and VM (`build/l`). |
| `make stage1` | Builds the [Stage 1 drivers](../bootstrap/stage1/README.md#build-and-run). |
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
| Stage 1 lexer | `node tests/stage1.mjs ./build/l` |
| Stage 1 syntax parsers | `node tests/stage1-expressions.mjs ./build/l` (also `stage1-statements`, `stage1-headers`, `stage1-functions`) |
| Stage 1 compiler | `node tests/stage1-compiler.mjs ./build/l` (also `stage1-project`) |
| CLI filters | `node tests/cli-examples.mjs ./build/lpkg ./build/l` |
| Package manager | `node tests/lpkg.mjs ./build/lpkg ./build/l` and `node tests/lpkg-git.mjs ./build/lpkg` |
| Workflow concurrency | `node tests/workflow.mjs` |
| Nix packaging | `node tests/nix-workflow.mjs` (add `--nix` to build) |

See the [`Makefile`](../Makefile) for C harnesses and focused Stage 1 unit
suites. The workflow checks are separate from `make test`.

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
format and migration notes.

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
relative source roots:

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
