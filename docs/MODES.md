# Modes

Stage 0 (`l`) classifies its input by *mode*. The registry lives in
`bootstrap/stage0/main.c` (the `MODES` table). Phase 1 is dispatch and
classification only: only `l` and `bytecode` accept any verb. The other
modes are registered names/extensions reserved for future semantics —
no verb accepts them yet.

## Mode table

| Mode | Extension | Label | Status |
| --- | --- | --- | --- |
| `l` | `.l` | L source | Active: `check`, `run`, `compile`, `inspect` |
| `bytecode` | `.lbc` | L bytecode | Active: `check`, `run`, `inspect` |
| `nix` | `.lnix` | Nix expression | Reserved: no verb supported |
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

| Input | `check` | `run` | `compile` | `inspect` |
| --- | --- | --- | --- | --- |
| `.l` / unknown extension (legacy `l`) | source | source | source → `.lbc` | source |
| `.lbc` (or LBC magic, any name) | bytecode | bytecode | **65** | bytecode |
| `.lnix` | **65** | **65** | **65** | **65** |
| `.lsh` | **65** | **65** | **65** | **65** |
| `.ltest` | **65** | **65** | **65** | **65** |
| `.lbuild` | **65** | **65** | **65** | **65** |
| `.lui` | **65** | **65** | **65** | **65** |

**65** is the mode-gate diagnostic
`… cannot be used with this command (mode '<name>')`.
A rejected `compile` writes no output. Notes:

- Source (`l`) verbs require `--manifest`; bytecode verbs do not. The
  mode gate runs before the manifest requirement, so an existing
  `.lnix` file without `--manifest` still exits 65, not a manifest error.
- A missing input file exits 74 before the mode gate.
- `compile` on bytecode is a mode error (65) in Phase 1.

## `--mode`

```sh
l check|run|inspect FILE.l [--mode MODE] --manifest PACKAGE.json
l compile FILE.l [--mode MODE] --manifest PACKAGE.json -o FILE.lbc
l check|run|inspect FILE.lbc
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
- **`nix` / config (`.lnix`)** — future pure evaluator for configuration
  data. Design note: purity must be established *before* evaluation by a
  verifier reachability scan — walk the functions reachable from the
  entry point in the verified IR/bytecode and reject if any reachable
  instruction is a host call or I/O operation. No evaluator exists yet;
  Phase 1 rejects every verb.
- **`shell` (`.lsh`)** — future scripts running under explicit hostcall
  capabilities supplied by the host/embedder. No capability set, runner
  or verb exists yet.
- **`test` / `build` / `ui`** — future. Names and extensions are
  reserved only; no semantics are defined.

Capability note: host calls can now transfer `string` parameters and
results (`string_view` / `intern_string`; see
[Host calls](BYTECODE.md#host-calls)). That string transfer is the
basis future host modules (e.g. filesystem, environment and process
capabilities, such as paths, names and output text) would build on.
No such modules or capabilities are implemented yet: `.lsh` and
`.lnix` remain reserved names with no verb, and the CLI still binds
no hosts.

## Security notes

- Modes grant nothing. Extension and `--mode` are classification only;
  they bind no hostcalls and add no capabilities. The CLI binds no
  hostcalls at all (`l_bind_host` is an embedder API); CLI `run` traps
  on unbound host functions, whatever the mode.
- `.lnix` never executes a shell. Phase 1 rejects it for every verb,
  and the planned config evaluator is pure data (see the reachability
  design note above) — it is not implemented.
- Magic precedence is not a bypass: bytecode selected by magic still
  goes through the loader and verifier before `run`/`inspect`.
- `l pkg` finds its sibling from `/proc/self/exe`, not from `PATH` or
  the working directory.

## Phase-1 acceptance

- `tests/run.sh` mode matrix: every reserved extension ×
  `check`/`run`/`compile`/`inspect` exits 65 (`(mode '<name>')`, no
  compile output); `--mode` override, unknown/duplicate/missing
  `--mode` (64), magic-wins, legacy fallback for unknown extensions,
  missing input (74), and gate-before-manifest ordering.
- `tests/modes.mjs`: `l pkg` in dev (symlink), installed
  (`bin/`+`libexec/` wrapper) and missing-sibling layouts — exit
  passthrough (including 64 from `lpkg` itself) and 74 when the
  sibling `lpkg` is absent.
