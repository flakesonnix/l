# Adversarial review: `std.http` / TLS / `hash_file` / `env_getenv` (`bootstrap/stage0/main.c`)

Scope: uncommitted diff vs HEAD — `git diff HEAD -- bootstrap/stage0/main.c`
(new regions `main.c:387-658`, bindings `:681-683,:704-718`, bind site `:840`),
`stdlib/http.l`, `stdlib/env.l`, `stdlib/hash.l`, plus the concurrent
`tests/run.sh:521-573` error-path tests. Read-only review; no code changed.

Method: line-by-line read of `cli_plain_read/write`, `cli_tls_load`,
`cli_tls_read/write_io`, `cli_parse_url`, `cli_connect`, `cli_find_ci`,
`cli_http_get_file`, `cli_env_getenv`, `cli_hash_file`, `cli_path`; small
standalone probes (in `/tmp`, not the tree) replicating `cli_find_ci` +
`strtoll`/`sscanf` behaviour, `getaddrinfo` edge cases, `getenv("A=B")`,
and OpenSSL 3.6.3 `SSL_set_fd` ownership / default verify mode /
`SSL_new(NULL)`; `cc -fsyntax-only` clean on current `main.c`.

## Verdict summary

| # | Finding | Severity | Where |
|---|---------|----------|-------|
| 1 | Request `snprintf` truncation is not checked: `reqlen` (would-be length) is sent verbatim, over-reading the 2300-byte stack buffer | **High (memory safety)** | `main.c:562-565` vs caps `:490,:502` |
| 2 | No CRLF/control/space validation in URL host/path/port → request-line / header injection (request smuggling) via path; L strings *can* contain `\r\n` | **High** | `main.c:474-505,563-564`; `lexer.c:46-49,51-54` |
| 3 | HTTPS authenticates nobody: no verify paths, no `SSL_VERIFY_PEER`, no hostname check, no SNI | **High** | `main.c:554-556` |
| 4 | Response framing is substring-based: fake/duplicate `Content-Length`, `Transfer-Encoding` ignored if CL present → response-splitting / cache-poisoning class ambiguity | **Medium–High** | `main.c:522-531,581-585` |
| 5 | `Content-Length` parse accepts garbage as `0` (empty-file success), `+5junk`, and values folded onto the next line; docs claim invalid → `-2` | **Medium** | `main.c:583-585` |
| 6 | Authority grammar is ad-hoc: last-colon wins, empty host and non-numeric/wrapping ports accepted, `@` userinfo and `#`/`?` not handled, IPv6 broken, `Host:` omits port | **Medium (correctness) / Low (security)** | `main.c:483-503,563-564` |
| 7 | No connect/read/write timeout anywhere: a stalling server (or byte-at-a-time drip) hangs the host call forever | **Medium (availability)** | `main.c:506-521,571-577,396-408` |
| 8 | `L_TLS_LIB` + bare-name `dlopen` search: any env-controlled library path is code execution; trust assumption undocumented | **Medium (conditional)** | `main.c:431-443` |
| 9 | Destination is truncated in place; mid-body failures leave a partial file (acknowledged for the registry temp-bundle use, still a generic-API footgun) | **Low** | `main.c:586-601` |
| 10 | `cli_connect`: `socket()` failure falls through to `connect(-1)`/`close(-1)` (harmless EBADF, but pointless) | **Low** | `main.c:513-517` |
| 11 | Status line via `sscanf("HTTP/%*s %d")`: any version token, `200junk`, and overflowing status digits accepted (glibc wraps `4294967496` → `200`) | **Low** | `main.c:580` |
| 12 | `cli_find_ci` `(c\|32)` equality collides `\r`↔`-` and `0x1A`↔`:`; signed-char behaviour for bytes ≥ 0x80 | **Low** (subsumed by #4 fix) | `main.c:527` |
| 13 | Plain `send()` relies on `l_main`'s SIGPIPE ignore; `EINTR` never retried; header NUL/control bytes truncate C-string scans | **Low** | `main.c:403,571-581,770-773` |
| 14 | `env_getenv`: unchecked `intern_string` on >64 KiB values traps 70 instead of `""`; `=` in name has glibc `getenv` quirks | **Low** | `main.c:617-620` |
| 15 | `hash_file` ignores `fclose` failure; `cli_path`/`cli_http_get_file` `memcpy(...,NULL,0)` on failed `string_view` | **Info/Low** | `main.c:644,84,539` |

Checked and **not** problems (hypotheses from the brief that do not hold):
urllen cap-vs-`memchr` order is correct (§"Verified sound"); there is **no**
`SSL_CTX` leak when `SSL_new` fails and no fd leak on any `goto done` path;
`SSL_free` does not close the fd, so the trailing `close(fd)` is required,
not a double-close (OpenSSL 3.6.3 probe).

## 1. Request construction over-reads the stack buffer — High

`request[2300]` at `main.c:562`, but the two independent caps bound the
formatted length higher:

- host: `< 256` chars (`main.c:490`) → max 255
- path: `< 2048` chars (`main.c:502`) → max 2047
- template `GET %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n`
  contributes 44 fixed chars

Max `reqlen` = 44 + 2047 + 255 = **2346 > 2300**. `snprintf` returns the
would-be length, and `main.c:565` sends `(uint32_t)reqlen` bytes unchecked:
for `path+host > 2256` the client transmits up to 46 bytes past the end of
the stack array (stack-adjacent data to the server, malformed unterminated
request, ASan stack-buffer-overflow on read). Trigger is mundane: a long
registry URL path plus a long hostname. (Verified arithmetic; template
counted from the literal at `:564`.)

Fix (either suffices, prefer both):
```c
if (reqlen < 0 || (size_t)reqlen >= sizeof(request)) goto done; /* -2 */
```
and/or size the buffer for the caps (`2300` → `2600` covers 2346+NUL).
Only send `reqlen` after proving it fit.

## 2. CRLF / header injection via URL path (and latent host vector) — High

L strings **can** contain CR/LF: the lexer maps `\n`/`\r` escapes
(`bootstrap/stage0/lexer.c:46-47`), `\0` (`:49`) and `\xHH` (`:51-54`)
into string bytes, bytecode pool strings are arbitrary bytes, and argv-fed
strings (`env_arg`, `tests/run.sh:566` passes the URL this way) can carry
raw CRLF. `cli_http_get_file` rejects only embedded NUL in the URL
(`main.c:541`); `cli_parse_url` (`:474-505`) validates **nothing** about
character classes — spaces, tabs, CR, LF, other controls, DEL and
bytes ≥ 0x80 all pass into `url.host` / `url.path`, which are interpolated
raw into the request at `:563-564`.

- **Path vector (live):** path is never resolved, so
  `"http://127.0.0.1/p\r\n\r\nGET /admin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"`
  connects normally, then sends a first request with empty headers plus a
  fully smuggled second request line. Any string containing
  space/CR/LF breaks the request-line grammar (`GET /a b HTTP/1.1`).
  Behind a proxy or on a server that pipelines, this is classic request
  smuggling / response-queue poisoning; at minimum it reaches endpoints
  and methods the host claims not to offer (arbitrary request line +
  headers + body after the injected blank line).
- **Host/port vectors (latent):** CRLF in host or port currently dies in
  `getaddrinfo` ("Name or service not known" — probed) before any request
  is sent. That is resolver-luck, not validation: the fix must reject
  before DNS, not rely on it staying unresolvable.

Note the capability context: `http_get_file` is already an SSRF-shaped
primitive (any host, incl. loopback/link-local, no allowlist) granted to
`l run` programs, and the registry installer builds URLs from
project-controlled `registry.lnix` values (`docs/REGISTRY.md:170-176`).
CRLF injection widens that from "GET a URL the operator's program chose"
to "send an arbitrary crafted HTTP request" — squarely in scope to fix
even where SSRF-by-design is accepted.

Fix: validate the whole URL byte class before parsing, e.g. after the NUL
check reject any byte `<= 0x20` or `== 0x7f`; then in `cli_parse_url`
whitelist: host `[A-Za-z0-9.-]` (plus proper `[IPv6]` handling or explicit
`[` rejection — §6), port digits only (§6), path from a pinned visible-ASCII
set excluding `#` (fragment must be rejected or stripped, never sent).
Reject with `-2`, before `cli_tls_load`/`cli_connect`.

## 3. TLS provides encryption without authentication — High

`main.c:554-556` does `SSL_CTX_new(TLS_client_method())` → `SSL_new` →
`SSL_set_fd` → `SSL_connect`, and nothing else:

- No `SSL_CTX_set_default_verify_paths`, no
  `SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, …)`. Probed on OpenSSL 3.6.3:
  a fresh `SSL_CTX_new(TLS_client_method())` has verify mode **0
  (`SSL_VERIFY_NONE`)** — any certificate, including self-signed, is accepted.
- No hostname verification (`SSL_set1_host` / X509_VERIFY_PARAM) and no
  SNI (`SSL_set_tlsext_host_name`): a MITM (or wrong-vhost cert) is
  indistinguishable from the real registry.

Impact calibration: `docs/REGISTRY.md:180-189` leans on pinned `sha256`
for bundle integrity. That protects a bundle only if the *metadata*
carrying the hash is trusted; metadata is fetched over this same
unverified channel, so a MITM can serve attacker metadata + attacker
bundle with matching hashes. So "https preferred whenever libssl is
present" (`REGISTRY.md:188`) currently buys confidentiality against
passive observers only.

Fix: extend the symbol table (the all-symbols gate at `:453-457` makes
this safe — list grows from 9, keep the count check in sync) with
`SSL_CTX_set_default_verify_paths`, `SSL_CTX_set_verify`, `SSL_set1_host`
(or param API), `SSL_set_tlsext_host_name`, and
`SSL_CTX_set_min_proto_version` (pin ≥ TLS 1.2); check each call's return;
check `cli_tls_method_fn()` and `ssl_ctx` for NULL before `SSL_new`
(probed harmless on 3.6.3 — `SSL_new(NULL)` returns NULL — but don't rely
on it). Consider also clearing the OpenSSL error queue per call for
in-process embedders.

## 4. Response framing: substring `Content-Length` search — Medium–High

`cli_find_ci(headers, "content-length:")` (`main.c:581`) returns the first
case-insensitive substring match **anywhere** in the header block, and
`cli_find_ci` itself (`:522-531`) is a plain substring scan. Probed
consequences (replica harness):

- `X-Check: content-length: 5` before the real header → length **5** taken.
- `X-Content-Length: 7` (needle is a suffix of a longer field name) → **7**.
- Status-line reason phrase `HTTP/1.1 200 content-length: 3` → **3**,
  before the real header is ever considered.
- Duplicate real `Content-Length` headers: first wins, second never
  checked — the classic CL.CL ambiguity; a proxy using the second/last
  value disagrees with this client on body boundaries (response
  splitting between cache/client).
- `Transfer-Encoding: chunked` alongside a CL is ignored; the client then
  stores `length` raw bytes of chunk-framed data and reports success,
  while an intermediary applying TE sees different boundaries.
- Bare-LF inside the header block is stored unchecked; only the final
  `\r\n\r\n` is recognised (`:576`), so `Bad\nContent-Length: 5` is one
  "line" here but two lines to a lenient intermediary.

Separately, an embedded NUL in the header block truncates every later
C-string scan (`sscanf`, `cli_find_ci`, `strtoll` all stop at the first
NUL, `headers[hlen]='\0'` at `:578` notwithstanding) — a server can hide
the real CL behind a NUL and get `-2`, or hide a fake one. Remote-server
input must be treated as hostile even though the client is "only" writing
a file: framing disagreement is exactly what poisons shared caches.

Fix: parse the header block line-by-line. Require line starts (after the
status line) with the exact field name + `:` (case-insensitive via proper
`tolower((unsigned char))`); collect **exactly one** CL (a second CL →
`-2`); reject any `Transfer-Encoding` header; reject NUL/control bytes
other than HTAB/CR/LF and bare CR/LF not part of CRLF during accumulation
(`:571-577`). Keep the 8191-byte cap.

## 5. `Content-Length` value parse is `strtoll` with no validation — Medium

`main.c:583`: `strtoll(cl + 15, NULL, 10)` — no endptr, no errno, no digit
requirement. Probed outcomes:

| Header tail | Result today |
|---|---|
| `abc` / *(empty)* | `0` → **success, empty file written** (loop at `:591` never runs) |
| `+5junk` | `5` (trailing junk ignored) |
| `\r\n 42` (value folded to next line) | `42` (`strtoll` skips `\r\n` as whitespace) |
| `-5` | `-5` → correctly `-2` (`:584`) |
| `99999999999999999999999` | `LLONG_MAX`, `ERANGE` ignored → `> cap` → `-3` (safe outcome, wrong reason) |
| ` 5 ` | `5` (fine) |

So `docs/REGISTRY.md:121` / `docs/BYTECODE.md:299` ("missing/**invalid**
Content-Length → `-2`") is not what the code does for non-numeric values:
they become a successful 0-byte download. Note overflow is *not* a bypass
here — clamped `LLONG_MAX` still trips the cap check at `:585`, and
negative overflow yields `LLONG_MIN < 0` — but the parse must not depend
on that accident.

Fix: strict line-local parse — after the colon skip only SP/HTAB, require
≥1 digit, accumulate with early `> CLI_HTTP_MAX_BODY` exit (keeps `-3`
semantics for huge values), then require end-of-line (optional SP/HTAB
then CRLF). No sign, no cross-line consumption. `0` remains valid (empty
body, success) only when spelled as digits.

## 6. URL authority grammar — Medium/Low

`cli_parse_url` (`main.c:474-505`) issues, beyond §2:

- **Last colon wins** (`:487-488`): `a:b:c` → host `a:b`, port `c`.
  IPv6 literals are broken either way — `[::1]:8080` yields host `[::1]`
  (probed: `getaddrinfo("[::1]")` fails) and `[::1]` without a port is
  misparsed as host `[:"`… port `1]`. Plain `::1` resolves but parses as
  host `:` port `:1`… i.e. also wrong. Either implement bracketed-literal
  parsing (and send brackets in `Host:`) or reject `[` explicitly `-2`;
  document IPv6 as unsupported rather than silently mangling it.
- **Empty host accepted:** `http://:80/x` — `hend != p` passes (`:485`),
  host copies 0 bytes. Probed `getaddrinfo("", "80")` fails on glibc, so
  today this is a misleading `-1` instead of `-2`, not a connection to
  localhost. Reject `(host_end - p) == 0` (and symmetrically a colon
  making `host_end == p`).
- **Port is a service string, not a number:** `host:http` connects to
  port 80 via service lookup (probed), and `host:9999999` (7 digits fits
  the 8-byte buffer) **wraps to port 38527** in `getaddrinfo` (probed:
  9999999 mod 65536). Non-numeric or >65535 ports must be `-2` at parse
  time: digits only, `1 ≤ port ≤ 65535`, store canonicalised.
- **Userinfo not rejected:** `user:pass@host` lands entirely in the
  host/port strings. Today DNS failure saves it (probed
  `user:pass@127.0.0.1` does not resolve), and the `@`-in-`Host:` spoof
  (`good@evil`) likewise fails resolution rather than connecting to
  `evil` — verified benign-by-accident, but reject `@` in the authority
  outright; credentials must never reach the `Host:` header.
- **`?`/`#` before first `/`** are swallowed into the authority
  (`http://host?q` → host `host?q`, fails DNS) and a `#fragment` in the
  path is sent to the server verbatim. Treat `?` as starting the
  (path-less) query part or reject; reject/strip `#`.
- **`Host:` omits the port** (`:564`): legal for default ports, wrong for
  `host:8443` vhost routing. Append `:port` when non-default (and keep
  brackets for IPv6 if supported).

Defaults: scheme match is exact lowercase (`:476-482`) — strict, fine.
`http://host` (no slash) → path `/` correct (`:501`).

## 7. No timeouts — a stalling peer hangs forever — Medium

`cli_connect` uses blocking `connect` (`:514`), plain reads/writes are
blocking `recv`/`send` (`:396-408`), TLS reads/writes block likewise, and
the header loop reads **one byte per call** (`:573`) with no deadline.
A server that accepts and then drips a byte every minute (or never
answers `getaddrinfo`) wedges the `l run` process indefinitely; there is
no way for the embedding program to interrupt a host call. For an
installer fetching from attacker-chosen registries this is a trivial
hang-DoS.

Fix: `SO_SNDTIMEO`/`SO_RCVTIMEO` (e.g. 10 s) on the connected socket plus
a non-blocking connect with `poll` deadline; ideally one overall deadline
threaded through header+body reads. If timeouts make the socket
non-blocking internally, TLS `SSL_ERROR_WANT_READ/WRITE` must be retried
(`cli_tls_read_io`/`write_io` at `:460-472` don't distinguish today).

## 8. TLS library trust (`dlopen` / `L_TLS_LIB`) — Medium, conditional

`cli_tls_load` (`main.c:427-459`):

- `L_TLS_LIB` env override (`:433`) is tried **exclusively** and may be
  any path — including relative. Whoever controls the process environment
  (CI wrapper, CGI-ish launcher, a future embedding that forwards request
  env) gets arbitrary code execution via a crafted `.so` constructor,
  before any VM limits apply. The L program itself cannot setenv (no such
  host), so this is an operator-trust boundary — but neither `stdlib/http.l`
  nor `docs/REGISTRY.md:151-154` states "trusted-only". For tests a stub
  `libssl` via this variable is clearly the intended seam; keep it, but
  document the boundary and consider requiring an absolute path.
- Without the override, bare `libssl.so.3`/`libssl.so.60` are tried
  **before** the absolute Nix paths (`:431-432,442`): bare names go
  through `LD_LIBRARY_PATH`/loader cache. System dirs are trusted on
  glibc defaults, yet ordering the absolute fallbacks first removes a
  whole hijack class for free.
- Sound parts: `RTLD_NOW` (all symbols resolved up front), all-nine gate
  (`:453-457`; precedence verified — sum of bools `== 9`), partial symbol
  sets are never called because every https call re-checks `cli_tls_ok`
  via `:545`, load-once caching (`cli_tls_tried`) is fine single-threaded.
  Caveats: the `void*`→fn-pointer `memcpy` idiom (`:444-452`) is the
  customary POSIX pattern and safe on this platform; the handle is
  deliberately never `dlclose`d (process-lifetime leak, acceptable);
  the static `tried/ok/ptr` state is a data race if an embedder ever
  calls hosts concurrently — same assumption as `cli_files`/`cli_hashes`,
  worth one line in the header comment.
- Symbol *trust* proper: a library that exports the nine names with wrong
  signatures is indistinguishable from a hostile one — moot, since loading
  it already ran its constructors. The actionable gap is §3 (missing
  verification symbols), not the mechanism.

## 9. Partial-file semantics / tmpfile interplay — Low

The host uses **no** `tmpfile()` (the only `tmpfile` in `main.c` is the
eval input at `:736`, unrelated). `fopen(path,"w+b")` at `:586` happens
only after status+CL+cap validate — so `-2`/`-3` header failures never
truncate the destination (docs accurate there) — but any mid-body failure
(short read `:594`, `fwrite` failure `:596`, `fclose` failure `:600`)
leaves the truncated/partial file in place with result `-1`. For the
registry flow this is documented and mitigated (temp bundle + `hash_file`
check before extraction, `docs/REGISTRY.md:132-143`), and the `FILE*` is
always closed (`fclose` unconditional at `:600` — no leak). For the
generic `stdlib/http.l` API a caller can mistake a partial file for a
complete download whenever it doesn't hash/expect-length-check.

Fix if the API is meant to be safe standalone: download to a
`mkstemp`-created sibling (`path` + `.tmpXXXXXX` — `tmpfile()` itself
can't be renamed), `rename` on success, `unlink` on failure. Note
`fopen("w+b")` also follows symlinks at `path` (same as `cli_fs_open_write`,
accepted capability-wide) and that an open `std.fs` handle on the same path
keeps its own offset across the truncation — caller-visible corruption,
not a host bug.

## 10. `cli_connect` fd handling — Low

```c
fd = socket(...);                 /* :513 */
if (connect(fd, ...)) { close(fd); fd = -1; }
```
When `socket()` fails, `fd == -1` flows into `connect(-1,…)` → `EBADF`,
then `close(-1)` (harmless), `fd` reset to `-1`, loop continues to the
next address — the prompt's "`connect(-1)` path" is real but benign:
finite `res` list, no leak, no crash (POSIX `connect` on a bad fd is an
error return). Still, add `if (fd < 0) continue;` — it also stops the
loop pointlessly spinning through all addresses under `EMFILE`.

Verified sound in the same function: `freeaddrinfo(res)` on all paths
(`:519`), failed connects close their socket (`:515`), a successful
socket on fd 0 (stdin closed at exec) works (`fd < 0` loop exit at
`:512` handles 0 correctly), `getaddrinfo` failure returns `-1` cleanly.

`getaddrinfo` hints (`:508-509`): `AF_UNSPEC` + `SOCK_STREAM` is right for
dual-stack; no `AI_ADDRCONFIG`/`AI_V4MAPPED` opinions needed. The missing
piece is timing (§7), not hints.

## 11. Status-line parse — Low

`sscanf(headers, "HTTP/%*s %d", &status)` (`:580`):

- `%*s` accepts any version token (`HTTP/999`, `HTTP/x`).
- `200junk` parses as `200` and is accepted.
- Overflowing digits are UB for `%d` by the standard; glibc wraps —
  probed `HTTP/1.1 4294967496` → status `200`, accepted, while any sane
  peer/proxy sees a malformed status. Remote-server-triggerable
  parser-differential, small but free to fix.
- Interim `1xx` responses (e.g. `103 Early Hints` before the final 200)
  are rejected `-2` — acceptable for a minimal client, note it.

Fix: manual check — literal `HTTP/1.0 ` or `HTTP/1.1 `, exactly three
digits, value `200`, then space or CRLF.

## 12. `cli_find_ci` case folding — Low (fold into §4 fix)

`(p[i] | 32) == (needle[i] | 32)` (`:527`) equates any byte pair differing
only in bit 5. For the needle `content-length:` that means CR (0x0D)
matches `-` and 0x1A matches `:` — probed: a header containing
`Content\rLength: 11` is accepted as a CL line by this scanner. Bytes
≥ 0x80 go through signed `char` promotion (`p[i] | 32` on a negative) —
in practice no false match and no OOB (`p[i]` is checked non-zero before
reading ahead, and the NUL terminator bounds the scan), but it is not a
correct ASCII case-fold. Replace with
`tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])`
inside a line-anchored parser (§4) and the class disappears.

## 13. Signals, EINTR, header byte hygiene — Low

- `cli_plain_write` uses `send(...,0)` (`:403`). Under `l_main` SIGPIPE is
  ignored (`:770-773`, "#ifdef SIGPIPE") so EPIPE becomes `-1` correctly.
  An **embedder** that binds `l_bind_cli_http` without `l_main` (the
  documented alternative in `http.l:10-11`) gets killed by SIGPIPE on a
  reset peer. Use `MSG_NOSIGNAL` where available (`#ifdef`) and document
  the requirement otherwise.
- Neither plain nor TLS I/O retries `EINTR` (`:397,:403,:461,:467`): a
  signal with a handler spuriously fails the download as `-1`. Loop on
  `EINTR` (and on TLS `WANT_READ/WRITE` if §7 makes sockets non-blocking).
- Header accumulation stores control bytes/NUL verbatim (`:575`); see §4
  for the scanning consequence. Reject during the read loop.
- The 1-byte header read (`:573`) is *correct* (no buffered over-read can
  eat body bytes — the body loop reuses the same stream) and the cap
  check order (`:574` before store) bounds `hlen ≤ 8191`; keep the design,
  just add the deadline (§7). Performance is poor (≤8191 recv calls) but
  not a security issue at this cap.

## 14. `cli_env_getenv` (`main.c:610-622`) — Low

Reuses `cli_path` (256-byte cap, NUL rejection) — sound shape, and
`getenv` result is interned immediately (no retention). Issues:

- **Unchecked `intern_string` return** (`:618-620`): values > 65535 bytes
  (possible: Linux allows env strings up to 128 KiB) make `host_intern`
  return `UINT32_MAX` (`vm.c:45,51`), which is copied into the result
  cell; result validation then calls `vm_string(UINT32_MAX)` and traps 70
  instead of returning `""`. Same latent pattern exists in
  `cli_fs_realpath`/`cli_fs_list`, but fix here at least: on
  `UINT32_MAX` intern `""`. (Firing requires a huge env value owned by
  the invoker — Low.)
- **`=` in the name** is not rejected; probed glibc: with `A=B=C` in the
  environment, `getenv("A=B")` returns `C`. No privilege gain (the program
  could read `A` directly) — correctness trivia; reject `=` for clarity.
- By-design exposure: any `l run` program can read the *whole* process
  environment, secrets included. That is the documented purpose of the
  host and the same trust class as `std.fs`; flagging only so the binding
  decision (`l_main:838`, `l run` only) stays conscious. Empty-name and
  unset both yield `""` correctly; `getenv(NULL)`-value path passes
  `NULL,0` to `intern_string`, which handles it (`vm.c:45`).

## 15. `cli_hash_file` (`main.c:623-658`) and shared `cli_path` — Info/Low

`hash_file` is the cleanest of the new hosts: streams in 8 KiB chunks,
checks `ferror` (a directory opens but fails reads → `""`, covered by
`tests/run.sh:554`), always `fclose`s after a successful `fopen` (no
leak), failure conflated to `""` is the documented contract
(`stdlib/hash.l`). Nits:

- `fclose(file)` return ignored (`:644`) — on a read stream this can only
  realistically fail on exotic filesystems; the http path checks it.
  One line: fold into `failed`.
- No size cap — hashing a huge file is unbounded CPU/IO, inherent to the
  operation and the caller's choice. `CliSha256.len` is `uint64_t` bytes;
  `(uint32_t)n` casts are ≤ 8192. No integer issue found.
- `cli_path` (`:84`) and the URL copy (`:539`) call `memcpy(dst, bytes, 0)`
  with `bytes == NULL` when `string_view` fails (it returns −1 without
  setting outputs, `vm.c:98-112`, leaving the caller's `NULL,0`). Glibc is
  fine; the C contract for zero-length `memcpy` with a null pointer is
  murky. Guard with `if (len)` as `host_copy` already does (`vm.c:73`).

## Verified sound (explicitly checked, no finding)

- **urllen cap order** (`main.c:538-541`): `urllen >= 4096` rejects *before*
  `memcpy`; the copy is followed by NUL termination; `memchr(urlbuf,0,urllen)`
  then rejects embedded NULs *before* any `strchr`/`strlen` use in
  `cli_parse_url`. Correct — the one caveat is the failed-`string_view`
  `NULL,0` memcpy in §15, not the ordering.
- **fd/SSL/FILE lifetime on `goto done`** (`:603-606`): every post-connect
  path — TLS setup failure (`:556`), write failure (`:565`), header read
  failure/overflow (`:573-574`), bad status/CL (`:580-585`), `fopen`
  failure (`:587`) — funnels through `done`, which frees `ssl` iff set,
  `ssl_ctx` iff set, and closes `fd` unconditionally. **No `SSL_CTX` leak
  when `SSL_new` fails** (ctx freed at `:605`); probed `SSL_new(NULL)` /
  `SSL_CTX_new(NULL)` return NULL without crashing on OpenSSL 3.6.3, and
  short-circuit `!ssl || set_fd…` (`:556`) never calls `SSL_set_fd(NULL)`.
  Body-loop failures don't `goto` at all and reach the unconditional
  `fclose` (`:600`). Early returns (`:538-547`) precede any allocation.
- **`SSL_free` vs `close(fd)` order** (`:604-606`): probed on OpenSSL 3.6.3
  — the `SSL_set_fd` BIO has close-flag off, fd still valid after
  `SSL_free`; the explicit `close(fd)` is required and not a double-close.
- **No silent HTTPS→HTTP downgrade:** `-4` returns before connecting
  (`:545`); plain sockets are only selected for `http://`.
- **CL overflow outcome:** `strtoll` clamps to `LLONG_MAX` which still
  exceeds the 16 MiB cap → `-3`; negative/overflow-negative → `-2`.
  Safe results despite §5's missing errno discipline.
- **Body integer handling:** `remaining` is `uint64_t`, `want` clamped to
  the 8 KiB buffer width (`:592`), `n ≤ want` by the read contract on both
  plain (`recv` cap) and TLS (`SSL_read` cap) paths — no underflow.
  `(int)cap` casts in TLS I/O are ≤ 8192. Header cap check precedes the
  store (`:574`). Host/port/path length arithmetic is pointer-difference
  based with `hend ≥ colon ≥ p` invariants — no sign/size_t trap found.
- **Header-then-open ordering:** destination opened only after
  200 + valid CL + cap (`:580-587`) — `-2`/`-3` never truncate. (Mid-body
  partial files are §9.)
- **`cli_connect` result plumbing:** `getaddrinfo`/`connect` failure →
  `-1` via the preset `result[0] = -1` (`:534,:547`), distinct from
  malformed `-2`. (Empty-host `-1`-instead-of-`-2` noted in §6.)

## Coverage-risk branches (predicted)

Context: `tests/coverage.mjs:84-85` demands 100% lines/functions/branches
with **no production-source exclusions**. Current tests
(`tests/run.sh:560-573`, no server) cover only: connect-refused `-1`,
bad-scheme `-2`, `http:///` `-2`, `L_TLS_LIB=/nonexistent` `-4`, and
`urllen ≥ 4096` `-2`; env (`:521-533`) and hash_file (`:535-558`) error
arms are covered. Everything below is predicted **uncovered** today and
will fail the coverage target until a server/stub harness lands:

**HTTP happy paths (need a local TCP server fixture):**
plain success with body > 0 / = 0 / > 8192 (both arms of the
`remaining > sizeof(buf)` ternary, `:592`); short-header reads;
`fwrite` short count (`/dev/full` as destination *after* valid headers);
`fclose` failure branch (`:600` — hard: needs a fill-then-fail flush);
`fopen` failure after valid headers (missing parent dir);
write failure (peer closes after connect, before/during request);
1-byte header loop exit via terminator at various `hlen` (incl.
`hlen < 4` arm at `:576`, and the `hlen ≥ 8191` overflow `-2` arm with a
garbage-no-terminator server); each `readfn` failure point (mid-header
EOF → `-1`).

**Response-parse branches:** non-200 status; `sscanf != 1` (garbage first
line); missing CL (`-2`); CL negative; CL > 16 MiB (`-3`, server sends
only headers — cheap to fixture); CL garbage/empty (post-§5-fix `-2`);
uppercase `CONTENT-LENGTH:`; duplicate CL; `Transfer-Encoding` present;
value-with-trailing-junk. `cli_find_ci` not-found and near-NUL-end arms.

**URL-parse branches:** https-scheme arm is hit by the `-4` test, but
default-port selection *into a real connect* is not; no-slash
(`http://127.0.0.1` → path `/`, arm `:501`); empty port `host:/x`
(`!plen`, `:495`); port ≥ 8 chars (`:495`); host ≥ 256 (`:490`);
path ≥ 2048 with `urllen < 4096` (the 5000-char test hits the urllen cap
first — different branch); embedded-NUL URL (`:541` — unreachable via
argv, needs an L literal `"\0"` or a C-level stub call);
`cli_path` failure for the output argument (`:542` — long/NUL path via
`env_arg` can reach the length arm).

**TLS (`L_TLS_LIB` stub will be required; no real-TLS-server fixture
exists in-tree, and no `openssl` CLI dependency is declared):**
load success (all nine symbols from a stub `.so`); `cli_tls_tried`
cache-second-call arm (`:428`); override-present arm (`:435`) is covered
by the `-4` test, override-absent + each fallback-name iteration
(`:442`) is not; partial-symbol load → `cli_tls_ok == false` arm
(`:453-457`, every `!= NULL` operand is its own branch in gcov);
`SSL_CTX_new`→NULL, `SSL_new`→NULL, `SSL_set_fd != 1`,
`SSL_connect != 1` (four distinct `goto done` entries with different
ssl/ctx nullness at `:604-605`); TLS read/write success, partial
`SSL_write` loop iteration (`:466-469`), read/write failure arms;
post-§3-fix: verify-failure and hostname-mismatch arms (new symbols =
new count-check branches).

**Connect:** `getaddrinfo` failure (unresolvable name — DNS-dependent,
flaky in sandboxes; prefer an `.invalid` name); `socket()` failure arm
(`:513` — needs `--wrap=socket` linkage or `EMFILE` ulimit, neither in
today's wrap list, `Makefile:108`/`coverage.mjs:46`); first-address
`connect` failure then success on the next (`:512-518` — needs a
dual-stack localhost where `::1` refuses but `127.0.0.1` serves, i.e.
server bound to one family only); all-addresses failure is covered by
`127.0.0.1:1`.

**`cli_env_getenv`:** set/unset/overlong-name covered; embedded-NUL name
arm (literal `\0` in L source) and >64 KiB value arm (§14) uncovered;
empty-name `getenv("")` arm.

**`cli_hash_file`:** covered: success, missing file, directory
(read-error), overlong path. Uncovered: none major — remaining risk is
the pre-existing SHA-256 padding boundaries (55/56/64-byte inputs) which
`hash_update` tests presumably already exercise; `fclose`-failure has no
branch to cover (§15 fix would add one — a `--wrap=fclose` case exists in
`tests/faults.c` precedent).

**Predicted permanently-unreachable branches** (will need restructuring or
`LCOV_EXCL`-style justification — note the harness has no exclusion
mechanism today): `reqlen < 0` arm at `:565` (`snprintf` with `%s` args
cannot encoding-error); `SSL_set_fd != 1` with a valid fd against real
libssl (only a stub can force it); `cli_tls_method_fn()` returning NULL
against real libssl.
