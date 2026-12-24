# Modes

Stage 0 (`l`) classifies its input by *mode*. The registry lives in
`bootstrap/stage0/main.c` (the `MODES` table). `l` and `bytecode`
accept `check`/`run`/`inspect` (and `compile` for `l`); `nix` accepts
only the dedicated `eval` verb (Step 2). The remaining modes are
registered names/extensions reserved for future semantics — no verb
accepts them yet, and reserved modes never reach execution.

## Mode table

| Mode | Extension | Label | Status |
| --- | --- | --- | --- |
| `l` | `.l` | L source | Active: `check`, `run`, `compile`, `inspect` |
| `bytecode` | `.lbc` | L bytecode | Active: `check`, `run`, `inspect` |
| `nix` | `.lnix` | Nix expression | Active: `eval` only (literal-only evaluator, below) |
| `shell` | `.lsh` | shell script | Reserved: no verb supported |
| `test` | `.ltest` | L test | Reserved: no verb supported |
| `build` | `.lbuild` | build description | Reserved: no verb supported |
| `ui` | `.lui` | UI description | Reserved: no verb supported |

## Precedence

Mode resolution, highest first:

1. **LBC magic** — input starting with the bytes `LBC\0` is `bytecode`,
   whatever its name or `--mode`.
2. **`--mode MODE`** — explicit post-verb option (below).
3. **Extension** — exact suffix match against the table (`.lnixx` does
   not match `.lnix`).
4. **Legacy `l`** — unknown or missing extension defaults to the `l`
   mode, as before Phase 1 (`.txt`, no extension, `.lnixx`, …). The
   file then takes the ordinary source path, module-path rules included.

Consequences:

- Bytecode renamed to `x.lnix` still checks/runs as bytecode (magic wins).
- `l check f.lnix --mode l --manifest …` parses `f.lnix` as L source.
- `l check f.l --mode nix --manifest …` is rejected (mode `nix`, below).

## Behavior matrix

By extension-derived mode (no magic, no `--mode`):

| Input | `check` | `run` | `compile` | `inspect` | `eval` |
| --- | --- | --- | --- | --- | --- |
| `.l` / unknown extension (legacy `l`) | source | source | source → `.lbc` | source | **65** |
| `.lbc` (or LBC magic, any name) | bytecode | bytecode | **65** | bytecode | **65** |
| `.lnix` | **65** | **65** | **65** | **65** | literal-only evaluator: **0** / **65** / **74** |
| `.lsh` | **65** | **65** | **65** | **65** | **65** |
| `.ltest` | **65** | **65** | **65** | **65** | **65** |
| `.lbuild` | **65** | **65** | **65** | **65** | **65** |
| `.lui` | **65** | **65** | **65** | **65** | **65** |

`eval` exits **0** on successful evaluation, **65** on invalid
`.lnix` input, and **74** when the evaluator or input cannot be
read/located (see [`l eval`](#l-eval-and-cli-bindings) below).

**65** is the mode-gate diagnostic
`… cannot be used with this command (mode '<name>')`.
A rejected `compile` writes no output. Notes:

- Source (`l`) verbs require `--manifest`; bytecode verbs and `eval`
  do not. The mode gate runs before the manifest requirement, so an
  existing `.lnix` file without `--manifest` still exits 65 for
  `check`/`run`/`compile`/`inspect`, not a manifest error.
- A missing input file exits 74 before the mode gate.
- `compile` on bytecode is a mode error (65).
- `eval` is gated on the `nix` mode alone (`V_EVAL`, `main.c`): LBC
  magic still wins over `--mode nix`, so bytecode bytes are rejected
  (65) rather than fed to the evaluator as data.

## `l eval` and CLI bindings

- **`l eval FILE.lnix`** (`V_EVAL` on mode `nix` only; no `--manifest`)
  loads the sibling evaluator `lnix.lbc` — beside the `l` executable,
  else `../libexec/lpkg/lnix.lbc` under the executable's directory
  (the installed layout) — verifies it like any `.lbc`, and runs it
  with the `.lnix` file's bytes on its stdin, writing the result to
  stdout. Exits **0** on success, **65** on invalid `.lnix` input,
  **74** when `lnix.lbc` (or the input file) cannot be located/read.
  A missing evaluator is a 74, never a silent fallback.
- **`.lnix` evaluation is literal-only** (`bootstrap/lpkg/lnix.l`):
  the input language is the data subset — records, lists, strings,
  booleans, signed decimal integers and comments. There are no
  functions, imports, names, calls or other expressions; anything
  else is rejected as invalid input (65) and produces no output.
  The evaluator emits equivalent JSON.
- **Purity:** the evaluator program imports only `std.io` intrinsics
  and runs with no host bindings at all — `eval` binds no `std.fs`,
  `std.env`, `std.hash`, `std.http`, `std.strings`, `std.git` or any other hostcall, so it can do no file,
  process or other I/O beyond its stdin/stdout/stderr. The user
  `.lnix` file is data fed to that fixed program; it is never compiled
  or executed as L source or bytecode. Purity is by construction (a
  fixed evaluator, data input), not a reachability scan over user code.
- **CLI bindings for `l run`:** `l run` (source `l` mode and
  `bytecode` mode alike, after the mode gate) binds twenty-five hosts,
  all typed (`l_bind_host_typed`), before executing: the thirteen
  `stdlib::std::fs::*` hosts (`fs_open`, `fs_read_byte`,
  `fs_write_string`, `fs_close`, `fs_exists`, `fs_mkdir`, `fs_is_dir`,
  `fs_list`, `fs_join`, `fs_open_write`, `fs_realpath`, `fs_rename`,
  `fs_read_at`; stdlib/fs.l), the three `stdlib::std::env::*` hosts
  (`env_argc`, `env_arg`, `env_getenv`; stdlib/env.l), the four
  `stdlib::std::hash::*` hosts (`hash_new`, `hash_update`,
  `hash_final`, `hash_file`; stdlib/hash.l), the one
  `stdlib::std::http::*` host (`http_get_file`; stdlib/http.l — the
  registry downloader, see [REGISTRY.md](REGISTRY.md)), the one
  `stdlib::std::strings::*` host (`str_slice`; stdlib/strings.l) and
  the three `stdlib::std::git::*` hosts (`git_fetch`,
  `git_materialize`, `git_verify`; stdlib/git.l — pinned Git
  dependencies, see [Git hosts](BYTECODE.md#cli-bindings-l-run)).
  Full signatures
  and error values are in [CLI bindings](BYTECODE.md#cli-bindings-l-run).
  A program whose
  host trailer disagrees with a typed CLI signature traps
  (70, "host binding signature mismatch") before the entry function
  runs. This is an explicit CLI capability for Core/bytecode programs
  only: reserved modes (`shell`/`test`/`build`/`ui`, and `nix` for
  every verb but `eval`) are gated at 65 and never reach execution or
  binding, and `eval` binds nothing. Any other host extern still traps
  (70, "unbound host function"). Embedders may bind the same names
  (plain via `l_bind_host`, or typed via `l_bind_host_typed`, with
  their own error semantics, e.g. distinguishing `fs_read_byte` read
  errors as `-3`).
- **Atomic writes and canonical containment (`local.l`):** the pure-L
  installer (`bootstrap/lpkg/local.l`, run as
  `l run build/lpkg-native.lbc -- init|install|check|add|tree`) uses
  `fs_open_write`
  (truncate/create) plus `fs_rename` (atomic replace on the same
  filesystem) for its `.lpkg/manifest.json` and `lpkg.lock` writes:
  each is written to a temporary sibling (`.lpkg/.tmp-manifest.json`,
  `.lpkg-tmp-lock`), closed, and renamed over the target, so a reader
  sees the complete old or new file and a shorter reinstall cannot
  leave a stale tail (init templates are written in place via
  `fs_open_write`); on write/rename failure install fails (65) and,
  there being no delete host, a temporary file may be left behind.
  It uses `fs_realpath` — canonical absolute path, `""` when
  unresolvable — for canonical identity and containment: package
  identity/dedup is by `fs_realpath(pkgDir)` (root: `fs_realpath(".")`,
  so symlink aliases deduplicate), an unresolvable dependency is an
  error (65), and the source directory and every collected `.l`
  file must stay under the package/source canonical path. Manifest/
  lock paths themselves stay lexical relative paths. This is a
  preflight check, not a sandbox: the host does not prevent a
  symlink swap between the check and the subsequent open.

Capability matrix by mode:

| Mode | Executing verb | CLI bindings |
| --- | --- | --- |
| `l` (core source) | `run` | `std.fs` (13, incl. `fs_read_at`) + `std.env` (3) + `std.hash` (4) + `std.http` (1) + `std.strings` (1, `str_slice`) + `std.git` (3, `git_fetch`/`git_materialize`/`git_verify`), all typed (25 total) |
| `bytecode` | `run` | same as core: `std.fs` + `std.env` + `std.hash` + `std.http` + `std.strings` + `std.git`, all typed |
| `nix` | `eval` only | none — fixed literal-only evaluator (`std.io` only), user file is data |
| `shell`, `test`, `build`, `ui` | none (reserved) | none — every verb exits 65 before execution |

`check`/`compile`/`inspect` (core/bytecode) execute nothing and bind
nothing.

- **Env tail args (`l run ... -- tail...`):** tokens after the first
  `--` are the program's tail arguments, taken verbatim (option
  parsing stops, so they may start with `-`). `env_argc()` returns
  `1 +` the tail count — 1 when there is no `--` — `env_arg(0)` is the
  input path as given on the command line, `env_arg(1..)` are the tail
  args in order, and any other index yields `""`. At most 64 tail args
  are accepted; a 65th is a usage error (64) before the input is read.

## `--mode`

```sh
l check|inspect FILE.l [--mode MODE] --manifest PACKAGE.json
l run FILE.l [--mode MODE] --manifest PACKAGE.json [-- tail...]
l compile FILE.l [--mode MODE] --manifest PACKAGE.json -o FILE.lbc
l check|inspect FILE.lbc
l run FILE.lbc [-- tail...]
l eval FILE.lnix [--mode MODE]
```

Semantics and limitations:

- Post-verb only: `--mode` must follow the verb
  (`l --mode l check …` is a usage error, 64). It may appear anywhere
  among the post-verb options.
- At most one `--mode`. Duplicate `--mode`, a missing `--mode` value,
  or an unknown mode name exits 64 (usage), before the input is read.
- Overrides the extension, never the LBC magic (magic wins).
- Changes classification only. `--mode l` on a `.lnix` file still needs
  a manifest and is compiled as ordinary L source; `--mode bytecode`
  on source bytes goes down the bytecode loader and fails there (65).
  `--mode nix` likewise only classifies: `l eval f --mode nix`
  evaluates `f` as `.lnix` data, while `l eval f.lnix --mode l`
  exits 65 at the gate.
- `--` ends option parsing for `l run`: everything after it is a tail
  argument for `std.env` (above), never `--mode`/`--manifest`/`-o`.

## `l pkg` dispatch

`l pkg [lpkg-args...]` delegates to the package manager; see
[Invoking via `l pkg`](LPKG.md#invoking-via-l-pkg). In short: `l`
resolves its own path via `readlink("/proc/self/exe")` (`l` parses no
file, manifest or mode for `pkg`), then routes by command (see the
matrix). Dispatch is **fork+wait** (`run_pkg_wait` in `main.c`), not
exec-replacement: the parent forks, the child `execv`s the backend,
and the parent `waitpid`s for it (retrying on `EINTR`), so the
backend's streams are inherited unchanged and its **exit code is
preserved verbatim** (`WEXITSTATUS` is returned as-is). If the child
is killed by a signal, the parent resets that signal to its default
disposition and re-raises it in itself, so the shell observes signal
death (128 + signal number), not an exit code. **74** occurs only on
fork failure, on a non-`EINTR` `waitpid` failure, or when `execv` of
the backend fails in the child (the child reports `cannot execute`
and exits 74, which the parent propagates). Failure to locate `l`
itself also exits 74.

Routing matrix (`run_pkg` in `main.c`):

| `l pkg …` command | Backend |
| --- | --- |
| `install …` | native: `l run <lpkg-native.lbc> -- install …` |
| `add <name> …` where `<name>` is name-form (first char is not `.` or `-` and contains no `/`) | native, as above (`-- add …`) |
| `add --git <url> --rev <rev> …` (first `add` argument exactly `--git`) | native, as above (`-- add --git …`) |
| `tree …` | native, as above (`-- tree …`) |
| everything else (including path-form `add ./x`, `add -…` other than `--git`, `add a/b`, and all other verbs — `new`, `check`, `build`, `run`, `fetch`, `lock`, `remove`, …) | Node sibling `lpkg` beside `l`, remaining arguments forwarded verbatim |

Native lookup, in order: `<exe-dir>/lpkg-native.lbc`, else
`<exe-dir>/../libexec/lpkg/lpkg-native.lbc` (the installed layout).
If neither is readable, a native-routed command falls back to the
Node sibling; only if that sibling is also missing (or cannot be
executed) does it exit 74 — so both-missing is 74, native-missing
alone is not an error. If the native file is found but `execv` of
`l run` itself fails in the child, that exits 74 with no Node
fallback.

Note on `check`: the native installer (`local.l`) implements a
resolve-and-hash `check` internally, but `l pkg check` is **not**
routed to it — it stays on the Node sibling, whose `check` also
compile-checks the project (see [PHASE2.md](PHASE2.md) Phase 3.5).

Layouts:

| Layout | Sibling `lpkg`? | `l pkg …` |
| --- | --- | --- |
| Dev checkout (`make lpkg` → `build/lpkg`, `build/lpkg-native.lbc` beside `build/l`) | yes | native for `install`, name- and `--git`-form `add`, and `tree`; Node otherwise |
| Dev checkout, bare `make` (only `build/l`) | no | 74 |
| Nix compiler package (`bin/l` only) | no | 74 |
| Nix `lpkg` package (`bin/l` + `bin/lpkg`, native under `libexec/lpkg/`) | yes | works (routing as above) |

## Semantics roadmap (not implemented)

- **`l` (core)** — today: the Stage 0 source compiler and VM.
- **`bytecode`** — today: verified `.lbc` loading, `check`/`run`/`inspect`.
- **`nix` / config (`.lnix`)** — today: `l eval` runs the literal-only
  evaluator (`lnix.l`, above) over the file as data; every other verb
  still exits 65. Purity is by construction (fixed evaluator program,
  no host bindings, user file never compiled), replacing the earlier
  reachability-scan design note, which is not implemented.
- **`shell` (`.lsh`)** — future scripts running under explicit hostcall
  capabilities supplied by the host/embedder. No capability set, runner
  or verb exists yet.
- **`test` / `build` / `ui`** — future. Names and extensions are
  reserved only; no semantics are defined.

Capability note: host calls can now transfer `string` parameters and
results (`string_view` / `copy_string` / `intern_string`; see
[Host calls](BYTECODE.md#host-calls)). For `l run` on Core/bytecode
programs the CLI binds six such modules — `std.fs`, `std.env`,
`std.hash`, `std.http`, `std.strings` and `std.git` — all typed
(25 total; above). No general process or time capability is bound for
L programs (the `std.git` hosts' `git` spawns are host-internal);
process/time capabilities otherwise remain embedder-supplied
(`l_bind_host`/`l_bind_host_typed`) with no CLI bindings, and `.lsh`
remains a reserved name with no verb.

## Security notes

- Extension and `--mode` are classification only; they add no
  capabilities by themselves. CLI bindings are explicit and
  verb-gated: `l run` binds the typed `std.fs`/`std.env`/`std.hash`/
  `std.http`/`std.strings`/`std.git` hosts for Core/bytecode programs (which passed the mode gate);
  reserved modes exit 65 before execution and bind nothing, `eval`
  binds nothing, and any other host function traps (70, "unbound
  host function") — a trailer mismatch against a typed CLI host traps
  (70) before the entry function runs.
- `.lnix` never executes a shell or user code. `check`/`run`/
  `compile`/`inspect` reject it (65); `eval` feeds it as data to the
  fixed literal-only evaluator, which has no hostcalls (see
  [`l eval`](#l-eval-and-cli-bindings) above).
- Magic precedence is not a bypass: bytecode selected by magic still
  goes through the loader and verifier before `run`/`inspect`.
- `l pkg` finds its sibling from `/proc/self/exe`, not from `PATH` or
  the working directory.

## Phase-1 acceptance

- `tests/run.sh` mode matrix: every reserved extension ×
  `check`/`run`/`compile`/`inspect` exits 65 (`(mode '<name>')`, no
  compile output) — for `.lnix` this still holds for those four verbs;
  only `eval` is admitted (0/65/74 above). `--mode` override,
  unknown/duplicate/missing `--mode` (64), magic-wins, legacy fallback
  for unknown extensions, missing input (74), and
  gate-before-manifest ordering.
- `tests/modes.mjs`: `l pkg` in dev (symlink), installed
  (`bin/`+`libexec/` wrapper) and missing-sibling layouts — exit
  passthrough (including 64 from `lpkg` itself) and 74 when the
  sibling `lpkg` is absent.
