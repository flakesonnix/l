# Building and testing Stage 0

Stage 0 is the C11 compiler and verified bytecode VM described in the
[README](../README.md). It is not yet a self-hosted compiler or a complete
implementation of L 0.1. The module rules follow
[module-system specification 0.1.1](../spec/module-system-v0.1.1.md).

The current compiler, Stage 1 sources, examples and test fixtures use **legacy
bootstrap syntax**. A breaking, typed Nix-inspired replacement is approved but its
complete grammar is not finalized or implemented. See
[source syntax status](../README.md#source-syntax-status). Static typing, eager
left-to-right evaluation, explicit module semantics and IR/bytecode **1.9** remain
unchanged. Stage 1 additionally syntax-checks provisional `let … in`, record, list,
`if … then … else …` and typed `fn(x: int): int => x` expressions, including binding
annotations, recursive `fn(int): int` function types, `{ answer: int; }` record
types and `[int]` list types, without resolving, typing or evaluating them. Stage 0
still treats `let`/`in`/`then`/`fn`/`type` as identifiers and cannot compile these
provisional expressions.
Module/namespace files additionally accept provisional `[pub] let name: Type = value;`
bindings, with optional annotations and no `in` body. They share the same syntax-only
parsers and resource limits. Provisional `[pub] type Name = Type;` declarations
record recursive targets at the same scopes in the syntax driver. The
executable compiler resolves supported `type` aliases, not legacy `using`
declarations. The `type` keyword is reserved only in Stage 1 input.
A narrow executable slice additionally compiles a single `pub let main =
fn(): int => …;` to existing 1.9 bytecode for Stage 0's `check`/`inspect`/`run`.
The commands below exercise the implemented grammar, not a complete replacement.

## Checkout and prerequisites

Run commands from the repository root. The review stack is documented in
[REVIEWING.md](REVIEWING.md). `main` includes the byte-I/O/static-array baseline,
observers, Nix/CI support and the syntax-only Stage 1 frontend through global
storage. The original 1.7 baseline is historical, not the current checkout.

Native builds need a C11 compiler and GNU Make. Tests also need Node.js 22 or
newer, Git and a POSIX shell. The Git tests use local fixtures without Internet
access. Coverage needs GCC and its matching gcov. The fault tests
use Linux facilities such as `/dev/full`, directory-read errors and GNU linker
wrapping. Sanitizers need compiler/runtime support for AddressSanitizer and
UndefinedBehaviorSanitizer.

## Native workflow

```sh
make
make stage1
make test
node tests/workflow.mjs
make fuzz
make sanitize
make clean
make coverage
make
```

`make test` already includes deterministic fuzz/model tests; `make fuzz` is useful
when working on those tests alone. `make stage1` builds five standalone stdin
syntax-check drivers and the single-file and project bytecode compiler drivers; it is not a
prerequisite for `make test`, whose Stage 1 suites compile their own fixtures. The workflow-concurrency test is separate from `make test`;
CI and the Nix workflow check run it explicitly.

`make sanitize` rebuilds the normal binary with sanitizer flags. Use `make clean`
before returning to a normal build: Make does not track changed compiler flags as
dependencies. Coverage has its own compiler under `build/coverage/`.

### Targeted checks

For compiler suites, build with `make` before invoking a suite directly. Each
Stage 1 suite checks both source execution and serialized bytecode;
`make stage1` is not required.

| Area | Command |
| --- | --- |
| CLI and integration behavior | `sh tests/run.sh ./build/l` |
| Modules, imports and cross-module models | `node tests/modules.mjs ./build/l` |
| Stage 1 lexer | `node tests/stage1.mjs ./build/l` |
| Stage 1 expressions | `node tests/stage1-expressions.mjs ./build/l` |
| Stage 1 statements and locals | `node tests/stage1-statements.mjs ./build/l` |
| Stage 1 module/import headers | `node tests/stage1-headers.mjs ./build/l` |
| Stage 1 function files, namespaces, aliases and globals | `node tests/stage1-functions.mjs ./build/l` |
| Stage 1 single-file compiler | `node tests/stage1-compiler.mjs ./build/l` |
| Stage 0 vs. Stage 1 differential tests | `node tests/stage1-project.mjs ./build/l` |
| Package manager and pinned downloads | `make lpkg`, then `node tests/lpkg.mjs ./build/lpkg ./build/l` and `node tests/lpkg-git.mjs ./build/lpkg` |
| C frontend, faults, verifier and observer | `make test` builds and runs the C harnesses. |
| Deterministic mutation and semantic models | `make fuzz` |
| Workflow concurrency | `node tests/workflow.mjs` |
| Nix packaging (static; `--nix` also builds) | `node tests/nix-workflow.mjs` |

Do not run test, sanitizer, coverage or fuzz suites concurrently in the same
checkout: they share `build/` artifacts and temporary serialization paths. Separate
CI jobs and Nix derivations use isolated workspaces and may run independently.

Expected compiler errors and VM traps appear during negative tests. The command
exit status and final suite summaries determine success, not the absence of
diagnostics. Coverage fails unless **every Stage 0 C line, function and branch** is
covered; there are no production-source exclusions. The report is
`build/coverage/report.json`, and fuzz diagnostics are in `build/fuzz.log`.
Arbitrary bytecode mutants and potentially cyclic verifier graphs are verified,
never executed. Executed models have independently known results, traps or
explicit resource-limit expectations.

## Nix workflow

`flake.lock` pins nixpkgs. Linux outputs are available for `x86_64-linux` and
`aarch64-linux`. Validation has built and tested x86_64 Linux; aarch64 outputs
have been evaluated only, not built or tested on that machine.

```sh
nix develop
make test
exit

nix build
nix build .#lpkg
nix run .#lpkg -- --version
nix run . -- check examples/answer.l --manifest examples/package.json
nix flake check --print-build-logs
nix flake check --all-systems --no-build
nix fmt flake.nix
```

The development shell supplies the compiler, Make, Node.js, Git, GitHub CLI,
nixfmt and actionlint. `nix flake check` runs the package's regular tests and
installation checks, separate sanitizer and coverage builds, Nix formatting, and
workflow lint. The coverage derivation and development shell disable glibc
fortification because coverage compiles instrumented C sources at `-O0`. The
installed compiler package retains the standard Nix hardening settings.

`nix build` creates `result/bin/l` and installs the examples, standard library,
specification, README, development/review guides and Stage 1 sources under
`result/share/l/`. It does not install precompiled Stage 1 driver bytecode.
Installed manifests retain their relative source roots:

```sh
./result/bin/l check ./result/share/l/examples/io_demo.l \
  --manifest ./result/share/l/examples/package.json
```

Nix does not create implicit module search paths. Source commands always need an
explicit manifest; compiled bytecode does not.

`nix build .#lpkg` installs both `$out/bin/l` and `$out/bin/lpkg`. The
packaged `lpkg --version` prints `lpkg 0.1.0-alpha.1` (from
`bootstrap/lpkg/VERSION`), and `nix run .#lpkg -- new hello` works from an
arbitrary working directory; when invoked elsewhere, point the flake reference
at the checkout, for example `nix run /path/to/L#lpkg -- new hello`. Its wrapper
uses the Node.js and Git versions pinned by the flake, and the package bundles
the compiler, resolver bytecode and Stage 1 stdlib, so the installed tool needs
no L checkout.

For a project outside the repository, register the bundled Stage 1 standard
library by absolute path:

```sh
lpkg add "$(nix build --no-link --print-out-paths .#lpkg)/share/l/stdlib/stage1"
```

The lock workflow is unchanged: `lpkg lock`, `lpkg.lock`, `--locked` and
`--offline` behave the same as in the development flow. `make lpkg` remains the
way to build and test `lpkg` from a checkout.

## CLI examples

| Command | Behavior |
| --- | --- |
| `check` | Compile and verify source, or load and verify bytecode, without execution. |
| `compile` | Compile source to the bytecode path supplied with `-o`; bytecode input is rejected. |
| `inspect` | Compile/load and verify, then print the IR without execution. |
| `run` | Compile/load and verify, then execute the program and return its result modulo 256. |

Every source input requires `--manifest`; `check`, `inspect` and `run` also accept
bytecode without a manifest. `inspect` output is diagnostic text, not a stable
serialization format.

```sh
./build/l check examples/answer.l --manifest examples/package.json
./build/l compile examples/answer.l --manifest examples/package.json -o build/answer.lbc
./build/l check build/answer.lbc
./build/l inspect build/answer.lbc
./build/l run build/answer.lbc
```

The last command intentionally exits with 42: program results are reduced modulo
256. Usage errors are 64, compilation/format errors 65, VM traps 70, startup
allocation failure 71, and file errors 74. Program results can overlap those codes;
read the diagnostics too.

To syntax-check a complete supported file without executing its contents:

```sh
make stage1
./build/l run build/stage1-function.lbc < examples/answer.l
```

This runs the parser, not `answer.l`: success is silent with status 0. Unlike
Stage 0 `check`, it does not resolve imports, check types or require an entry point.
Its declaration subset excludes struct/enum definitions. See the
[Stage 1 driver table](../bootstrap/stage1/README.md#build-and-run) for other input units.

To compile and run the executable new-syntax slice:

```sh
./build/l run build/stage1-compiler-driver.lbc < examples/new_syntax_answer.l > build/new-answer.lbc
./build/l check build/new-answer.lbc
./build/l run build/new-answer.lbc   # exit 42
```

The driver writes bytecode to stdout and diagnostics to stderr. It accepts
`pub let main = fn(): int => …;` and direct calls to same-file functions with
`int`, `bool`, `byte` or `string` signatures, including forward references and recursion. Bodies support
arithmetic, lexical `let/in`, assignment and typed `if/then/else`. For imports,
use the [Stage 1 project driver](../bootstrap/stage1/README.md#compiling-multiple-modules)
with an explicit package manifest and entry module name. Module-level `let`
values of these types are immutable and folded before bytecode emission.
For a Stage 1 project with stdin, stdout and stderr, see the
[standard stream example](../bootstrap/stage1/README.md#standard-stream-io).
The example uses a mutable `var` and a `while` loop to echo bytes until EOF;
the same Stage 1 body syntax also supports half-open integer range loops.
The [points demo](../bootstrap/stage1/README.md#transparent-type-aliases)
constructs a record through its transparent alias and uses it as the original
nominal type across an import. Aliases resolve at compile time; the record
uses the existing 1.9 struct table.

For binary-safe input/output through shared static storage:

```sh
printf 'abc' | ./build/l run examples/static_buffers.l --manifest examples/package.json
```

This emits `cba` without adding a newline. Standard stream intrinsics preserve
bytes, including NUL and values above 127; they do not perform text conversion.

## Artifact compatibility

| Slice | IR/bytecode | Migration |
| --- | --- | --- |
| Literal-backed strings baseline | 1.7 | Exact-version loading; `string` is reserved. |
| Byte-oriented standard I/O | 1.8 | Recompile older artifacts; `extern` is reserved. |
| Static arrays | 1.9 | Recompile older artifacts; globals gain length metadata. |
| Models, observers, Nix and CI | 1.9 | No additional syntax or artifact-format change. |
| Syntax-only Stage 1 frontend | 1.9 | Provisional in-memory ASTs; no serialized AST format. |
| Stage 1 `let`/`in` keyword tokens | 1.9 unchanged | Token-only slice; reserved only in Stage 1 input. |
| Stage 1 `let`/`in` expressions | 1.9 unchanged | Provisional syntax-only ASTs; Stage 0 source grammar is unchanged. |
| Stage 1 binding type annotations | 1.9 unchanged | Optional primitive/qualified types are recorded, not checked or resolved. |
| Stage 1 record expressions | 1.9 unchanged | Syntax-only ordered fields and access; no record typing or runtime support. |
| Stage 1 conditional expressions | 1.9 unchanged | Syntax-only branches; `then` is reserved only in Stage 1 input. |
| Stage 1 typed function expressions | 1.9 unchanged | Syntax-only parameters/result/body; `fn` keyword and `=>` operator are Stage 1-only. |
| Stage 1 function type annotations | 1.9 unchanged | Higher-order syntax descriptors; shared arena/depth limits, no type checking. |
| Stage 1 record type annotations | 1.9 unchanged | Named field syntax descriptors; shared limits, no structural type checking. |
| Stage 1 list expressions | 1.9 unchanged | Syntax-only ordered elements/indexing; no runtime allocation. |
| Stage 1 list type annotations | 1.9 unchanged | Recursive element type descriptors; shared limits, no type checking. |
| Stage 1 module/namespace bindings | 1.9 unchanged | Provisional `[pub] let name [:type] = value;`; syntax only, no evaluation/storage. |
| Stage 1 type declaration syntax | 1.9 unchanged | Provisional `[pub] type Name = Type;`; recursive targets recorded but not resolved by the syntax driver. |
| Stage 1 executable slice | 1.9 unchanged | Scalar module values and direct calls; `byte` and `string` reuse existing opcodes and literal tables. |
| Stage 1 transparent type aliases | 1.9 unchanged | Scalar and nominal record aliases resolve to the original type, with no runtime metadata. |
| Complete source-syntax replacement | 1.9 unchanged | Not implemented; Stage 0 still accepts only legacy syntax. |

The loader accepts only the current exact version, including for programs that do
not use the new feature. The C observer API and its callback contract are described
in the [README](../README.md#vm-execution-observation); it adds no trace file format.

## Continuous integration

The workflow in [`.github/workflows/ci.yml`](https://github.com/flakesonnix/l/blob/main/.github/workflows/ci.yml) checks
regular tests, sanitizers and coverage in separate Ubuntu jobs with GCC and
Node.js 22. A separate job runs the pinned Nix checks. The workflow is active on
`main`, `review/**` pushes, pull requests and manual dispatches. Push, PR and manual
runs use separate concurrency groups; only superseded runs of the same trigger
and branch/PR cancel one another.

Actions are pinned to full commit IDs, repository permissions are read-only, and
checkout credentials are not persisted. Coverage reports and failure diagnostics
are retained briefly as artifacts. No publishing credentials or repository
secrets are needed.

Local validation is not a hosted CI result. Check the run's exact commit and
conclusion before merging; a successful earlier head is not evidence for a later
change. See [REVIEWING.md](REVIEWING.md) for the review and merge gates.
