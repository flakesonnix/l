# `lpkg` migration: Node host adapters → L binary (design)

Status: **design only**. No code changes proposed here are implemented.
Scope: migrate `bootstrap/lpkg/{lpkg,data,lock,git,source-hash}.mjs` and
`bootstrap/stage1/compile_project.mjs` into an L `lpkg` binary, leaving only
host primitives in C/embedder code. `docs/LPKG.md` is the current user-facing
contract this design must preserve (commands, exit codes 64/65/70, lock and
manifest formats byte-for-byte, Git/cache/lock security invariants).

## 1. Inventory baseline

| File | LOC | Role today |
|---|---|---|
| `bootstrap/lpkg/lpkg.mjs` | 322 | CLI driver: snapshot packages, run L resolver, launch compiler/VM |
| `bootstrap/lpkg/data.mjs` | 144 | Literal L-data parser/formatter (`parseData`/`formatData`) |
| `bootstrap/lpkg/lock.mjs` | 148 | `lpkg.lock` read/write/verify (v1 graph shape) |
| `bootstrap/lpkg/git.mjs` | 267 | HTTPS Git deps: URL/IP policy, bare cache, `.l`-only materialization |
| `bootstrap/lpkg/source-hash.mjs` | 87 | SHA-256 over compiler-addressable `.l` files per dependency |
| `bootstrap/stage1/compile_project.mjs` | 210 | Filesystem adapter for `project_main.l` (tag protocol 0–5 over stdio) |
| **Total in scope** | **1178** | |
| `bootstrap/lpkg/resolver.l` (already L, precedent) | 207 | Snapshot wire decode → duplicate/cycle/reachability checks → JSON manifest |
| `bootstrap/stage1/project.l` (already L, precedent) | 196 | Module discovery over tag protocol (host counterpart: `compile_project.mjs`) |

Categories used below (dominant-line allocation for mixed functions; every
function is listed individually in §4):

- **(A) Pure semantics → move to L.** Deterministic functions of bytes/strings/
  ints; no effect beyond return values. Target module named per row (§5).
- **(B) Host primitives → stay host.** Irreducible effects: filesystem, process
  spawn, `git`, crypto, clock/env. Implemented once in the C driver behind
  `std.*` host modules (§6). No policy lives here except host-enforced
  security invariants (env scrubbing, `O_NOFOLLOW` reads).
- **(C) Orchestration glue → either.** Sequencing of A+B (subprocess launch,
  temp dirs, atomic rename dance, argv dispatch). Recommendation in every case:
  **L** (`lpkg.cli` / `lpkg.build` / `lpkg.git`), because the glue encodes
  user-visible policy (command matrix, exit codes, messages) that belongs with
  the semantics it sequences; the C driver stays a thin binding layer.

Allocation (approximate, by dominant lines; sums to 1178):

| File | A (→L) | B (host) | C (glue) |
|---|---|---|---|
| `lpkg.mjs` | 105 | 62 | 155 |
| `data.mjs` | 132 | 8 | 4 |
| `lock.mjs` | 58 | 60 | 30 |
| `git.mjs` | 128 | 92 | 47 |
| `source-hash.mjs` | 30 | 46 | 11 |
| `compile_project.mjs` | 78 | 74 | 58 |
| **Total** | **531 (45%)** | **342 (29%)** | **305 (26%)** |

## 2. Current architecture (what is being replaced)

```
lpkg.mjs (node)
 ├─ readPackage/snapshot()            BFS over lpkg.l files (fs reads in JS)
 ├─ launch(vm, [run resolver.lbc])    stdin=u16 wire snapshot, stdout=JSON manifest (buffered)
 ├─ hashSources()                     JS crypto+fs walk per non-root package
 ├─ readLock/verifyLock/writeLock()   lpkg.lock (JS)
 ├─ gitSources() → git.mjs            spawnSync git, bare cache target/.lpkg-git/<sha256>
 └─ build(): write package.json → launch(node compile_project.mjs --vm --driver)
       └─ compile_project.mjs spawns `l run stage1-project-driver.lbc`,
          tag protocol on pipes: 0=bytecode,1=register import,2=source-by-id,
          3=declaration check,4=cycle chain,5=diagnostic attribution
       ├─ `l check program.lbc`, `l run program.lbc` (inherit stdio)
       └─ atomic install to target/<name>.lbc
```

Two facts drive the whole design:

1. **The CLI binds no hosts.** `l_main` (`bootstrap/stage0/main.c:80`) never
   calls `l_bind_host`; `docs/MODES.md:132-134` and `examples/hostcall.l:7-9`
   state CLI `run` traps 70 "unbound host function" on any non-`std.io` extern.
   So `./build/l run <lpkg.lbc>` cannot execute an `lpkg` written against
   `std.fs` etc. today. An **embedded C driver binary** (compiled
   `-DL_NO_MAIN` with the Stage 0 sources, the pattern used by
   `tests/hostcall.c`) that loads/verifies the `.lbc`, binds the `std.*`
   hosts, raises the step limit, and executes is required (§6.5).
2. **Stage 1 has no general hostcalls** (`docs/SYSTEMS-ROADMAP.md:100-102`;
   `stdlib/fs.l:10-11` defers the Stage 1 mirror). The in-L `lpkg` must
   therefore be written in **Stage 0 grammar** (the `resolver.l` style),
   compiled by `build/l compile` exactly as `build/lpkg.lbc` is today
   (`Makefile:76`). The Stage 1 project driver keeps running as a subprocess
   over its existing stdio tag protocol; user projects are unaffected.

## 3. Current L precedents (why A is feasible, and its idioms)

- **`bootstrap/lpkg/resolver.l` (207 LOC)** — already proves graph semantics
  in L with no dynamic allocation: flat static arenas
  (`text[65535]`, `starts/lengths/hashes` parallel arrays,
  `edges/first/colors` CSR graph), u16le wire decode (`read_number`,
  `:36-41`), byte-arena text ingest (`read_text`, `:43-57`), hand-scanned
  identifiers (`letter`/`identifier`, `:67-85`, because L has no regex),
  duplicate name/prefix checks (`:99-102`), **iterative** DFS cycle +
  reachability (`check_graph`, `:122-145`, avoiding the 256 call-depth limit),
  byte-wise JSON emit (`emit`, `:168-196`). The migration extends this style;
  it does not invent a new one. Note its JSON string escape (`\u00xx`,
  `:158-161`) differs from `data.mjs` `quote()` (`\xHH`) — internal JSON is
  free-form, but `lpkg.l`/`lpkg.lock` output must stay byte-identical to
  `formatData` (§5.1).
- **`bootstrap/stage1/project.l` (196 LOC)** — discovery/ordering in L over a
  byte tag protocol (`load`=2 source, declaration check=3, import register=1,
  `report_cycle`=4, `attribute_error`=5), static tables (`starts/targets/
  lines/columns/offsets`), errors as `Diagnostic` structs + enum, not
  exceptions. `compile_project.mjs` is purely its host counterpart (§8).
- **`bootstrap/stage1/compiler_main.l`** — `report_error`/`write_number`
  precedent: numbers and messages are emitted byte-by-byte to stderr. Needed
  because L has **no string concatenation and no number→string conversion**
  (`docs/STAGE0.md:80`, `README.md:1093-1096`); `std.fmt.write_int` writes to
  stdout only, so error paths need this emitter pattern.
- **`stdlib/` (Stage 0)**: `std.io` (4 intrinsics), `std.strings`
  (`starts_with`/`ends_with`/`index_of`/`contains` — reusable for path/URL
  predicates on string values), `std.ascii` (classification), `std.math`.
  `stdlib/fs.l` (28 LOC, present in worktree, uncommitted at inventory time)
  drafts `std.fs` with `fs_open/fs_read_byte/fs_write_string/fs_close/
  fs_exists`; §6.1 supersedes/extends it (it is underspecified: no open mode,
  no directory/stat/rename surface).
- **Limits that shape the port** (all from `bootstrap/stage0/l.h`):
  string ≤ 65535 bytes (`L_MAX_STRING`), ≤1024 pooled strings, and —
  load-bearing — **dynamic (host-produced) strings ≤1024 per execution,
  append-only, never freed** (`vm.c:45-50`, `docs/BYTECODE.md:161-163`);
  static array ≤65535 elements, ≤1048576 global elements total
  (`l.h:20,32`); call depth 256; 10M default steps (embedder-raisable,
  `l.h:50`); host time does not count toward steps (`docs/BYTECODE.md:138`).
  Consequences in §6.4/§9: bulk bytes move **byte-at-a-time into L arenas**
  (resolver precedent), never as whole-file strings; 4 MiB locks are
  stream-parsed per package, never arena-held whole.

## 4. Per-function inventory

Legend: **A** pure→§5 module · **B** host primitive→§6 · **C** glue→L driver
unless noted. "(span)" = source lines incl. blanks/comments.

### 4.1 `bootstrap/lpkg/lpkg.mjs` (322)

Top-level (1–41): tool-path resolution from `import.meta.dirname`
(`installed` when parent dir is `libexec`, `:16-26`) → **B/C**: moves to C
driver layout logic (`/proc/self/exe` sibling resolution, precedent
`run_pkg` in `main.c`), exposed to L via `std.env.tool_path` (§6.4).
Limits `maxPackages=256/maxEdges=1024/maxText=65535` (`:28-30`) → **A**
constants in `lpkg.snapshot`/`lpkg.manifest`. Reserved-word set (36 words,
`:31-32`) → **A** `lpkg.scaffold`. `usage` text (`:33-40`) → **A** literal in
`lpkg.cli` (single string ≤65535, fine).

| Function (lines) | Cat | Target / notes |
|---|---|---|
| `fail` (42) | C | L: return-code plumbing; driver maps `int main` result to exit status |
| `localPath` (43–45) | A | `lpkg.manifest`: non-empty, no NUL, not absolute (string scan) |
| `relativePath` (46) | A+B | `lpkg.snapshot`: lexical `../` computation; inputs are `fs_realpath` results (B) |
| `directory` (47–51) | B | `fs_realpath` + `fs_stat` kind==dir check (§6.1) |
| `readPackage` (53–82) | A+B | Split: lstat/size/read = B (`fs_lstat`/`fs_read_byte`…into arena); schema/regex/dep mapping = **A `lpkg.manifest`** |
| `currentPackage` (84–92) | C | `lpkg.cli`: cwd walk up via `fs_parent`/`fs_exists` (B); legacy `lpkg.json` rejection = A check |
| `sandbox` (94–97) | C(B) | `fs_mkdtemp` + `fs_remove_all` with try/finally → L scoped cleanup (no exceptions: explicit cleanup on every exit path) |
| `launch` (99–109) | B | `std.process` (§6.3): spawn/capture/status/signal; ENOENT message choice stays **C** in L (installed vs checkout wording) |
| `sameRequests` (111–117) | A | `lpkg.snapshot`: record equality (path vs git+rev) — pure |
| `snapshot` (119/121–188) | A+C(B) | **A `lpkg.snapshot`**: BFS queue, per-dir IDs, wire-format encode, limits accounting, lock-stale precheck (`:154-161`), git-checkout escape predicate (`:170-176`). B parts: per-dep `readPackage`, `directory()`, `gitSource()` callback → provider state machine (§7, no closures in L) |
| `resolvePackages` (190–203) | C | `lpkg.cli`/`lpkg.build`: launch resolver (P2/P3) or in-process graph (P6), remap edge IDs→names (`:196`), insert `sha256` (`:197`), `verifyLock`/`writeLock` sequencing |
| `scaffold` (205–224) | A+C(B) | **A `lpkg.scaffold`**: name regex→scanner, prefix de-hyphenise + reserved-suffix (`:208-212`), templates. B: mkdir×2, `wx` writes ×3 |
| `add` (226–241) | C | `lpkg.cli`: relative-path computation, size re-check, resolve-then-atomic-rename sequence (mode preservation `:236` needs `fs_lstat.mode`) |
| `build` (243–266) | C | `lpkg.build`: write `package.json` to workspace, compile (tag loop §8), `l check`, atomic artifact install, `l run` passthrough |
| `main` (268–315) | A+C | **A `lpkg.cli`**: argv validation matrix per command (`:292-301`), `--version` (`:270-273`, version bytes via B read). C: dispatch into `sandbox` workspace + command fns |
| exit wrapper (317–322) | B | C driver: `main` return → process exit; catch-all → 65 (L returns 65 from its own error paths instead; driver trap → 70) |

### 4.2 `bootstrap/lpkg/data.mjs` (144) — almost entirely A

Constants `name/decimal/space` regexes + escape maps (2–9) → hand scanners
(`lpkg.data`, resolver `identifier` precedent). `TextDecoder('utf-8',
{fatal:true})` (`:2`, used `:12,:54`) → **B-adjacent A**: byte-level UTF-8
validator written in L over the arena (no new hostcall; ~40 lines, deterministic).

| Function (lines) | Cat | Target |
|---|---|---|
| `parseData` (11–119) | A | `lpkg.data`: recursive-descent over byte arena. Nested: `fail` (15–19, line:col computation — must stay byte-identical), `match` (20–25), `skip` comments (26–38), `take/expect` (39–47), `string` escapes+UTF-8 (48–76), `value` depth≤16/records/lists/dup-field/int≤2³¹−1 (77–109) |
| `quote` (121–128) | A | `lpkg.data`: byte-wise `\xHH` escaping |
| `formatData`+`format` (131–144) | A | `lpkg.data`: canonical pretty-printer; field order from schema constructors (comment `:130`) — in L, typed `Manifest`/`LockGraph` structs (§5.1) |

Representation constraint: JS returns dynamically-typed objects. L port uses
a flat arena node table (kind/start/len/child-range parallel arrays, depth
≤16, total text ≤65535 for manifests; lock streaming is §5.2) plus typed
accessors in `lpkg.manifest`/`lpkg.lock` — same pattern as `resolver.l`
field constants (`name=0,prefix=1,path=2`, `resolver.l:14-16`).

### 4.3 `bootstrap/lpkg/lock.mjs` (148)

Consts (`:9-13`): `lpkg.lock`, `maxBytes=4MiB`, 256/1024, regenerate hint.

| Function (lines) | Cat | Target |
|---|---|---|
| `keys` (14–17), `text` (19), `relativePath` (20–22), `gitPin` (23–25) | A | `lpkg.lock` predicates (exact-key-set, non-empty, relative, 40-hex rev) |
| `validGraph` (29–54) | A | `lpkg.lock`: v1 shape/bounds; root-origin, sha256-hex, edge-shape checks. Comment `:27-28` preserved: lock fields compared, never used as paths |
| `lockError` (56–58), `nonregular` (60–62), `missing` (70–73) | C | `lpkg.lock`/`lpkg.cli` message constructors (action suffixes differ per call site — keep) |
| `lockStat` (64–68) | B | `fs_lstat` kind check (symlink rejected) |
| `readLock` (75–111) | B+A | B: `O_RDONLY\|O_NOFOLLOW\|O_NONBLOCK` open+fstat+bounded read (`:81-101`) → `fs_open_read`+`fs_lstat` (host enforces NOFOLLOW+NONBLOCK, §6.1). A: parse+`validGraph` (`:103-110`) — but streamed per package (§5.2) |
| `writeLock` (113–128) | B+A | B: staging `mkdtemp` in project, `wx` write, `rename` over, cleanup. A: `validGraph` re-check + 4MiB size check on streamed format output |
| `verifyLock` (130–143) | A | `lpkg.lock`: deep-compare expected vs actual, name first differing package (package-wise loop, §5.2) |
| `staleLock` (145–148) | A/C | `lpkg.lock` message; also called from `snapshot` precheck |

### 4.4 `bootstrap/lpkg/git.mjs` (267)

Consts (`:7-10`): `maxFile=65535`, `maxFiles=1024`, `maxPayload=4MiB`.

| Function (lines) | Cat | Target |
|---|---|---|
| `parseIPv4` (12–17) | A | `lpkg.url`: dotted-quad scanner → 4 octets |
| `isNonPublicIPv4` (19–32) | A | `lpkg.url`: range table (private/loopback/CGNAT/link-local/TEST-NET/benchmark/multicast…) — pure comparisons |
| `parseIPv6` (34–60) | A | `lpkg.url`: expansion to 16 bytes. JS uses `BigInt` (`:59`); L has int32 only and **no shift/bitwise operators** (`&&`/`\|\|` only) — represent address as `byte[16]` (or 4×int32 limbs) and do prefix tests byte-wise with mask bytes; embedded-IPv4 forms (`:36-43`) preserved |
| `inIPv6Prefix` (62–65), `ipv4FromLow` (67–70) | A | `lpkg.url`: byte-limb equivalents (no 128-bit shifts) |
| `isNonPublicIPv6` (72–90) | A | `lpkg.url`: prefix table incl. NAT64/6to4/ULA/link-local/doc/multicast; mapped/compatible recursion into IPv4 test |
| `assertPublicGitHost` (92–110) | A | `lpkg.url`: bracket/colon dispatch, trailing-dot strip, `localhost`/`.local` rejection. DNS-rebinding residual risk (`:107-108`, `docs/LPKG.md:121-122`) unchanged — syntactic policy only, no resolver hostcall |
| `gitDependency` (112–125) | A(+B stdlib) | `lpkg.url`: shape checks (exact keys, 40-hex rev, `https://`, no space/control/`?#`, no credentials) are A. `new URL(...)` + `url.href` normalisation (`:119-124`) is the one genuinely unpleasant part: either (i) minimal normaliser in L (scheme/host lower-case, default-port drop, dot-segments — must match `url.href` on the test corpus), or (ii) `std.url_normalize` hostcall. **Decision gate P1** (§9); recommendation (i) with corpus-parity acceptance, falling back to (ii) |
| `localDirectory` (127–133) | B | `fs_mkdir` tolerate-exists + `fs_lstat` real-dir check |
| `within` (135–138) | A | `lpkg.snapshot`/`lpkg.url` shared lexical prefix predicate on resolved strings (callers supply canonical paths) |
| `git` (140–154) | B | `std.process` Tier-1 (§6.3) with `env_mode=git-scrubbed`: host strips `GIT_*`, sets `GIT_ALLOW_PROTOCOL=https`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_NO_REPLACE_OBJECTS=1` (`:141-145`); argv `-c http.followRedirects=false -c core.hooksPath=/dev/null` built in L (auditable policy); 120s timeout (`:148`), ENOENT→"require git on PATH" (`:150`) preserved via `ProcResult.error` |
| `repoGit` (156–158) | C | L: prepend `--git-dir=.` |
| `checkPin` (160–164) | C(B) | L: `rev-parse --verify refs/lpkg/pinned^{commit}` + `cat-file -e` via Tier-1 (stdout→temp file, read 41 bytes) |
| `cachedPinMatches` (166–173) | C | L: try/catch → status-code branching (no exceptions in L) |
| `cacheRepo` (175–202) | C(B) | `lpkg.git`: cache-hit/offline/remove/re-fetch sequence; B: `fs_*` ops, `git init --bare --object-format=sha1 --template=` + `fetch --depth=1 --no-tags --no-auto-maintenance --no-recurse-submodules -c fetch.fsckObjects=true <url> <rev>:refs/lpkg/pinned` (`:190-193`), staging rename race (`:195-197`) |
| `materialize` (204–252) | A+C(B) | **A `lpkg.git`**: `ls-tree -r -l -z --full-tree` record parse (`:210-233`: `.l`-leaf filter, path-component validation, `100644\|100755 blob` shape, size/count caps, root `lpkg.l` required), `--batch` header framing parse (`:239-251`). B: spawn both git calls (Tier-1 file-to-file), `fs_mkdir`/`wx` writes per blob |
| `gitSources` (254–267) | C(B) | `lpkg.git` provider: cache key = `sha256(git \0 rev)` hex (`:258`) → `std.hash` one-shot; memo `Map` → static arrays (≤256 entries); checkout under workspace |

Note: maintainer-visible `https` fetch is done by the `git` subprocess;
there is **no direct HTTP code** in JS and none is proposed. "http" stays
inside category B via `git` (§6.3), keeping the fetch security flags
host-enforced.

### 4.5 `bootstrap/lpkg/source-hash.mjs` (87)

Consts (`:5-13`): `maxFile=65535` (Stage1 transport limit), `maxFiles=1024`,
`maxPayload=4MiB`, `maxEntries=16384`, `maxPath=4096`; component/module-file
patterns → scanners (`std.ascii` reuse).

| Function (lines) | Cat | Target |
|---|---|---|
| `sourceFiles` (15–45) | A+B | **A `lpkg.sourcehash`**: component/module-file predicates, descriptor exclusion (`:31`), path-length cap, ASCII byte-order sort (≤1024 paths, insertion sort over arena slices). B: `opendir` walk (`fs_dir_open/next`) with entry budget (`:26`) counted in L incl. ignored names; type test via `fs_lstat` per candidate (JS `Dirent.isDirectory/isFile` — symlink-to-dir correctly excluded, matching dirent semantics) |
| `readModule` (47–68) | B | `fs_open_read` (NOFOLLOW\|NONBLOCK host-side) + `fs_lstat` size pre-check; in the port the **bytes are not returned to L at all** — handed to `sha256_update_file` (§6.2). A parts (cap arithmetic `:52-56`) stay L |
| `hashSources` (71–87) | A+B | **A**: domain tag `"lpkg-source-hash-v1\0"` (`:74`), per-file framing `u32be(pathlen)‖u32be(len)‖path‖bytes` (`:81-84`) — lengths via `sha256_update_u32be`, path via `sha256_update` (string value), bytes via `sha256_update_file`. B: digest → 64-hex string (1 dynamic string per package) |

### 4.6 `bootstrap/stage1/compile_project.mjs` (210)

Detailed in §8. Summary: `readManifest` (16–44) A+B → `lpkg.modulefs`
(JSON schema A; `realpathSync`/`statSync` B); `sourceProvider.register/get`
(46–88) A+B → `lpkg.modulefs` (longest-prefix/ambiguity/dependency matching
`:51-60` A; canonical-path + bounded read `:64-77` B); `transport` (90–117)
B → `std.process` pipe handles; `littleEndian` (119–123) A trivial;
`compile` tag loop (125–187) C → `lpkg.build` over interactive pipes (§8);
`main` (189–203) C → `lpkg.build` entry (argv defaults for `--vm/--driver`
become `std.env.tool_path`); exit wrapper (205–210) B driver ≤65 mapping
preserved (`status ?? (signal?70:65)`, `:183`).

## 5. Target L modules (A)

Package prefix is already `lpkg` (`bootstrap/lpkg/package.json`), stdlib as
`std`. New files sit beside `resolver.l`; the final binary's entry is
`lpkg.cli` (`main.l`). Storage idiom throughout: static parallel arrays +
byte arena slices `(start,len)` (resolver precedent), module-level state
(no closures/callbacks — providers are module state machines, §7).

| Module (file) | Contents (from §4) | Notes |
|---|---|---|
| `lpkg.data` (`data.l`) | `parseData`, `formatData`, `quote`, UTF-8 validator, scanners | Arena node table: `kind[]`, `start[]/len[]`, `child[]/child_count[]`, text `byte[65535]`; depth≤16 enforced in parser. Generic layer only — no schema knowledge |
| `lpkg.manifest` (`manifest.l`) | `lpkg.l` schema, `localPath`, name scanner, dep record mapping (string vs git record) | Typed accessors over `lpkg.data` nodes → `Manifest` struct (§5.1) |
| `lpkg.lock` (`lock.l`) | `validGraph`, `gitPin`, `verifyLock`, `staleLock`, lock message constructors | Streamed per-package (§5.2); canonical formatter belongs here/schema layer |
| `lpkg.url` (`url.l`) | `gitDependency`, `assertPublicGitHost`, IPv4/IPv6 parsers + non-public tables | Byte-limb IPv6 (§4.4); normaliser decision gate P1 |
| `lpkg.snapshot` (`snapshot.l`) | BFS, `sameRequests`, `relativePath`, `within`, wire encode (v1 retained through P3), limit accounting | Provider interface: `dep_kind(i)/dep_dir(i)/dep_git(i)` over module state set by `lpkg.cli`/`lpkg.git` (replaces JS `gitSource` callback) |
| `lpkg.resolver` (`resolver.l`, exists) | unchanged through P3; P6: `check_graph`/`emit` reused in-process, wire format retired | Exit 65 semantics preserved on every path |
| `lpkg.sourcehash` (`source_hash.l`) | predicates, sort, caps, framing | Enumeration/read/digest delegated to `std.fs`/`std.hash` |
| `lpkg.scaffold` (`scaffold.l`) | name/prefix derivation, reserved set, templates | Templates are literals; writes via `std.fs` |
| `lpkg.git` (`git.l`) | cache sequence, pin checks, `ls-tree`/`--batch` parsing, materialise writes, provider cache | §4.4; all spawns Tier-1 (§6.3) |
| `lpkg.modulefs` (`modulefs.l`, stage1 tree) | `readManifest` (JSON) + `register/get` matching | Belongs with Stage 1 tooling (`l.compiler.projectfs` naming acceptable); consumed by `lpkg.build` |
| `lpkg.build` (`build.l`) | tag-loop compile, check/run passthrough, atomic artifact install | §8 |
| `lpkg.cli` (`main.l`) | argv matrix, dispatch, `new/add/lock/fetch/check/build/run`, workspace sandbox lifecycle | `int main()` returns process exit code directly |

### 5.1 Typed structs vs generic data

`formatData` field order is "supplied by the schema's constructors"
(`data.mjs:130`). In L this becomes explicit: `Manifest`/`LockGraph`/
`LockPackage`/`LockOrigin`/`DepRequest` structs (Stage 0 records) with
per-schema `format_manifest`/`format_lock_package` writers streaming
byte-wise to a file handle or stderr — never materialising a >65535 string.
`validGraph` ordering rules (root package has no `sha256`, others must, `:35-39`)
map to struct-validity checks in `lpkg.lock`, not to generic-map inspection.

### 5.2 The 4 MiB lock problem (streaming)

A lock may be 4 MiB (`lock.mjs:10`) but one static array is ≤65535 elements
and total globals ≤1048576 (`l.h:20,32`): **the whole lock cannot be
arena-parsed**. Design: `lpkg.data` gains a pull parser over an `fs_read_byte`
(or `fs_read_chunk`) source yielding nodes one package at a time;
`lpkg.lock.valid` consumes package-by-package retaining only the current
package (each field ≤65535 by string limit; per-package counts bounded by
256/1024 checks as they stream). `verifyLock` compares package *i* of the
streamed expected lock against in-memory actual package *i* (same lowering
as `snapshot`'s stale precheck, `lpkg.mjs:154-161`), naming the first
mismatch exactly as `:130-143`. `writeLock` streams canonical bytes to the
staging file while counting toward the 4 MiB cap, aborting (and removing
staging) on overflow instead of pre-formatting.

### 5.3 String handling constraints (Phase 0 gate)

Path strings in L are only literals or host-interned dynamic strings (§3).
Two consequences, both resolved in P0 (§9):

- **Dynamic-string budget.** `intern_string` is append-only ≤1024/execution
  (`vm.c:45-50`). Path joins/realpaths/readdir names at `lpkg` scale
  (256 packages × ~3 paths; 1024 files/package) can exceed this. P0 changes:
  dedup `intern_string` by content (linear scan; CLI-scale counts) + separate
  raised cap `L_MAX_DYNAMIC_STRINGS` (e.g. 16384) independent of the 1024
  pooled-literal limit; update `docs/BYTECODE.md` and the `tests/hostcall.c`
  bogus-string case (currently expects exhaustion interning `"x"` 2000× —
  with dedup it must intern distinct strings). With dedup, `fs_join(parent,
  name)` recomputation is slot-free after first use, so string-typed statics
  are an optimisation, not a requirement (P0 spike: confirm storing dynamic
  strings in `static string[]`/struct fields compiles and round-trips
  through hostcalls; fallback = recompute joins on demand).
- **No byte-arena→string conversion.** Hostcall path parameters are `string`
  values. Composition (`dir + "/lpkg.l"`, parent walks) therefore goes
  through host helpers `fs_join`/`fs_parent`/`fs_basename` (§6.1) — small,
  countable internations. Bulk file *contents* never become L strings:
  reads are byte-wise into arenas (`fs_read_byte`, resolver precedent),
  hashes stream fd→digest host-side.

## 6. Host primitives (B) — `std.*` host modules + C driver

All new modules are Stage 0 `pub extern` declarations (general hostcall
precedent: `examples/hostcall.l`, BC 1.10 `OP_HOST_CALL`); linked names are
`stdlib::std::<mod>::<fn>` — the driver binds by **suffix match** over
`program->hosts[]` (§6.5) so package-prefix changes don't break binding.
Contract for every host function: return 0 with result cells filled, error
reported in-band (negative codes below); nonzero return (VM trap 70) reserved
for OOM/invalid cells only (`docs/BYTECODE.md:133`). Path arguments: copy via
`string_view` (explicit length, embedded NUL legal) and **reject `'\0'` in
paths** host-side (return the in-band error) — L strings may contain NUL.

### 6.1 `std.fs` (extends draft `stdlib/fs.l`)

Draft names/signatures retained where sound (`fs_read_byte`,
`fs_write_string`, `fs_close`); `fs_open` is split by mode (draft open
semantics unspecified):

```l
pub struct FsStat { int kind; int size; int mode; int link; };
/* kind: 0 missing, 1 file, 2 directory, 3 other; link: 1 iff lstat sees a symlink */
pub extern FsStat fs_stat(string path);      /* follows links */
pub extern FsStat fs_lstat(string path);     /* does not follow */
pub extern int fs_open_read(string path);            /* -1 on error; O_RDONLY|O_NOFOLLOW|O_NONBLOCK */
pub extern int fs_open_write_new(string path, int mode); /* O_WRONLY|O_CREAT|O_EXCL, mode&0o777 */
pub extern int fs_read_byte(int handle);     /* 0..255, -1 EOF, -2 bad handle, -3 error */
pub extern string fs_read_chunk(int handle, int max); /* "" at EOF; max<=65535; fs_error() distinguishes */
pub extern int fs_error(int handle);         /* sticky: 0 none, 1 io error (for chunk/dir reads) */
pub extern int fs_write_string(int handle, string data); /* 0 ok, -1 error, -2 bad handle */
pub extern int fs_write_byte(int handle, int value);
pub extern int fs_close(int handle);
pub extern int fs_exists(string path);       /* 1/0 (draft) */
pub extern int fs_mkdir(string path);        /* 0 ok, 1 already-exists, -1 error */
pub extern string fs_mkdtemp(string prefix); /* "" on error; template+XXXXXX */
pub extern int fs_rename(string from, string to); /* 0 ok, 1 exists/not-empty, -1 error */
pub extern int fs_remove(string path);       /* files; missing counts as ok (rmSync force parity) */
pub extern int fs_remove_all(string path);   /* recursive; missing ok; symlinks not followed */
pub extern string fs_realpath(string path);  /* "" on error */
pub extern string fs_join(string a, string b);   /* a + "/" + b (b must be relative, L-checked) */
pub extern string fs_parent(string path);
pub extern string fs_basename(string path);
pub extern int fs_dir_open(string path);     /* handle or -1 */
pub extern string fs_dir_next(int handle);   /* entry name or "" at end */
pub extern int fs_dir_close(int handle);
```

Security invariants enforced **host-side** (so an L bug cannot weaken them):
`O_NOFOLLOW|O_NONBLOCK` on reads (lock `:81`, source modules
`source-hash.mjs:48` — also prevents FIFO blocks and symlink swaps after
`lstat`); regular-file check is L policy over `fs_stat` results paired with
open (TOCTOU window is the same one JS has between `lstatSync` and
`openSync(O_NOFOLLOW)`, closed by NOFOLLOW for the final component).
`fs_remove_all` trust: L only passes directories it created via
`fs_mkdtemp` or the hash-keyed cache dir — same trust level as today's JS
`rmSync(...,{recursive,force})`. POSIX only (`fork/exec`, `opendir`,
`/proc/self/exe` precedents); no Windows scope.

### 6.2 `std.hash` (new `stdlib/hash.l`, SHA-256)

No crypto library is linked today (Makefile/flake have no `-lcrypto`; Stage 0
C is libc-only). The driver vendors a small public-domain SHA-256
implementation (~120 LOC, known-answer tested in P0: empty, `"abc"`,
10⁶×`'a'`, and the `lpkg-source-hash-v1\0` framing vector reproduced from
`hashSources` on a fixture tree) rather than adding an OpenSSL dependency.

```l
pub extern int sha256_new();                                  /* handle or -1 */
pub extern int sha256_update(int handle, string data);        /* 0/-1; NUL bytes included */
pub extern int sha256_update_u32be(int handle, int value);    /* source-hash framing */
pub extern int sha256_update_file(int handle, int file, int max); /* bytes consumed or -1; streams fd */
pub extern string sha256_hex(int handle);                     /* frees state; "" on error */
pub extern string sha256_hex_pair(string a, string b);        /* sha256(a‖0‖b) hex — git cache key */
pub extern int sha256_free(int handle);
```

Bulk file bytes never enter L (host time is step-free, `docs/BYTECODE.md:138`).

### 6.3 `std.process` (new `stdlib/process.l`)

Two tiers. **Tier 1** one-shot runs (all `git` calls, `l run resolver.lbc`,
`l check/run` children): fd-to-fd plumbing in C with `poll()` pumping —
no 8 MiB `maxBuffer` in-memory capture (today `lpkg.mjs:100`,
`git.mjs:147`), no pipe deadlock, outputs land directly in files.

```l
pub struct ProcResult { int status; int signal; int error; };
/* error: 0 none, 1 enoent, 2 timeout, 3 io/spawn */
pub extern ProcResult proc_run(string exe, string argv_nul, int argc,
                               string cwd, string stdin_path, string stdout_path,
                               string stderr_path, int env_mode, int timeout_ms);
```

- `argv_nul`: `argv[0]␀argv[1]␀…` — binary-safe explicit-length strings make
  NUL-separated argv encodable in one hostcall param (variable-length arg
  lists cannot cross as L arrays today). `""` paths = `/dev/null` (stdin) or
  inherit (stdout/stderr), so `l check/run` keep inherit-stdio parity.
- `env_mode`: `0`=inherit env; `1`=git-scrubbed (host strips `GIT_*`, sets
  the five vars from §4.4 `git()` — defence-in-depth invariant in C even if
  L argv construction regresses; `-c` flags remain visible L policy).
- `timeout_ms`: `0`=none; git passes 120000 (`git.mjs:148`). On timeout the
  host kills the child and reports `error=2` (JS `spawnSync` kills too).
- `status` passthrough; signalled child → `status=-1`, `signal=N` (L maps to
  today's messages: launch signal→65, `compile_project.mjs:183` signal→70).

**Tier 2** interactive pipes (only the Stage 1 tag loop, §8):

```l
pub extern int proc_spawn(string exe, string argv_nul, int argc,
                          string cwd, string stderr_path); /* handle or -1; stdin/stdout pipes */
pub extern int proc_write_byte(int h, int value);
pub extern int proc_write_string(int h, string s);
pub extern int proc_read_byte(int h);        /* -1 EOF, -2 error */
pub extern string proc_read_chunk(int h, int max); /* "" EOF */
pub extern int proc_close_stdin(int h);
pub extern ProcResult proc_wait(int h);      /* reaps, frees handle */
pub extern int proc_kill(int h);
```

Stderr goes to a host-chosen file (`stderr_path==""` = inherit) instead of a
third pipe: the tag reader is single-threaded and compiler diagnostics are
small/streamed after exit; L re-emits the file with the `compiler:` prefix
rewrite (`compile_project.mjs:180`). Driver ignores `SIGPIPE` (CLI precedent,
`main.c:82-85`) so `EPIPE` surfaces as `-1/-2`, not death.

### 6.4 `std.env` (new `stdlib/env.l`)

```l
pub extern int env_argc();
pub extern string env_arg(int i);       /* 0="lpkg", then user argv */
pub extern string env_cwd();
pub extern string env_tmpdir();         /* $TMPDIR or /tmp — sandbox workspace base */
pub extern string env_tool_path(int kind);
/* kind: 0=vm `l`, 1=resolver.lbc, 2=stage1-project-driver.lbc, 3=VERSION file, 4=self dir */
```

Replaces `process.argv/cwd/tmpdir()` (`lpkg.mjs:85,269,306`) and the
`node`/`compile_project.mjs` path plumbing (`:22-25,247`). `env_tool_path`
is bound **only** by the lpkg driver profile (embedder-supplied constants,
like any host binding); generic embedders that don't bind it trap if called.
Args are interned per call — realistic argc is tiny; >budget argc fails
loudly (trap) rather than silently, documented in P0.

### 6.5 Embedded C driver (`bootstrap/lpkg/driver.c`, binary `build/lpkg`)

Build: `$(CC) … -DL_NO_MAIN $(SOURCES) bootstrap/lpkg/driver.c` (Makefile
pattern of `hostcall-test`); a small vendored `sha256.c` alongside. Driver
`main`:

1. Resolve layout from `/proc/self/exe` (same rule as `lpkg.mjs:20-25` and
   `run_pkg` in `main.c`): parent component `libexec` ⇒ installed
   (`../bin/l`, `./lpkg.lbc`, `./stage1-project-driver.lbc`, `./VERSION`);
   else checkout (`build/l`, `build/lpkg.lbc`,
   `build/stage1-project-driver.lbc`, `bootstrap/lpkg/VERSION`).
   Startup failure to read/verify `lpkg.lbc` → exit 74 (CLI missing-input
   convention), message on stderr.
2. `setjmp` trap guard (hostcall-test `try_execute` pattern); on VM trap
   exit 70. Normal completion: exit `main()` result & 0xFF.
3. `ctx->step_limit` raised (lock streaming + byte loops; host time already
   excluded). Exact budget set in P0 by measurement; traps remain contained.
4. Bind hosts by suffix over `program->hosts[]`: `::fs_*`, `::sha256_*`,
   `::proc_*`, `::env_*` to driver implementations sharing one userdata
   handle-table struct (fs fds, dir handles, hash states, proc states;
   caps ~64 each, exhaustion = in-band `-1`). Verify every declared host got
   bound, else exit 74 listing the missing name — never mid-run 70 surprises.
5. `execute_program_io(ctx, p, stdin, stdout, stderr)`.

Handle-table and SHA-256 are the only substantial new C (~400–600 LOC);
everything else is binding/layout glue. **The `l` CLI itself is unchanged**
(keeps binding no hosts; user programs gain no ambient authority).
`l pkg` sibling dispatch (`main.c run_pkg`) is untouched — it execs whatever
`lpkg` sits beside `l`, now the driver binary instead of the node symlink.

## 7. Orchestration (C) decisions

All C-category sequencing moves to L (`lpkg.cli`/`lpkg.build`/`lpkg.git`)
with two structural translations forced by the language:

- **No closures/callbacks:** JS passes `gitSource` into `snapshot`/
  `resolvePackages` and `action` into `sandbox`. L equivalents: provider
  module state (`lpkg.git` exposes `ensure(request)→dir` writing results
  into shared snapshot arrays; `lpkg.snapshot` calls it inline in the BFS
  loop) and explicit scoped cleanup in `lpkg.cli` (create sandbox → run
  command fn → remove_all on every return path; error-code threading
  instead of exceptions, `project.l` `reject()` precedent).
- **No exceptions:** every JS `throw` site becomes `return <code>` +
  message write via `std.io` (`write_error` pieces + byte emitters,
  `compiler_main.l` precedent). Exit-code table is preserved exactly:
  usage 64, package/compile errors 65, VM traps 70 (from `l run` child
  passthrough), driver startup 74.

`compile_project.mjs`'s standalone CLI (`--manifest/--vm/--driver ENTRY`,
also used by `tests/unit-executable.mjs:13` and
`bootstrap/stage1/README.md:1281`) has no L counterpart requirement after
cutover: `lpkg.build` is the only caller, and the test harnesses are
rewritten in P3/P5 to drive fixture projects through the lpkg binary (§9).

## 8. `compile_project.mjs` tag protocol (special section)

`project.l` + `project_main.l` already implement discovery/compile semantics
in L; the .mjs is only transport + module-source supply. Port plan:
`lpkg.build` spawns `l run stage1-project-driver.lbc` via Tier-2 pipes and
runs the identical loop: tag 0 → stream rest-of-stdout to artifact file
(`proc_read_chunk`→`fs_write_string`; byte loop acceptable at raised step
limit); tag 1 → `lpkg.modulefs.register` → write u16le id (65535 on error,
detail retained); tag 2 → write u16le length + source bytes (from
`fs_read_byte` loop or `fs_read_chunk`); tag 3 → declared-path equality →
1 byte; tag 4 → cycle chain string (detail); tag 5 → diagnostic file for
stderr prefix rewrite. Child early-exit/EPIPE handling mirrors `.mjs:128-129,172-177`
(`proc_kill` on abort, status mapping `:183`). **Decision gate P3:** if
interactive pipes prove awkward (deadlock/budget), fallback is a single
hostcall `std.project_compile(manifest, entry, vm, driver, out)` implemented
in the driver C with the same semantics — accepted only with written
rationale, since it hides A-semantics in C.

## 9. Phased migration (each phase: build + tests green; JS stays production until P5)

`make lpkg` keeps producing the node adapter until P5. L binary builds as
`build/lpkg-next` for phase-gated tests.

- **P0 — Host spine + driver skeleton.** Implement §6 (`std.fs/hash/process/
  env` Stage 0 declarations, driver.c with suffix binding, handle tables,
  vendored SHA-256, `intern_string` dedup + raised dynamic cap, string-static
  spike). *Acceptance:* new C host test (hostcall.c pattern): fs round-trip
  in temp dir, SHA-256 KATs incl. source-hash framing vector vs node
  `crypto`, `proc_run` capture/timeout/ENOENT/signal cases, `env_arg/cwd`;
  `make test` still green (hostcall bogus-string case updated for dedup);
  bytecode/docs contract updated. No production path changes.
- **P1 — Pure modules (A).** `lpkg.data/manifest/lock(valid)/url/sourcehash
  (predicates+framing)` + stdin/stdout test drivers (`l run`, no hosts).
  *Acceptance:* parity corpus vs JS on all `lpkg.l`/`lpkg.lock` fixtures
  reachable from `tests/lpkg*.mjs` (accept/reject + `line:col` + byte-identical
  `formatData` output); URL/IP vector set extracted from `tests/lpkg-git.mjs`
  incl. private/loopback/bracketed/embedded-IPv4 hosts; normaliser decision
  (§4.4) recorded with corpus result.
- **P2 — Graph core in L.** `lpkg.snapshot` over real fs (driver build),
  lock streamed verify/write (§5.2), resolver subprocess via Tier-1
  `proc_run` (`stdout_path=workspace/package.json`), graph assembly +
  edge remap + per-package `sha256` insertion. *Acceptance:* byte-identical
  `package.json` vs current resolver path on test projects
  (`tests/lpkg.mjs` snapshot/graph helpers); byte-identical `lpkg.lock`
  for `lock` command projects; stale-lock messages name same package.
- **P3 — CLI vertical sans git.** `lpkg.cli`+`lpkg.build`+`lpkg.modulefs`
  (+§8 tag loop): `new/add/check/build/run/fetch/lock` for local deps only
  (git deps error via existing message shape; binary stays `lpkg-next`,
  not installed). *Acceptance:* `tests/lpkg.mjs` local cases and
  `tests/cli-examples.mjs` pass against `lpkg-next`; `tests/stage1-project.mjs`
  behavioural cases pass through `lpkg-next build` (tag-loop gate §8
  decided here); legacy `lpkg.json` rejection, cwd-walk, quoted/unicode/
  newline paths (`tests/lpkg.mjs:15`) covered.
- **P4 — Git vertical.** `lpkg.git` (§4.4) over Tier-1: env-scrubbed
  `init/fetch`, pin re-verification, offline cache, `ls-tree`→file +
  `cat-file --batch` file→file streaming parse/materialise with caps
  (adds an explicit listing byte/entry cap to bound what JS's 8 MiB
  `maxBuffer` bounded implicitly — noted tightening, §10). *Acceptance:*
  `tests/lpkg-git.mjs` passes against `lpkg-next` (harness fixture
  generation switched from `data.mjs` imports to writing lock/manifest
  bytes via test-local formatter or the P1 L driver); corrupt-cache,
  offline-miss, escape-checkout, non-`.l` blob, missing-root-`lpkg.l` cases.
- **P5 — Cutover.** Makefile `lpkg` target builds driver binary
  (`build/lpkg` from `driver.c` + `lpkg.lbc` entry), deletes
  `*.mjs` adapters + `compile_project.mjs`; flake drops nodejs wrapper
  (driver binary in `bin/lpkg`, `.lbc`+`VERSION` in libexec, git remains
  runtime dep); `tests/lpkg-installed.sh` helper list updated (no `.mjs`,
  `PATH=/nonexistent` local flows still pass — no node/git needed there);
  `docs/LPKG.md` rewritten (Node ≥22 requirement removed).
  *Acceptance:* full `make test`, `make sanitize`, `nix build .#lpkg` +
  installed test outside checkout, `l pkg` modes tests (`tests/modes.mjs`),
  `grep -rn node bootstrap/lpkg Makefile flake.nix` clean for lpkg paths.
- **P6 — Collapse + hardening.** Retire resolver subprocess/wire v1
  (in-process `lpkg.graph` validate+emit reusing `resolver.l` logic);
  dynamic-string budget audit on worst-case fixtures (256 pkgs × 1024
  files); driver.c coverage of error paths. *Acceptance:* corpus
  byte-parity of `package.json` pre/post collapse; no `.lbc` subprocess in
  `strace`-level behaviour for `lock`; sanitizer clean.

## 10. Risks / open decisions

1. **Dynamic-string budget (P0 gate).** Dedup+cap raise is a VM contract
   change (`docs/BYTECODE.md`, `tests/hostcall.c` expectations). Alternative
   (byte-arena host params) would need VM exposure of globals — rejected as
   larger; revisit only if budget audit (P6) fails.
2. **URL normalisation parity (P1 gate).** `url.href` canonicalisation is
   broader than lpkg's checks; lock bytes embed the normalised form, so
   divergence changes lock output for exotic URLs. Corpus decides L vs
   `std.url_normalize` hostcall.
3. **Interactive tag loop (P3 gate, §8).** Fallback C hostcall acceptable
   only as recorded exception.
4. **Listing-cap tightening (P4).** JS bounds git stdout only via 8 MiB
   `maxBuffer`; file-based Tier-1 must add explicit entry/byte caps in L
   (16384 entries mirroring source-hash) — a deliberate, documented
   tightening for pathological repos, invisible to valid packages.
5. **Int32 arithmetic.** All size/offset multiplication must be bounds-
   checked before overflow (resolver precedent `max_text - used`); JS
   relied on doubles. Fuzz the P1 parser corpus with truncations.
6. **Error-message/exit parity** is a hard constraint (tests regex-match
   stderr): message strings listed in §4 stay literal in L, including
   `compiler:` prefix rewrite and signal→70 mapping.
7. **Security invariants are non-negotiable regressions-checklist:**
   NOFOLLOW reads, lstat-vs-stat distinctions, `within` + checkout-escape
   checks, fetch-from-manifest-not-lock (`lpkg.mjs:156-157`), git env/flags/
   depth/fsck/no-hooks, `.l`-only ordinary blobs, full-commit pin, public-
   host policy, cache-key binding to (url,rev), atomic `wx`+rename writes.
   Each maps to a named test in P2–P4 acceptance.

## 11. Non-goals

Direct HTTP fetching (git subprocess remains the transport); Windows
support; registries/version ranges/auth (already unsupported,
`docs/LPKG.md:114-115`); sandboxing untrusted dependency *trees* beyond
today's data-only extraction (lpkg never executes dep code — unchanged);
Stage 1 hostcalls or rewriting user projects; changing manifest/lock/wire
formats (wire v1 retirement in P6 is internal only). Version remains
`0.1.0-alpha.1` (`bootstrap/lpkg/VERSION`) until cutover bumps it.
