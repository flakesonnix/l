# `std.fs` API Design over Hostcalls

Status: **design for v1**. The v1 subset is
`open` / `read_byte` / `write_string` / `close` / `exists`, spelled in L as
`fs_open` / `fs_read_byte` / `fs_write_string` / `fs_close` / `fs_exists`
(see Naming). Implementation lands in parallel in `stdlib/fs.l` plus a
reference embedder (currently `tests/hostfs.c` / `tests/hostfs.l`); this
document is the contract both must match. Anything marked **Later** below
is a reserved direction, not an implemented feature — per the
no-fake-features gate (`docs/SYSTEMS-ROADMAP.md:298`), later functions must
not be declared in `stdlib/fs.l` until their host side exists and is tested.

References: host-call ABI in `docs/BYTECODE.md:122`,
`bootstrap/stage0/vm.c:206` (`OP_HOST_CALL`), `bootstrap/stage0/vm.c:256`
(`l_bind_host`), `bootstrap/stage0/l.h:254` (`HostCall`), fixture patterns
in `tests/hostcall.c` and `tests/hostfs.c`, programme context in
`docs/PHASE2.md:108` (WS2).

## 1. Mechanism

`std.fs` is canonically a **hostcall module, not a VM intrinsic module**.
Its declarations are ordinary `pub extern` functions in `stdlib/fs.l:16`.
Only `std.io` receives fixed VM bodies (`bootstrap/stage0/semantic.c:99`
matches intrinsics by module `std.io`); every other `pub extern` becomes a
serialized host-table entry lowered to `host.call` (37)
(`bootstrap/stage0/lir.c:327`, `docs/BYTECODE.md:72`). Consequences:

- There is no dynamic symbol lookup or `dlsym`. The VM resolves each host
  name only against embedder bindings made with `l_bind_host`
  (`docs/BYTECODE.md:128`, `bootstrap/stage0/vm.c:210`).
- The CLI binds **no** hosts, so `./build/l run` on a program that calls
  `std.fs` traps 70 ("unbound host function") — fail closed, exactly like
  any other host extern (`bootstrap/stage0/vm.c:211`,
  `docs/MODES.md:133`).
- Stage 1 (experimental L compiler) stays `std.io`-only in v1; there is no
  Stage 1 mirror of `std.fs` (`stdlib/fs.l:10`, `docs/PHASE2.md:59`).
  `std.fs` programs are Stage 0 programs.
- Strings cross only during a call: parameters via
  `call->string_view` (borrowed bytes, explicit length, embedded NULs
  legal) and results via `call->intern_string` (copied into VM-owned
  storage) — `docs/BYTECODE.md:144`. No v1 `std.fs` function returns a
  string, so v1 needs only `string_view`; `intern_string` limits decide
  the deferred functions in §9.

## 2. V1 API at a Glance

| Concept | L name (`import std.fs as fs;`) | Signature | V1? |
| --- | --- | --- | --- |
| open | `fs::fs_open` | `int fs_open(string path)` | Yes |
| read one byte | `fs::fs_read_byte` | `int fs_read_byte(int handle)` | Yes |
| write a string | `fs::fs_write_string` | `int fs_write_string(int handle, string data)` | Yes |
| close | `fs::fs_close` | `int fs_close(int handle)` | Yes |
| exists | `fs::fs_exists` | `int fs_exists(string path)` | Yes |
| read all | `fs::fs_read_all` | (needs status/chunk design, §9) | **Later** |
| write one byte | `fs::fs_write_byte` | `int fs_write_byte(int handle, byte value)` | **Later** |
| is directory | `fs::fs_is_dir` | `int fs_is_dir(string path)` | **Later** |
| list directory | `fs::fs_list` / entry read | (needs encoding design, §9) | **Later** |

Naming is frozen for v1: the host trailer serializes the linked name
(`bootstrap/stage0/lir.c:268`, `docs/BYTECODE.md:51`), and binding is an
exact `strcmp` (`bootstrap/stage0/vm.c:210`). Renaming a function is a
breaking bytecode change, not a refactor. The `fs_` prefix inside module
`std.fs` (`fs::fs_open`) is accepted deliberately: it keeps names
unambiguous under selective import and matches the C host-function names.

### Example

```l
module app.example;
import std.fs as fs;
int main() {
    int h = fs::fs_open("build/out.txt");
    if (h < 1) return 1;                       /* open failed (-1) */
    if (fs::fs_write_string(h, "hello") != 0) { fs::fs_close(h); return 2; }
    if (fs::fs_close(h) != 0) return 3;
    h = fs::fs_open("build/out.txt");
    if (h < 1) return 4;
    if (fs::fs_read_byte(h) != 104) return 5;  /* 'h' */
    fs::fs_close(h);
    if (fs::fs_exists("build/out.txt") != 1) return 6;
    return 0;
}
```

## 3. Per-Function Semantics (V1)

### `fs_open(path) -> handle | -1`

- Opens `path` for **update** (read + write) in binary mode: existing file
  opened without truncation (`"r+b"` semantics), missing file created
  (`"w+b"` semantics when the read-open fails because it does not exist).
  The reference test host implements this as `fopen(path, "r+")` with a
  `"w+"` fallback (`tests/hostfs.c:97`); a conforming host should use the
  binary forms, identical on POSIX.
- Stream position starts at 0. There is no seek/tell in v1; close and
  reopen to rewind (the test fixture relies on exactly this,
  `tests/hostfs.l:3`).
- **No truncation**: rewriting a shorter string over an existing longer
  file overwrites a prefix and leaves the tail. Callers needing a clean
  file must manage that themselves in v1 (overwrite with the right length
  or delete out of band); a truncating open mode is a later design (§9).
- Parent directories are **not** created. `fs_open("no/dir/f.txt")`
  returns -1. There is no `mkdir` in v1.
- Directories, unreadable/unwritable paths, missing parents, invalid
  paths (§6), an exhausted handle table (§4), and OS descriptor exhaustion
  all return -1 (indistinguishable; see §5).
- Success returns a handle `>= 1`. Failure returns -1, never 0.

### `fs_read_byte(handle) -> 0..255 | -1 | -2 | -3`

- Reads the next byte at the stream position and advances it by one.
  Returns the byte value 0..255.
- At end of file returns -1 (EOF). EOF is sticky and repeatable: further
  calls keep returning -1. This mirrors `std.io` `read_byte`
  (`stdlib/io.l:5`, `bootstrap/stage0/vm.c:133`).
- An invalid handle returns -2 (§4, §5).
- A genuine read error (`ferror` after `fgetc` returns EOF — the same
  distinction the VM makes for stdin at `bootstrap/stage0/vm.c:136`)
  returns -3, distinct from EOF. Callers loop until -1 for EOF but must
  stop on -2/-3.

### `fs_write_string(handle, data) -> 0 | -1 | -2`

- Writes all bytes of `data` at the current position. `data` is a byte
  string: embedded NULs are written (`string_view` gives explicit length;
  host must use `fwrite(bytes, 1, len, …)`, never `fputs`).
- Empty `data` on a valid handle is a successful no-op (returns 0, after
  the per-call flush in §8).
- Returns 0 only when every byte **and** the flush succeeded. Short
  writes, `fflush` failure (e.g. full disk), and an unresolvable `data`
  cell return -1. Invalid handle returns -2.

### `fs_close(handle) -> 0 | -1 | -2`

- Flushes and closes the handle. Returns 0 on success.
- On `fclose` failure returns -1, but the handle is **invalidated
  regardless**: the slot is freed before the result is computed, mirroring
  the reference host (`tests/hostfs.c:136`). Retrying the close returns
  -2, it does not retry the flush.
- Closing an invalid, never-opened, or already-closed handle returns -2
  (then, and only then, can the caller rely on the slot staying closed —
  see the slot-reuse caveat in §4).

### `fs_exists(path) -> 1 | 0`

- Returns 1 iff `stat(path)` succeeds — any type (file, directory, fifo,
  device) counts as existing. Symlinks are followed (`stat`, not
  `lstat`): a dangling symlink returns 0, a symlink to an existing target
  returns 1.
- Returns 0 for everything else, including missing paths, invalid paths
  (embedded NUL, overlong, empty), and permission-denied `stat` results.
  `fs_exists` never returns a negative code: it is a boolean probe, and
  the loss of the reason is documented behaviour, not an oversight.

## 4. Handle Model

- A handle is an **opaque `int` owned by the host state**, not by the VM.
  L values are copied by value everywhere (`docs/BYTECODE.md:105`), so a
  handle can be stored in locals, fields, and globals (statics) — but the
  integer itself carries no authority beyond what the host table says.
- Valid handles are `>= 1`. `0` is reserved as the caller's "no handle"
  sentinel (callers initialize `int h = 0;` and assign `h = 0;` themselves
  after close); negative values are never valid handles.
- The reference embedder allocates slot `n` as handle `n + 1`
  (`tests/hostfs.c:80`, `tests/hostfs.c:104`) from a fixed table in the
  `userdata` state (§7). **Handle cap (reference): 16 simultaneously open
  handles** (`FS_MAX_HANDLES`, `tests/hostfs.c:18`). The cap is an embedder
  property, not a language constant: a conforming embedder must have
  *some* finite cap, must return -1 from `fs_open` when it is exhausted
  (never trap, never recycle a live slot), and L code must not assume any
  particular handle value beyond `>= 1` on success.
- All five bindings for one execution must share **one** state object via
  `l_bind_host(..., userdata)`; five separate states would give five
  disjoint handle tables and `fs_open` results invisible to
  `fs_read_byte` (`docs/BYTECODE.md:129`).
- **Slot reuse / ABA caveat (v1 limitation, caller duty):** after
  `fs_close`, the slot may be handed out again by a later `fs_open`.
  A stale copy of the old integer then aliases the *new* file: a second
  `fs_close(stale)` would close the new file and return 0. The host
  cannot distinguish stale from current with a plain slot index. V1
  therefore imposes a caller contract: close each handle exactly once,
  and never present a handle after closing it (set your local to 0).
  Well-behaved callers never present stale handles, so a future
  generational encoding (index + generation packed into the `int`, as the
  LWM design already recommends for its handle registry —
  `docs/SYSTEMS-ROADMAP.md:232`) can tighten this to "stale is always -2"
  without breaking conforming programs. Hosts may adopt generational
  handles at any time; L must treat the value as opaque.
- **Lifetime vs. execution:** handles live in embedder state, across
  calls. The VM does not track or auto-close them. If execution traps
  (step limit, host failure, unbound host) with handles open, they leak
  in the embedder's table until the embedder cleans up — the reference
  test's `close_all` (`tests/hostfs.c:179`) after execution is the
  pattern. Embedders must provide that cleanup path; callers should close
  before returning normally.

## 5. Error Conventions

L has no `Result`/`Option` type (`docs/SYSTEMS-ROADMAP.md:51`), so v1
uses plain `int` codes. Three tiers, in priority order:

1. **Expected filesystem failures are return codes.** The host fills
   `result[0]` with the code below and returns 0 to the VM (the contract
   stated at `tests/hostfs.c:84`). Missing files, EOF, full disks, and
   exhausted handle tables are normal control flow for the package
   manager use case and must never trap.
2. **Malformed calls trap.** Wrong `arg_cells`, null `result`/`userdata`,
   or a missing `string_view` helper mean the embedder or a direct C
   caller is buggy; the host returns nonzero and the VM traps 70
   "host function failed" (`bootstrap/stage0/vm.c:220`,
   `docs/BYTECODE.md:133`). A compiled program cannot produce these (the
   verifier checks host signatures, `docs/BYTECODE.md:86`); they exist
   for direct-host-call unit tests.
3. **Unbound hosts trap before any host code runs** (70, "unbound host
   function", `bootstrap/stage0/vm.c:211`). Partial binding therefore
   traps at the first unbound call, with earlier side effects kept.

A status-struct alternative (`struct { int status; … }`) was considered
and rejected for v1: every v1 result is already a single `int`, so a
struct would add field boilerplate with no information gain, and `errno`
is deliberately not exposed (host-specific values must not leak as codes).
Status structs become necessary only for the deferred string-returning
read (§9), where they are the recommended shape.

### Code Table

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `FS_OK` | Success (`fs_write_string`, `fs_close`). Also a valid data byte for `fs_read_byte`. |
| `-1` | `FS_ERR` | Generic failure: any `fs_open` failure; `fwrite`/`fflush` failure; `fclose` failure; unresolvable data cell. For `fs_read_byte` only: EOF. |
| `-2` | `FS_ERR_INVALID_HANDLE` | Handle is 0, negative, above the cap, in a free slot, or already closed. |
| `-3` | `FS_ERR_READ` | `fs_read_byte` only: read error (`ferror`), distinct from EOF. |

### Per-Function Returns

| Function | Success | Failure returns |
| --- | --- | --- |
| `fs_open` | handle `>= 1` | `-1` (any cause: invalid/overlong/embedded-NUL path, missing parent, is a directory, permission, handle cap reached, OS open failure) |
| `fs_read_byte` | byte `0..255` | `-1` EOF; `-2` invalid handle; `-3` read error |
| `fs_write_string` | `0` | `-1` write/flush failure or bad data cell; `-2` invalid handle |
| `fs_close` | `0` | `-1` `fclose` failure (handle still invalidated); `-2` invalid handle / double close |
| `fs_exists` | `1` exists | `0` everything else (missing, dangling symlink, invalid path, permission denied on `stat`) |

These codes are literals in v1 L code (documented here; `stdlib/fs.l`
declares no constants yet). If constants are added later they must use
exactly these values.

## 6. String and Path Semantics

- **Bytes, not text.** L strings are explicit-length byte sequences
  (`docs/BYTECODE.md:150`). A path is resolved with `string_view` during
  the call; the host must copy the bytes into its own bounded buffer and
  append a NUL terminator for POSIX APIs (the `copy_path` pattern,
  `tests/hostfs.c:64`). The borrowed pointer must never be retained past
  the call (`docs/BYTECODE.md:152`).
- **Embedded NUL:** legal in L strings and in file *data*
  (`fs_write_string` writes it; `fs_read_byte` returns it as byte 0), but
  illegal in a *path* — no POSIX path can contain one. Hosts reject any
  path containing NUL: `fs_open` returns -1, `fs_exists` returns 0.
- **Length cap (reference):** paths with length `>= 1024` bytes
  (`FS_PATH_CAP`, `tests/hostfs.c:19`, including space for the terminator)
  are rejected the same way. An empty path is invalid (`fs_open` -1,
  `fs_exists` 0). Embedders may choose a different cap; L code must handle
  -1/0 for long paths regardless.
- **Encoding:** bytes pass verbatim to the host OS. No UTF-8 validation or
  normalization happens in the fs layer; non-UTF-8 filenames pass through
  on POSIX hosts. `string_view` failure (invalid cell) on a path argument
  is treated as an invalid path (-1 / 0), not a trap — a bogus cell can
  only arrive via a hostile/buggy earlier host result (cf.
  `tests/hostcall.c:134` bogus cases).
- **Resolution base:** relative paths resolve against the **embedder
  process's current working directory at call time** (plain `fopen`/`stat`
  semantics), never against the source file, manifest, or stdlib root.
  The test fixture's `build/hostfs-test.txt` (`tests/hostfs.l:3`) is
  relative to wherever the test process runs. Absolute paths pass through
  verbatim. `.`/`..` components and repeated slashes are the OS's
  business; the fs layer does no lexical normalization.
- **Symlinks** are followed by both `fs_open` and `fs_exists` (§3).
- **Directories:** `fs_exists(dir)` is 1; `fs_open(dir)` is -1. There is
  no directory iteration in v1 (§9).

### Canonicalization duty and traversal

**The fs layer provides no containment.** `stdlib/fs.l` and the reference
host forward the path to the OS as given: `../` escapes, absolute paths,
and symlink targets are all honored. This is deliberate — `std.fs` is a
capability primitive, and containment is *caller/embedder policy*
(`docs/PHASE2.md:122` places canonicalisation in the host capability
layer, not the ABI).

An embedder that wants a root-restricted view (e.g. the native `lpkg`
embedder) must therefore, **in the host**, before opening:

1. Copy the path with `string_view` and reject NUL/overlong/empty (§6).
2. Canonicalize with `realpath`-style resolution — the compiler's
   `canonical_path` (`bootstrap/stage0/config.c:121`) is the in-tree
   precedent. For a create-if-missing open, canonicalize the parent
   directory and re-append the final component, since `realpath` fails on
   a nonexistent leaf.
3. Verify the canonical path is under an allowed root (read roots vs.
   write roots may differ) and reject otherwise (-1 / 0 as above).

Even then this is **preflight, not a sandbox**: a symlink swapped between
the check and the `fopen` (TOCTOU) still escapes. Robust containment
needs fd-relative opens (`openat2`-style) in the embedder; v1 explicitly
does not promise it (`docs/PHASE2.md:141`). Note also that compile-time
canonicalization (module resolution, `compile -o` alias rejection in
`bootstrap/stage0/modules.c`) is a different mechanism and grants no
runtime rights.

## 7. Resource Limits

| Resource | V1 limit | Owning layer |
| --- | --- | --- |
| Open handles per embedder state | 16 (reference `FS_MAX_HANDLES`); embedder-defined, finite, -1 at cap | Host (`tests/hostfs.c:18`) |
| Path length | < 1024 bytes incl. terminator space (reference `FS_PATH_CAP`); embedder-defined | Host |
| `fs_write_string` payload per call | ≤ 65535 bytes (max L string, `L_MAX_STRING`, `bootstrap/stage0/l.h:28`) via `string_view` length | VM string model |
| File size (write) | **No fs-layer cap.** Disk/OS limits apply; failures surface as -1 at write/flush. | OS |
| File size (read) | **No fs-layer cap.** Byte-streaming reads any size; bounded in practice by the step budget below and by host time policy. | VM steps + embedder |
| VM steps | Default 10M per execution (`ctx->step_limit`, 0 = default, `bootstrap/stage0/l.h:38`); embedder may raise it. Each byte read/written in a loop costs VM instructions plus one host call, so multi-MiB files through `fs_read_byte` need a raised budget — an accepted v1 cost (§9). | VM |
| Host time | Time inside a host function does **not** count toward steps (`docs/BYTECODE.md:138`); embedders must bound their own work. V1 ops are O(1) or O(payload ≤ 65535), except blocking I/O (fifo/NFS) — embedder policy. | Embedder |
| Dynamic strings | 1024 per execution (`L_MAX_STRINGS`), each ≤ 65535 bytes — irrelevant in v1 (no string results), decisive for deferred `fs_read_all` (§9). | VM (`bootstrap/stage0/vm.c:43`) |
| Hosts per program | 256 total (`L_MAX_HOSTS`); `std.fs` uses 5. | VM verifier |

Trap leakage: a trap (70) mid-execution leaves open handles in embedder
state (§4). Embedders running untrusted programs must `close_all` on
every exit path, including traps, or the 16-slot table drains permanently.

## 8. Buffering and Positioning

`std.io` intrinsics flush **every** write: `write_stream` does
`fwrite` + `fflush` per operation so failures are reported by the causing
operation, trapping on error (`bootstrap/stage0/vm.c:21`). `std.fs` is a
hostcall, so its buffering is the host's `FILE *` policy — but v1 adopts
the same visibility contract, with codes instead of traps:

- **`fs_write_string` flushes before returning.** The host must `fflush`
  after `fwrite` and return -1 if either fails. Rationale: (a) errors
  (full disk) are reported by the call that caused them, not deferred to
  `fs_close`; (b) read-your-writes and cross-handle visibility hold
  immediately — data written through one handle is visible to a second
  `fs_open`/`fs_exists` without closing the first; (c) it satisfies the
  C update-stream rule that a read following a write on the same stream
  requires an intervening flush or positioning function.
- `fs_close` flushes again via `fclose`; its -1 reports close-time
  failures (e.g. NFS write-behind errors) with data possibly lost (§3).
  The per-write flush already pushed bytes to the OS; `fflush` is **not**
  `fsync` — power-loss durability is out of scope unless an embedder adds
  it in its close path.
- Reads are stdio-buffered host-side (`fgetc` may read ahead inside the
  `FILE *`); L sees a pure byte stream. External modification of the file
  mid-read is indeterminate, as with any streaming reader.
- Positioning is strictly sequential: reads and writes advance one shared
  position; there is no seek. Mixing directions on one open handle is
  only well-defined through the flush above; the supported idioms are
  write-then-close, or read-sequentially-then-close. Rewind = reopen.
- Performance note: flush-per-call costs a syscall per `fs_write_string`.
  Prefer fewer, larger writes (up to the 65535-byte string cap). This is
  the accepted v1 trade for immediate error reporting, matching the VM's
  own stdio policy.

## 9. Deferred Functions — Decisions

Decided by what `string_view`/`intern_string` enable today
(`docs/BYTECODE.md:148`): parameter strings are free (borrowed, ≤65535
bytes), but result strings cost one of 1024 dynamic slots per execution
and ≤65535 bytes each, with slots never recycled
(`bootstrap/stage0/vm.c:43`, `docs/BYTECODE.md:161`). Also, L has no
string concatenation or list type, so pure-L accumulation of bulk data is
impossible — bulk transfer must be designed host-side.

| Function | Decision | Why |
| --- | --- | --- |
| `fs_read_all` | **Later**, needs design sign-off (chunked/status-struct read, below) | A plain `string fs_read_all(int)` cannot report errors ("" = empty file? trap on I/O error violates tier 1, §5), is capped at 65535 bytes by `intern_string`, and burns one of 1024 lifetime dynamic slots per call — a loop becomes unusable long before the byte cap matters. Files for WS4 reach MiB scale (`docs/PHASE2.md:192`), far past 65535. |
| `fs_write_byte(handle, byte) -> int` | **Later (v1.1 fast-follow)** | Trivial host-side (`fputc` + flush, same codes), no string transfer involved. Deferred only for scope discipline: v1 proves handles + `string_view` first. Interim workaround: `fs_write_string` with a literal — note L cannot synthesize a 1-byte string from a computed `byte` (no byte→string conversion), so computed-byte output genuinely needs this later. |
| `fs_is_dir(path) -> int` (1/0) | **Later (v1.1 fast-follow)** | Same `stat` as `fs_exists` plus `S_ISDIR` — technically free. Deferred with `fs_write_byte` to keep the v1 surface at the proven five. Reserved semantics: 1 iff `stat` succeeds and is a directory; 0 otherwise incl. invalid path. |
| `fs_list(path, …)` | **Later**, needs encoding design | L has no list/array-of-string type to return. Options each have a blocker: one joined `string` (delimiter ambiguity — filenames may contain any byte except NUL/`/`; intern cap 65535; one slot per call) or a stateless `entry(index) -> string` ("" necessarily means end/error, re-scans the directory per call, mutation races) or an iterator handle (`struct {int status; string name;}` per entry — cleanest, but adds a second handle kind and a status struct before either is proven). Ordering must also be specified (recommend: host `readdir` order unspecified in v1 of list; sorted needs host-side sort). |
| `mkdir`/`remove`/`rename`/`seek`/`tell`/`stat`-metadata/truncate-mode | **Not v1; not designed here** | Each is a policy-bearing operation (especially `remove`/`rename` under §6 roots). Excluded explicitly so no caller assumes they exist; design with the WS2 embedder that needs them. |

Recommended later shape for bulk read (for the follow-up design, not v1):
a status-struct chunked read, e.g. `FsRead { int status; string data; }`
returned by `fs_read_string(handle, max_bytes)`, where `status` uses the
§5 codes, EOF is status -1 with `data == ""`, `max_bytes` is clamped
host-side to 65535, and each call costs one dynamic slot (callers budget
≤1024 chunks per execution; MiB files need tens of chunks, which fits).
This reuses the tier-1 code convention instead of trapping, and streams
without any file-size or step-budget blowup. It must be designed and
tested as its own change before any declaration lands in `stdlib/fs.l`.

## 10. Embedder Binding Names

Bind by **exact linked name** = `package::module::name`
(`bootstrap/stage0/lir.c:268`). All in-tree manifests register the stdlib
root with package identity `stdlib`, prefix `std`
(`tests/hostcall-package.json:1`, `bootstrap/stage1/package.json:6`), so
the v1 names are:

| L function | Linked (binding) name |
| --- | --- |
| `fs_open` | `stdlib::std::fs::fs_open` |
| `fs_read_byte` | `stdlib::std::fs::fs_read_byte` |
| `fs_write_string` | `stdlib::std::fs::fs_write_string` |
| `fs_close` | `stdlib::std::fs::fs_close` |
| `fs_exists` | `stdlib::std::fs::fs_exists` |

Caveat: the package component comes from the *consuming* program's
manifest. A consumer registering the stdlib root as e.g. `standard_library`
(the README example, `README.md:892`) compiles linked names
`standard_library::std::fs::fs_open`, and the embedder must bind those
exact strings. Robust embedders verify against the compiled artifact —
walk `p->hosts[]` or run `./build/l inspect` — as `check_hosts` does in
`tests/hostcall.c:184` and `tests/hostfs.c:165`, rather than trusting this
table blindly.

```c
/* One shared state for all five; see §4. */
typedef struct { FILE *files[16]; /* … */ } FsState;
l_bind_host(ctx, "stdlib::std::fs::fs_open",         host_fs_open,         state);
l_bind_host(ctx, "stdlib::std::fs::fs_read_byte",    host_fs_read_byte,    state);
l_bind_host(ctx, "stdlib::std::fs::fs_write_string", host_fs_write_string, state);
l_bind_host(ctx, "stdlib::std::fs::fs_close",        host_fs_close,        state);
l_bind_host(ctx, "stdlib::std::fs::fs_exists",       host_fs_exists,       state);
```

Binding the same name twice replaces the previous binding (host count
unchanged — `bootstrap/stage0/vm.c:256`, exercised in
`tests/hostcall.c:215`); last bind wins. Extra bindings the program never
declares are harmless. The CLI binds none of the five; whether `l run`
should ever bind an opt-in subset is the WS2 gate
(`docs/PHASE2.md:125`) — default remains deny, and this design does not
pre-empt it.

### Embedder conformance checklist

- [ ] Copy every path/data via `string_view` during the call; retain no
      borrowed pointers; reject NUL/overlong/empty paths (§6).
- [ ] Return tier-1 codes in `result[0]` with host return 0 for all
      expected failures; reserve nonzero host returns for malformed
      calls (§5).
- [ ] `fs_read_byte`: distinguish EOF (-1) from `ferror` (-3) (§3).
- [ ] `fs_write_string`: `fwrite` + `fflush`, -1 if either fails (§8);
      binary modes for `fs_open` (§3).
- [ ] `fs_close` frees the slot even when `fclose` fails (§3).
- [ ] Finite handle table, -1 at cap, never recycle a live slot (§4, §7).
- [ ] Cleanup path (`close_all`) on every execution exit incl. traps (§4).
- [ ] No containment unless the embedder explicitly implements §6
      canonicalization + root checks; never advertise preflight as a
      sandbox.
- [ ] Bound host work/memory per call; host time is outside VM steps (§7).

Two known deltas between this design and the current reference draft must
be closed in the same commit that lands the implementation: the draft's
`fs_read_byte` conflates read error with EOF (`tests/hostfs.c:112`, fix:
`ferror` check → -3 per §3/§5) and its `fs_write_string` does not flush
(`tests/hostfs.c:127`, fix per §8), and it opens with `"r+"/"w+"` instead
of the binary `"r+b"/"w+b"` (§3, POSIX-equivalent today).

## 11. Test Plan

Patterns to reuse from `tests/hostcall.c`: per-case fresh `Context` with
`setjmp` helpers (`try_compile`/`try_execute`, `tests/hostcall.c:44`),
`check_hosts` verifying linked names and arities
(`tests/hostcall.c:184`), missing-binding and host-failure cases asserting
status 70 (`tests/hostcall.c:226`, `tests/hostcall.c:237`), step-limit
case (`tests/hostcall.c:249`), bogus-cell cases (`tests/hostcall.c:292`),
and the bytecode round-trip case (`tests/hostcall.c:307`). The fs fixture
program is `tests/hostfs.l:3`; the harness is `tests/hostfs.c` with its
own `case_success` / `case_invalid_handles` / `case_missing_binding`
(`tests/hostfs.c:185`, `tests/hostfs.c:234`, `tests/hostfs.c:257`).

| # | Case | Asserts |
| --- | --- | --- |
| 1 | Host table | Compiled fixture declares exactly the 5 hosts in §10 with arities 1/1/2/1/1 (`check_hosts`, `tests/hostfs.c:165`). |
| 2 | Success round-trip | Write `"hello"`, close, reopen, read bytes 104/101/108/108/111, then -1 EOF; `fs_exists` 1 for the file, 0 for `…missing`; process-side file content is exactly `"hello"`; fixture cleaned up (remove file, pre-clean stale longer file before the run, `tests/hostfs.c:191`). |
| 3 | Missing binding | No `l_bind_host` calls → execution traps, `ctx->status == 70` (`tests/hostfs.c:257`). Also `./build/l run` on the compiled fixture → 70. |
| 4 | Invalid handles (direct `HostCall` stubs, `tests/hostfs.c:222`) | `fs_close`/`fs_read_byte`/`fs_write_string` on 0, -1, 17 (above cap), and an unopened in-range slot (16) all return -2 without trapping; double-close of a closed, unreused slot returns -2. |
| 5 | Embedded-NUL path (stub `string_view`, `tests/hostfs.c:214`) | `fs_open` → -1, `fs_exists` → 0. Extended: stub data `{'a',0,'b'}` to `fs_write_string` lands all 3 bytes in the file (binary data passes through, §6). |
| 6 | Path validation | Empty path → -1/0; path of length ≥ cap (1024 in reference) → -1/0; missing parent (`no/dir/f`) → -1 and no directories created; `fs_open` on a directory → -1. |
| 7 | No-truncate semantics | Pre-create a longer file, `fs_open` + overwrite a prefix + close, verify the tail survives (§3 characterization test — pins the behaviour so a later truncate mode is a conscious change). |
| 8 | Buffering/visibility | `fs_write_string` then, without closing, `fs_exists` via the same state and a second `fs_open` read sees the bytes (flush-per-write, §8). Write to `/dev/full` (POSIX) → -1 at write/flush, not at close. |
| 9 | Handle cap | Open 16 handles OK, 17th → -1 (no trap); close one, next open succeeds and returns a valid handle (assert `>= 1`, never a specific number, §4). |
| 10 | `fs_exists` matrix | File → 1, directory → 1, missing → 0, dangling symlink → 0, symlink-to-file → 1 (POSIX-guarded cases). |
| 11 | Read error vs EOF | `fs_read_byte` EOF returns -1 repeatably; a `ferror` read returns -3. Fault injection via `--wrap=fgetc,--wrap=ferror` (the `tests/faults.c` linkage pattern, `Makefile:102`) if a portable failing stream is unavailable; do not ship the -3 branch untested. |
| 12 | Bogus string cell | `fs_open`/`fs_write_string` with an invalid `string_view` cell (hostcall bogus mode 2 pattern, `tests/hostcall.c:150`) return -1/0 codes, **not** a trap — distinguishing tier 1 from tier 2 (§5). |
| 13 | Bytecode round-trip | Write fixture bytecode, read it back in a fresh `Context`, rebind the 5 hosts, execute → 42 (pattern `tests/hostcall.c:307`). Proves the serialized trailer carries the §10 names. |
| 14 | Step-limit trap + cleanup | `ctx->step_limit = 1` with a handle left open → trap 70; embedder `close_all` afterwards leaves no slot occupied (`tests/hostcall.c:249` pattern, §4). |
| 15 | Host-failure trap (malformed call) | Direct call with wrong `arg_cells`/null `userdata` → host returns nonzero → VM traps 70 (`tests/hostcall.c:237` pattern). Tier 2 only; not reachable from compiled L. |

Build wiring: add a `build/hostfs-test` target beside `hostcall-test`
(`Makefile:108`) compiling `tests/hostfs.c` with `-DL_NO_MAIN` over the
Stage 0 sources, and run it from `make test`. Gates:
`make && make test && make sanitize` green, plus `make coverage` — the
100% Stage 0 C gate covers `bootstrap/stage0/` sources; the reference
host lives in `tests/` so it is black-box tested here, but if it ever
moves into `bootstrap/`, its branches (incl. -3 and flush-failure paths)
enter the coverage gate and must be covered by cases 8/11 above.

Explicitly not tested in v1 (deferred with their functions): `fs_read_all`
chunking, `fs_write_byte`, `fs_is_dir`, directory listing, `mkdir`/
`remove`/`rename`, truncate modes, generational handles (§9, §4).
