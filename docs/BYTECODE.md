# Bytecode and the VM

The compiler discovers reachable modules, orders them by dependency, and
resolves names and types before lowering to typed SSA register IR with
explicit local slots. The IR also carries nominal type tables, a string
pool and global initializers. The compiler verifies the IR before writing
bytecode; loaded bytecode is verified before execution.

## Artifact compatibility

IR and bytecode have separate versions: IR is 1.10, bytecode is 1.11. The
loader accepts only the exact bytecode version. 1.11 is breaking:
recompile all older artifacts from source, including 1.9 and scalar-only
1.8 programs. Version 1.8 added four stream opcodes to 1.7; 1.9 added
global array lengths and indexed global access without changing type or
opcode IDs; 1.10 added the serialized host table and `host.call` (37),
with IR unchanged at 1.9; 1.11 added task opcodes `task.spawn` (38),
`task.yield` (39) and `task.join` (40) and bumped IR to 1.10. The
[experimental Stage 1 compiler](../bootstrap/stage1/README.md#executable-slice)
emits the same 1.11 format, including `task.spawn`/`task.yield`/`task.join`
(38–40) when source uses `spawn`/`yield`/`join`. Syntax-driver ASTs and VM
traces are not serialized.

Artifacts contain no timestamps or absolute source paths. With the same
source dependency closure and package identities, relocation and root
registration order do not change output. This is not a hermetic build
guarantee. `l inspect` prints diagnostic IR, not a stable text format.

## Binary layout

See [`bytecode.c`](../bootstrap/stage0/bytecode.c) for the reader and writer
and [`l.h`](../bootstrap/stage0/l.h) for type and opcode IDs. Integers are
little-endian; signed 32-bit values use their two's-complement bit patterns.

The 32-byte header is `LBC\0`, two 16-bit version numbers (major, minor),
then six 32-bit values: function count, entry function index, global count,
struct count, enum count, string count. Tables follow in this order:

| Table | Entry |
| --- | --- |
| Structs | Name, field count, then pairs of field name and scalar type ID. |
| Enums | Name, member count, then pairs of member name and signed value. |
| Strings | Length and raw bytes, without padding or terminator. Zero length is valid. |
| Globals | Name, scalar or element type ID, initial value, and length. Length is zero for a scalar or 1–65,535 for an array. Array initializers must be zero; elements are not serialized. |
| Functions | Function metadata, slot types and lengths, register types, argument vector, switch entries and instructions. |
| Hosts (trailer) | Host count, then per host: name, result type ID, parameter count and parameter type IDs. See below. |

Names have a 32-bit length followed by name bytes. Counts, lengths and
type IDs are 32-bit. Type IDs: `void` 0, `int` 1, `bool` 2, struct `5+n`,
enum `261+n` (each with `n` from 0 to 255), `byte` 517 and `string` 518.
Frontend placeholder IDs 3 and 4 are not valid in artifacts. A string
initializer or string `const` operand `a` is a pool index.

After the functions, the writer appends a host trailer: `u32` host count,
then per host a name (`u32` length + bytes), result type `u32`, parameter
count `u32` and parameter type IDs (`u32` each). The trailer is always
present in 1.10 and later (the count may be zero); a file ending right after the
functions is truncated and rejected, as is any byte after the trailer.
The 32-byte header is unchanged.

### Selected instruction operands

| Instruction | Operands |
| --- | --- |
| `global.load` | `dst`: result register; `a`: global index. |
| `global.store` | `dst`: global index; `a`: value register. |
| `struct.make` | `dst`: result register; `a`: initializer vector offset; `b`: field count. |
| `field.load` | `dst`: result register; `a`: struct register; `b`: field index. |
| `field.store` | `dst`: initialized struct slot; `a`: value register; `b`: field index. |
| `switch` | `a`: selector register; `b`: case-table offset; `c`: entry count; `dst`: fallback PC. `L_NONE` as fallback traps on no match. |
| `byte.checked` (29), `byte.to_int` (30) | `dst`: result register; `a`: source register. |
| `string.length` (31), `string.index` (32) | `dst`: result register; `a`: string register; indexing also uses `b`: `int` index register. |
| `io.read_byte` (33) | `dst`: `int` result register. |
| `io.write_byte` (34), `io.write_string` (35), `io.write_error` (36) | `dst == L_NONE`; `a`: `byte` or `string` source register. |
| `host.call` (37) | `dst`: result register, or `L_NONE` for `void`; `a`: host index; `b`: argument vector offset; `c`: argument count. |
| `task.spawn` (38) | `dst`: `int` task-id register; `a`: callee function index; `b`: argument vector offset; `c`: argument count. |
| `task.yield` (39) | No operands. |
| `task.join` (40) | `dst`: result register, or `L_NONE` for `void`; `a`: task-id register; `b`: callee function index; `c` unused (0). |

Both global instructions use `c == 0` for scalar access (`b` ignored) or
`c == 1` for array access (`b` is the index register). Other modes are
invalid. `trap` stops execution with a VM trap. Intrinsic externs lower
to ordinary callable functions with fixed bodies. Host externs lower to
`host.call` against the serialized host table (names and signatures are
now serialized); the VM resolves them only against embedder bindings —
L programs have no dynamic symbol lookup or `dlsym` (the CLI's HTTP host
internally `dlopen`s `libssl` for TLS and its git host internally spawns
`git`; see CLI bindings below — both are host-internal and not exposed
to L).

## Verification and execution

The verifier checks type and control-flow consistency, unique register
definitions and dominance, slot initialization, array and switch metadata,
call signatures and returns. `host.call` is checked like `call` against
the serialized host signature: the host index must be in range, the
argument vector must match the declared parameters, a `void` result
requires `dst == L_NONE` and any other result requires an exactly typed
`dst`. The host table is limited to 256 hosts (`L_MAX_HOSTS`), at most
1,024 parameters per host, and value types only (`void` result aside).
Duplicate host names in one program are rejected by the verifier
("duplicate host function name"), for compiled programs and for loaded
bytecode alike.
Initialized, exactly typed globals don't initialize local storage. Array
access needs an initialized array and a dominating `int` index. The VM also checks each element access at
runtime, independent of any earlier `bounds_check`.

Nominal types keep their identities through storage, calls and returns.
Struct fields have exact types, and struct registers hold values, not
aliases into local storage. Enum constants, initializers and case values
must belong to their declared enum. Boolean and byte values must be in
range. String pool references must be valid; the loader owns the bytes.
Duplicate pool entries are valid, count toward the limits and compare by
content. Indexing strings and narrowing integers to bytes are checked at
runtime.

Arrays and struct fields occupy 32-bit cells, including `byte` values.
Strings use opaque pool-index or dynamic-encoded cells (the latter
for host-produced strings; see Host calls). No address or memory layout is
exposed to L. The VM allows 10 million instructions, call depth 256 per
task, at most 256 tasks per execution (including main), and
128 MiB of managed working memory per execution. Dynamic (host-produced)
strings per execution are further limited to 1,024 distinct entries of at
most 65,535 bytes each and 1 MiB of aggregate bytes (see Host calls).
These are bootstrap limits, not general language limits.

## Embedding

`execute_program(ctx, program)` uses standard streams.
`execute_program_io(ctx, program, input, output, error)` takes valid
caller-owned `FILE *` streams and does not close, rewind or clear them.
Supply a verified `Program` that stays live throughout execution, and
clean the execution context after traps. Static cells start fresh each run;
stream side effects stay external. Embedders set their own signal policy.
The CLI ignores `SIGPIPE` where available so broken pipes report I/O errors.

### Host calls

```c
void l_bind_host(Context *ctx, const char *name, HostFn fn, void *userdata);
void l_bind_host_typed(Context *ctx, const char *name, HostFn fn, void *userdata,
    Type result, const Type *params, uint32_t param_count);
```

Bind host functions by linked name (`pkg::module::name`) before execution;
`HostFn` is `int32_t (*)(HostCall *)`, returning 0 on success. `HostCall`
carries `program` (the `Program *`), `args` (flattened `int32_t` cells in
declaration order; structs occupy field-count cells), `arg_cells`,
`result` (`NULL` for `void`, otherwise width cells to fill),
`userdata`, and opaque `impl` (a VM context passed only back into the
`string_view`/`intern_string` helpers; never retain the `HostCall *`
itself after returning — it points at stack state). Tagged result cells
are `>= 2^31`: store them with `memcpy`, not assignment. Returning
nonzero traps the VM (70, "host function failed");
a host with no binding traps 70 "unbound host function".

Plain `l_bind_host` remains by name only and unchecked: it carries no
signature, and the bytecode's own host declaration is the marshalling
contract, so a plain-bound host must check `arg_cells` against the
flattened cell count it expects for its parameters before interpreting
`args`, and must resolve string cells via `string_view`/`copy_string`
(below) rather than treating a cell as an index or length.

`l_bind_host_typed` additionally records the expected result type and
parameter types (the `params` array is copied; the caller owns it only
for the call). At the start of every execution — in
`execute_program_observed`, before the entry function runs — each
program host with a typed binding is compared against the serialized
host table (result type, parameter count, and each parameter `Type`
exactly, so struct/enum IDs must be the program's own). A mismatch sets
status 70 and fails with `VM trap: host binding signature mismatch for
'<name>'` before `main` runs and before any host function is invoked in
that execution. Hosts with no binding or only a plain binding skip this
check (unbound still traps at the callsite; plain stays unchecked, above).
`args`,
`result` and `program` are valid only during the call: copy anything
needed and do not retain the pointers. Embedders may set
`ctx->step_limit` (0 = default 10M) before execution for long-lived
programs. Time inside a host function does not count
toward the step budget (like observer work), so callers must bound it.
VM traps `longjmp` through active frames, as elsewhere: a host function
must return normally (or nonzero) — it must not `longjmp` itself, and
must not let a trap unwind through C++ objects or similar cleanup.

String parameters and results are supported and occupy one cell each,
like other scalars (string struct fields likewise). A parameter cell
is a pool index for a pooled string, or a dynamic-encoded cell when a
string produced by an earlier host result is passed through. Resolve
such a cell only via
`call->string_view(call, cell, &bytes, &len)`: on success (return 0)
`bytes` and the explicit `len` give the string's bytes — length is
explicit, no terminator is assumed, and embedded NULs are legal. The
bytes are borrowed and valid only during the call; copy anything
needed beyond it rather than retaining the pointer. `string_view`
returns `-1` for an invalid cell and likewise when `bytes` or `length`
is `NULL` (checked before any dereference).

To keep bytes beyond the call, use the owned-copy helper instead:
`call->copy_string(call, cell, dst, cap)` resolves the same cell and
copies its bytes into caller storage `dst` (no terminator written),
returning the byte count copied, or `-1` for an invalid cell (including
a foreign-epoch dynamic cell), a `NULL` `dst`, or `cap` smaller than
the string length. `copy_string` allocates nothing and never traps.
The copy in `dst` is caller-owned and may be retained after the call —
unlike the borrowed `string_view` pointer — but the `HostCall`, the
cell, and `impl` remain valid only during the call, so the copy must
be made inside the host function. An empty string returns 0 provided
`dst` is non-`NULL`.

For a `string` result, copy bytes into VM-owned storage with
`call->intern_string(call, bytes, len)` and store the returned encoded
cell in `result[0]`. The bytes are copied at call time, so the host
owns them only for that call. Interning deduplicates by content: if
the execution already holds a dynamic string with the same length and
bytes, the existing cell is returned and no new slot or byte budget is
consumed. The VM resolves pool and dynamic strings uniformly
everywhere (length, index, equality and writes).

Interning performs no allocation. The dynamic-string table
(`L_MAX_STRINGS` entries) and a 1 MiB byte arena
(`L_MAX_STRING_BYTES`) are preallocated once per execution, at
execution start, and freed on successful completion (after a trap they
stay charged to the `Context` until `cleanup()`, per the embedding
contract above). `host_intern` only scans for a duplicate, then copies
into the next arena slice, so it can never fail by longjmping through
the host frame (F6): every failure is the `UINT32_MAX` sentinel below.
VM-owned allocations at execution start (arena, table, globals) can
still fail with `longjmp` from the VM frame — never from inside a host
call.

Dynamic cells are encoded as `tag|epoch<<23|index`: bit 31 is the
tag, bits 30..23 are an 8-bit execution epoch, and bits 22..0 are the
dynamic-table index. The epoch is incremented on the `Context` at the
start of each execution (wrapping 255→1), so a dynamic cell is valid
only within the execution that produced it; a retained cell from
another execution has a foreign epoch and is invalid — `string_view`
returns `-1` for it and VM string operations trap (70) on it — even
if its index happens to be in range in the current execution.

`intern_string` never traps or longjmps; it returns `UINT32_MAX` when
`len > 65535`, when the
execution already holds 1,024 distinct dynamic strings, when the new
bytes would take the execution's aggregate dynamic-string bytes over
1 MiB (`L_MAX_STRING_BYTES`, dedup hits exempt above), or when
`len > 0` and `bytes` is `NULL` (`NULL` with `len == 0` is a valid
empty string). Treat the sentinel as failure (e.g. return nonzero)
rather than storing the cell as a result.

Result cells are type-checked before the VM copies them into the
destination register(s): the VM walks the declared result type —
recursing into struct fields — and traps (70) unless `bool` cells are
0..1, `byte` cells are 0..255, `enum` cells are declared members of
their enum, and `string` cells resolve (pool index in range, or a
dynamic cell with the current epoch and an in-range index). Result
cells are poison-filled with `-1` before the host runs, so a host
that leaves a typed (`bool`/`byte`/`enum`/`string`) result unfilled
traps at the callsite instead of silently aliasing a zero/pool cell
(the one typed exception is an enum declaring `-1` as a member,
where the poison itself validates). `int` cells admit every 32-bit
value including the `-1` poison, so
an unfilled `int` result is indistinguishable from a filled one —
hosts must fill every result cell they declare.

Invalid cells: `string_view` returns `-1` for a cell that is neither
a valid pool index nor a valid dynamic string (including a
foreign-epoch dynamic cell) and for `NULL` out-pointers;
`copy_string` returns `-1` for an invalid cell, a `NULL` destination,
or a too-small `cap`. VM string operations
(length, index, equality, write) on a bogus cell trap (70) instead of
resolving it.

### CLI bindings (`l run`)

For `l run` only — source `l` (core) mode and `bytecode` mode alike,
after the mode gate — the CLI binds twenty-five hosts, all typed
(`l_bind_host_typed` via `l_bind_cli_fs`/`l_bind_cli_env`/`l_bind_cli_hash`/
`l_bind_cli_http`/`l_bind_cli_strings`/`l_bind_cli_git` in `main.c`:
`std.fs` ×13, `std.env` ×3, `std.hash` ×4, `std.http` ×1,
`std.strings` ×1, `std.git` ×3 — 25 total), so a
bytecode trailer disagreeing with a CLI shape traps
70 (`host binding signature mismatch`) before the entry function runs.
`check`/`compile`/`inspect` and `l eval` bind nothing; reserved modes
are gated (65) and never reach execution. Any other host extern still
traps (70, "unbound host function"). Link names are
`stdlib::std::<module>::<name>`; signatures (`stdlib/fs.l`,
`stdlib/env.l`, `stdlib/hash.l`, `stdlib/http.l`, `stdlib/strings.l`,
`stdlib/git.l`):

| Module | Host | Signature | Result / errors |
| --- | --- | --- | --- |
| `std.fs` | `fs_open` | `int(string)` | handle ≥ 1 (16 slots), `-1` on failure |
| `std.fs` | `fs_read_byte` | `int(int)` | byte 0..255; `-1` EOF (CLI also maps read error to `-1`), `-2` invalid handle |
| `std.fs` | `fs_write_string` | `int(int, string)` | `0` ok (flushed per call), `-1` error, `-2` invalid handle |
| `std.fs` | `fs_close` | `int(int)` | `0` ok, `-2` invalid handle |
| `std.fs` | `fs_exists` | `int(string)` | `1`/`0` |
| `std.fs` | `fs_mkdir` | `int(string)` | `0` ok (one directory, mode 0755, no parents), `-1` failure |
| `std.fs` | `fs_is_dir` | `int(string)` | `1`/`0` |
| `std.fs` | `fs_list` | `string(string, int)` | index-th entry name, sorted, `.`/`..` excluded (at most 256 retained); `""` when out of range or the directory cannot be opened |
| `std.fs` | `fs_join` | `string(string, string)` | paths joined with a single `/` (empty first part yields the second); `""` when the result would exceed 2047 bytes |
| `std.fs` | `fs_open_write` | `int(string)` | handle ≥ 1 (same 16 slots as `fs_open`), `-1` on failure; opens `w+b`: created if missing, truncated to zero length if present, readable and writable |
| `std.fs` | `fs_realpath` | `string(string)` | canonical absolute path (symlinks resolved, `.`/`..` collapsed, via `realpath`); `""` when it cannot be resolved (missing path, `realpath` failure, or overlong/NUL path) |
| `std.fs` | `fs_rename` | `int(string, string)` | `0` ok, `-1` error; `rename(from, to)` — atomically replaces `to` with `from` on the same filesystem |
| `std.fs` | `fs_read_at` | `string(string, int, int)` | up to `count` bytes at `offset` as a string (capped at 65535 bytes; fewer at EOF); `""` on failure (overlong/NUL path, negative offset/count, or open failure) |
| `std.env` | `env_argc` | `int()` | `1 +` tail-arg count (below) |
| `std.env` | `env_arg` | `string(int)` | `0` = input path as given on the command line, `1..` = tail args in order, else `""` |
| `std.env` | `env_getenv` | `string(string)` | `getenv(name)` value; `""` when unset (also `""` for an overlong/NUL name, ≥ 256 bytes) |
| `std.hash` | `hash_new` | `int()` | SHA-256 handle ≥ 1 (16 slots), `-1` when none free |
| `std.hash` | `hash_update` | `int(int, string)` | `0` ok, `-1` invalid handle |
| `std.hash` | `hash_final` | `string(int)` | 64-char lowercase hex digest, frees the handle; `""` invalid handle |
| `std.hash` | `hash_file` | `string(string)` | 64-char lowercase hex SHA-256 of the file's contents (streamed); `""` on failure (missing/unreadable/read error, or overlong/NUL path) |
| `std.http` | `http_get_file` | `int(string, string)` | `0` ok; `-1` transport/write failure; `-2` malformed URL or response, non-200, missing `Content-Length`, or plain `http://` to a non-local host (see HTTP policy below); `-3` body over 16 MiB; `-4` TLS unavailable for `https://` (see HTTP semantics below) |
| `std.git` | `git_fetch` | `int(string, string, string)` | `0` ok: a bare repo exists at `dest` holding exactly the pinned rev at `refs/lpkg/pinned`, pin verified; `-1` on any failure (invalid path cells/rev, rejected URL, or any git step failing — see Git hosts below) |
| `std.git` | `git_materialize` | `int(string, string, string)` | `0` ok: the pinned tree from `bare` was prevalidated (`ls-tree`, below) and checked out into `dest`; `-1` on any failure (invalid rev, prevalidation failure, or any git step failing) |
| `std.git` | `git_verify` | `int(string, string)` | `1` when `refs/lpkg/pinned^{commit}` in `bare` equals `rev`, else `0` (including an invalid `rev`/path) |
| `std.strings` | `str_slice` | `string(string, int, int)` | bytes `[start, start+length)` of the first string as a new string; `""` when the range is out of bounds (negative start/length, or past the end) |

Filesystem paths longer than the CLI's 1024-byte buffer or containing
an embedded NUL yield each host's failure value above.

HTTP semantics (`http_get_file`): a minimal HTTP/1.1 `GET` to an
`http://` or `https://` URL (default ports 80/443), written to the
destination path. Only `Content-Length` responses are accepted —
chunked or lengthless bodies are `-2` — and redirects are not followed
(any non-200 status, including `3xx`, is `-2`). A declared body over
16 MiB is `-3`, rejected from the headers before the destination file
is opened; the destination is created/truncated only after the headers
validate, but a mid-body transport/write failure is `-1` and the host
unlinks the destination (the registry client downloads to
`.lpkg/cache/.tmp-bundle` and verifies it with `hash_file` before
use — see
[REGISTRY.md](REGISTRY.md)).

HTTP policy: plain `http://` is allowed only for local hosts —
loopback (`127.*`, `::1`, `localhost`/`*.localhost`), RFC1918
(`10.*`, `172.16.*`–`172.31.*`, `192.168.*`) and `*.local` hosts
(`cli_is_local_host` in `main.c`, checked syntactically by
prefix/suffix on the URL host — the name is not resolved for the
check). Plain `http://` to any other host is `-2` before connecting;
`https://` is required otherwise (there is no plaintext downgrade).

Connect limitation: name resolution tries only the **first** address
returned by `getaddrinfo` (`cli_connect` in `main.c`); if that socket
or `connect` fails the call is `-1`, with no fallback to later
addresses (no happy-eyeballs).

IPv6 URLs: bracketed literals are accepted (`http://[::1]/…`,
`http://[::1]:8080/…`, likewise `https://`); the brackets are stripped
into the internal host (so resolution, the local-host check, SNI and
hostname verification see the bare address, and `::1` counts as
loopback above). A malformed bracket, empty literal or bad port is
`-2`. Non-loopback IPv6 over plain `http://` still fails the policy
`-2` above.

TLS: plain sockets serve (local) `http://`; `https://` uses a `libssl`
loaded once via `dlopen` (no link-time dependency and no symbol lookup
exposed to L): `L_TLS_LIB` overrides the library path (when set,
exactly that path is tried), otherwise `libssl.so.3`, `libssl.so.60`
and two Nix store fallbacks are tried, and all thirteen required
symbols must resolve or the call returns `-4` before connecting.
There is no `L_NO_TLS` environment switch in `main.c`. On `https://`
the host enables peer verification (`SSL_set_verify` with
`SSL_VERIFY_PEER` semantics plus `SSL_CTX_set_default_verify_paths`),
sets the expected hostname with `SSL_set1_host`, and sends SNI via
`SSL_ctrl(ssl, 55, 0, host)` — `SSL_CTRL_SET_TLSEXT_HOSTNAME`, the
`SSL_set_tlsext_host_name` equivalent (`main.c`).

Git hosts (`std.git`, `stdlib/git.l`): targeted `git` spawns for pinned
dependencies — no shell anywhere; each step is an argv array run host-side
via `execvp("git", …)` (`cli_run_git` in `main.c`). The child's stdout is
captured into a 1 MiB buffer (overflow kills the child and fails the
step), its stderr goes to `/dev/null`, and a nonzero/signalled git exit
is a failure. Signatures are in the table above; `git_fetch` and
`git_materialize` report `0`/`-1` in their result cell, `git_verify`
reports `1`/`0`. All three also fail (`-1`, resp. `0`) on an invalid rev
or an overlong/NUL path argument.

- **Rev and URL policy.** A rev must be exactly 40 lowercase hex digits
  (`cli_git_rev_valid`) — a full commit, never a branch, tag or
  abbreviation. `git_fetch` additionally requires a public `https://`
  URL (`cli_git_url_public`): the URL must parse as `https`, the
  authority must contain no `@` (no embedded credentials), and the host
  must not be local — `cli_is_local_host` rejects, syntactically,
  `localhost`/`*.localhost`, `*.local`, `::1`, `127.*`, `10.*`,
  `192.168.*` and `172.16.*`–`172.31.*`. The check is syntactic only:
  the name is not resolved or pinned for it, so DNS rebinding to a
  private address remains a residual risk (as with the Node adapter).
- **`git_fetch(url, rev, dest)`** runs `git init --bare --template=
  dest`, then `git fetch --depth=1 --no-tags --no-auto-maintenance
  --no-recurse-submodules -- url rev:refs/lpkg/pinned`, then verifies
  the pin (below). Any step failing leaves `dest` as-is (possibly a
  partial bare repo; there is no delete host).
- **`git_verify(bare, rev)`** runs `git rev-parse
  refs/lpkg/pinned^{commit}` in `bare` and returns `1` only when that
  succeeds and prints exactly `rev` (40 hex digits plus a newline).
- **`git_materialize(bare, rev, dest)`** first prevalidates the whole
  tree from `git ls-tree -r -z -l rev` in `bare` (`cli_git_materialize`):
  every record must be a `100644`/`100755` `blob` with a DECIMAL size of
  at most 65535 bytes; at most 1024 entries and 4 MiB total; every path
  non-empty, not leading with `/`, with no empty, `.` or `..` component,
  no `.git` component and no `\`; and a root `lpkg.l` must be present.
  Only then does it check the tree out: `git init dest`, a depth-1
  `--no-tags --no-recurse-submodules` fetch of
  `rev:refs/lpkg/pinned` from the local `bare`, `git read-tree rev`,
  and `git checkout-index -a -f`. A failure in those later steps can
  leave a partial checkout in `dest`.
- **Timeout.** Each individual git step runs under an `alarm()` bound by
  **`L_GIT_TIMEOUT_SEC`** (`cli_git_timeout`): unset, with no leading
  digits, `<= 0` or `> 3600` all fall back to the default of **120
  seconds** (accepted range is 1–3600).
  The `SIGALRM` handler has no `SA_RESTART`, so a blocked read wakes
  with `EINTR`, the child is killed, and the step fails.
- **Scrubbed child environment.** The child runs with `clearenv()`
  followed only by: `PATH` (inherited, or `/usr/bin:/bin` when unset),
  `HOME` (when set), `GIT_ALLOW_PROTOCOL` for the step (`https` for
  remote fetches and local repo operations; `file` for materialize's
  fetch from the local bare repo), `GIT_TERMINAL_PROMPT=0`,
  `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and
  `GIT_CONFIG_SYSTEM=/dev/null`. One deliberate exception, documented
  honestly as a **test hook**: up to 64 environment variables whose
  names start with `FAKEGIT_` are preserved through the scrub, so test
  fixtures can configure a fake `git` (resolved via the preserved
  `PATH`). Nothing else from the parent environment reaches the child.

Tail args: tokens after the first `--` in
`l run FILE [--manifest PACKAGE.json] -- tail...` (or the `.lbc` form)
are the program's arguments, taken verbatim — option parsing stops, so
tail tokens may start with `-`. `env_argc()` is `1 +` the tail count
(1 with no `--`), `env_arg(0)` is the input `FILE` token, and
`env_arg(i)` for `i ≥ 1` is the `i`-th tail arg. At most 64 tail args
are accepted; a 65th exits with usage (64) before the input is read.

### VM execution observation

```c
int32_t execute_program_observed(Context *ctx, const Program *program,
    FILE *input, FILE *output, FILE *error, VmObserver observer, void *data);
```

`VmObserver` is `void (*)(void *, VmEvent)`. The observer receives `data`
unchanged and `VmEvent` by value. A null observer disables callbacks;
the other execution entry points run without an observer.

An event carries `kind`, `function`, `pc` and `arm`. The function and PC
index `program->functions[function].code[pc]` to locate the instruction
and its source position.

- `VM_INSTRUCTION` fires before an opcode executes, with `arm == L_NONE`.
  This includes instructions that trap, but not instructions rejected by
  the step limit or callee instructions rejected by the depth limit.
- `VM_BRANCH` fires before `branch` or `switch` transfers or traps. Its PC
  is the selector instruction. `branch` uses arm 0 for true and 1 for false.
  `switch` uses arms 0 through `count - 1` relative to the case vector and
  `count` for fallback, even when it traps or the table is empty. Arms with
  the same destination remain distinct.

Call instructions precede callee events; returns precede resumed caller
events. There is no task-switch event: `task.spawn`, `task.yield` and
`task.join` are ordinary `VM_INSTRUCTION` events interleaved in scheduler
(FIFO) order, with no task attribution (`VmEvent` carries no task id; two
tasks on the same function are indistinguishable in the trace). A blocking
`task.join` is fetched again when the joiner resumes, so it fires
`VM_INSTRUCTION` twice for the same PC and charges two steps. The step
budget is shared across tasks; the depth limit applies per task.
Observer work does not count toward VM steps. Callers must bound
its host time and memory. Callbacks must return normally and must not
mutate the program, context or streams, or reenter the same execution.
Observation adds no trace buffer, CLI mode or bytecode fields.
