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
read/located (see [`l eval`](#l-eval-and-cli-fs-bindings) below).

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

## `l eval` and CLI `fs` bindings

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
  and runs with no host bindings at all — `eval` binds no `std.fs`
  (see below) and no other hostcall, so it can do no file or process
  I/O beyond its stdin/stdout/stderr. The user `.lnix` file is data
  fed to that fixed program; it is never compiled or executed as L
  source or bytecode. Purity is by construction (a fixed evaluator,
  data input), not a reachability scan over user code.
- **CLI `std.fs` bindings for `l run`:** `l run` (source `l` mode and
  `bytecode` mode alike, after the mode gate) binds the five
  `stdlib::std::fs::*` hosts (`fs_open`, `fs_read_byte`,
  `fs_write_string`, `fs_close`, `fs_exists`; stdlib/fs.l) before
  executing. This is an explicit CLI capability for Core/bytecode
  programs only: reserved modes (`shell`/`test`/`build`/`ui`, and
  `nix` for every verb but `eval`) are gated at 65 and never reach
  execution or binding, and `eval` binds nothing. Any other host
  extern still traps (70, "unbound host function"). Embedders may
  bind the same names (with their own error semantics, e.g.
  distinguishing `fs_read_byte` read errors as `-3`) via `l_bind_host`.

## `--mode`

```sh
l check|run|inspect FILE.l [--mode MODE] --manifest PACKAGE.json
l compile FILE.l [--mode MODE] --manifest PACKAGE.json -o FILE.lbc
l check|run|inspect FILE.lbc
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

## `l pkg` dispatch

`l pkg [lpkg-args...]` delegates to the package manager; see
[Invoking via `l pkg`](LPKG.md#invoking-via-l-pkg). In short: `l`
resolves its own path via `readlink("/proc/self/exe")`, replaces the
last component with `lpkg`, and `execv`s that sibling with the
remaining arguments forwarded verbatim (`l` parses no file, manifest
or mode for `pkg`). Because `execv` replaces the process, `lpkg`'s
streams and exit status pass through unchanged. Failure to locate
`l` itself, or to execute the sibling, exits 74.

Layouts:

| Layout | Sibling `lpkg`? | `l pkg …` |
| --- | --- | --- |
| Dev checkout (`make lpkg` → `build/lpkg` beside `build/l`) | yes | works |
| Dev checkout, bare `make` (only `build/l`) | no | 74 |
| Nix compiler package (`bin/l` only) | no | 74 |
| Nix `lpkg` package (`bin/l` + `bin/lpkg`) | yes | works |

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
results (`string_view` / `intern_string`; see
[Host calls](BYTECODE.md#host-calls)). The CLI binds exactly one such
module — `std.fs` — and only for `l run` on Core/bytecode programs
(above). Environment, process, time and hash capabilities remain
embedder-supplied (`l_bind_host`) with no CLI bindings, and `.lsh`
remains a reserved name with no verb.

## Security notes

- Extension and `--mode` are classification only; they add no
  capabilities by themselves. The one CLI binding is explicit and
  verb-gated: `l run` binds the five `std.fs` hosts for Core/bytecode
  programs (which passed the mode gate); reserved modes exit 65
  before execution and bind nothing, `eval` binds nothing, and any
  other host function traps (70, "unbound host function").
- `.lnix` never executes a shell or user code. `check`/`run`/
  `compile`/`inspect` reject it (65); `eval` feeds it as data to the
  fixed literal-only evaluator, which has no hostcalls (see
  [`l eval`](#l-eval-and-cli-fs-bindings) above).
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
