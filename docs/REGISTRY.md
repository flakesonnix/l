# Registry protocol (Phase 3.3)

Status: implemented. The registry client lives in the pure-L installer
(`bootstrap/lpkg/local.l`); the network primitive is the `std.http`
host (`stdlib/http.l`, CLI binding in `bootstrap/stage0/main.c`,
`cli_http_get_file`), used by `l run` only. Pinned Git sources
(Phase 3.5) live in the same installer, over the `std.git` hosts
(`stdlib/git.l`; see [Git sources](#git-sources) below). See
[CLI bindings](BYTECODE.md#cli-bindings-l-run) for the host table and
[PHASE2.md](PHASE2.md) WS6 for programme status.

Slice-based parsing in `local.l`: metadata and lock files are read
with the `std.fs` `fs_read_at` host and their fields are extracted as
slices of those buffers with the `std.strings` `str_slice` host — no
argv-string reuse tricks. Bundle entry names are likewise obtained
via `fs_read_at` at their framed offsets (tracked while walking the
bundle) and sliced with `str_slice`.

The registry is read-only: installation fetches metadata and bundles
with `GET` requests. There is no publish/upload operation (see
[Non-goals](#non-goals)).

## Metadata endpoint

For package `<name>`, the installer fetches:

```text
GET <registry>/<name>
```

The response body is a literal list of records, one per published
version:

```text
[
  {version = "1.2.0"; sha256 = "<64 hex chars>"; file = "<name>-1.2.0.lpkgx";},
  ...
]
```

Each record has three string fields:

| Field | Meaning |
| --- | --- |
| `version` | Published version string (semver subset: see PHASE2 Phase 3.2). |
| `sha256` | SHA-256 of the bundle file bytes, as 64 lowercase hex characters. This is the integrity anchor for the bundle (below). |
| `file` | Bundle file name served by the same registry: `<name>-<version>.lpkgx`. |

The installer fetches the bundle as `GET <registry>/<name>/<file>`,
where `<name>` is the package name and `<file>` is the selected
record's `file` field.

## Bundle format (`.lpkgx`)

A bundle is a sequence of framed entries followed by a terminator:

```text
entry := u16le name_len, name[name_len], u32le content_len, content[content_len]
bundle := entry* , u16le 0
```

- `name_len` is a little-endian `u16`; `0` ends the bundle.
- `name` is that many bytes: the entry's path.
- `content_len` is a little-endian `u32`; `content` is that many bytes.

Validation (applied before anything is written):

- No absolute entry names: a name must not begin with `/`.
- No `..` path components anywhere in a name.
- Regular files only. The format has no directory, symlink, device or
  other entry types; every entry is extracted as a regular file.

## Resolution and install flow (`local.l`)

For a registry dependency, installation proceeds in order:

1. **Metadata.** Fetch `GET <registry>/<name>` and parse the record
   list — read back with `fs_read_at` and extracted field-by-field
   with `str_slice` — (unless resolving offline from lock + cache,
   below; offline lock parsing uses the same `fs_read_at`/`str_slice`
   extraction over `lpkg.lock`).
2. **Selection.** Among the records, select the maximum version that
   satisfies the dependency's range, using the Phase 3.2 semver subset
   in `local.l`. There is a single canonical version per package; see
   [Non-goals](#non-goals).
3. **Global cache.** Bundles are cached globally, content-addressed by
   the metadata `sha256`. On a cache miss the bundle is downloaded to
   the project-local `.lpkg/cache/.tmp-bundle` (`http_get_file` to
   that path), verified, then extracted via the global cache's
   `.tmp-extract` directory, renamed onto `<cache>/<sha256>`.
4. **Verify.** Before extraction, `hash_file` (the `std.hash` host)
   computes the SHA-256 of the downloaded bundle; it must equal the
   metadata `sha256`. A mismatch fails the install — nothing is
   extracted from an unverified bundle.
5. **Extract.** The verified bundle's framed entries are written out
   as regular files (subject to the validation rules above). Entry
   names are read with `fs_read_at` at the offsets reached while
   walking the framed entries, and sliced out with `str_slice` before
   validation and joining onto the destination directory.
6. **Project cache.** The extracted tree is copied to the
   project-local cache directory `.lpkg/cache/<sha256>`.
7. **Lock.** The lock entry for the package records
   `origin.path = ".lpkg/cache/<sha256>"` and a `sha256` field equal
   to the package's *source hash* (not the bundle hash): the
   per-package source SHA-256 over the extracted source tree, in the
   existing Node-compatible `lpkg-source-hash-v1` framing used for
   local packages. The bundle hash and the source hash are different
   values over different bytes.

## Cache directories and offline mode

The global cache directory is selected with this precedence:

1. `$L_CACHE_DIR` (used as-is when set),
2. `$XDG_CACHE_HOME/lpkg`,
3. `$HOME/.cache/lpkg`.

These are read via the `std.env` `env_getenv` host.

Offline installs use `--offline`: no metadata or bundle requests are
made. Resolution comes from the existing lock plus the caches (the
project `.lpkg/cache/<sha256>` tree and/or the global
content-addressed cache), so a locked project with a warm cache
installs without network access. A missing lock/cache entry is an
install failure, not a silent network fallback. For Git dependencies
the same rule applies via the locked `{git, rev}` origin and the
cache key below (see [Git sources](#git-sources)).

## HTTP host (`http_get_file`)

`http_get_file(url, path)` downloads one URL to a local file. It is a
minimal HTTP/1.1 `GET`; the only request headers are `Host` and
`Connection: close`, so registries are unauthenticated by this host
("private" below means a distinct base URL, not credentials).

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `-1` | Transport or write failure (connect, send/receive, TLS handshake, local file write). |
| `-2` | Malformed URL or response, non-`200` status, missing/invalid `Content-Length`, or plain `http://` to a non-local host (see [HTTP policy](#http-policy)). |
| `-3` | Body larger than the 16 MiB cap. |
| `-4` | TLS unavailable: an `https://` URL but no loadable `libssl`. |

Semantics and caps (all enforced in `main.c`):

- Only `Content-Length` responses are accepted; chunked or lengthless
  bodies are `-2`. Redirects are not followed: any non-`200` status
  (including `3xx`) is `-2`.
- Bodies over 16 MiB are rejected with `-3` from the header, before
  the destination file is opened.
- The destination file is created/truncated only after the response
  headers validate (`200`, acceptable `Content-Length`). A transport
  failure mid-body returns `-1`; the host unlinks the destination,
  so no partial file remains (pre-header failures never truncate the
  destination).
- The URL must be `http://` or `https://` with a non-empty host;
  defaults are ports 80/443. Overlong URLs, hosts, paths and header
  blocks are rejected as malformed (`-2`). Plain `http://` to a
  non-local host is also `-2` — see [HTTP policy](#http-policy).
- **Failed downloads:** mid-body transport/write failures are
  unlinked by the http host. A completed download whose `hash_file`
  mismatches the metadata `sha256` leaves `.lpkg/cache/.tmp-bundle`
  behind (there is no delete host); it is never extracted — only a
  bundle whose hash matches proceeds to extraction.

### TLS

`http://` uses plain sockets. `https://` uses a `libssl` loaded at
runtime with `dlopen` — there is no link-time dependency on libssl,
and no `dlsym` is exposed to L programs. Details from `main.c`:

- The environment variable **`L_TLS_LIB`** overrides the library
  path: when set, exactly that path is tried (no fallback). There is
  no `L_NO_TLS` switch in `main.c`; TLS availability is purely
  whether a usable library loads.
- Without `L_TLS_LIB`, the candidates tried are `libssl.so.3`,
  `libssl.so.60`, `/run/current-system/sw/lib/libssl.so.3` and
  `/run/current-system/sw/lib/libssl.so.60`.
- All thirteen symbols must resolve (`TLS_client_method`, `SSL_CTX_new`,
  `SSL_new`, `SSL_set_fd`, `SSL_connect`, `SSL_read`, `SSL_write`,
  `SSL_free`, `SSL_CTX_free`, `SSL_set_verify`,
  `SSL_CTX_set_default_verify_paths`, `SSL_set1_host`, `SSL_ctrl`); the
  load is attempted once and cached. Any failure is `-4`, returned
  before connecting — the host never silently downgrades an
  `https://` URL to plaintext. On `https://` the host also enables
  peer verification with default verify paths, sets the expected
  hostname via `SSL_set1_host`, and sends SNI via
  `SSL_ctrl(ssl, 55, 0, host)` (`SSL_CTRL_SET_TLSEXT_HOSTNAME`, the
  `SSL_set_tlsext_host_name` equivalent) — see
  [HTTP policy](#http-policy) and [BYTECODE.md](BYTECODE.md#cli-bindings-l-run).

## HTTP policy

Enforced in the `http_get_file` host itself (`cli_is_local_host` /
`cli_http_get_file` in `main.c`), so it applies to metadata and bundle
fetches alike — a registry URL that violates it fails the fetch with
`-2` and there is no fallback to a weaker fetch:

- **Public registries must use `https://`.** Plain `http://` to a
  public (non-local) host is rejected with `-2` before connecting;
  `https://` is required otherwise.
- **`http://` is allowed only for loopback/private development
  registries**: `localhost`/`*.localhost`, `127.*`, `::1`, RFC1918
  (`10.*`, `172.16.*`–`172.31.*`, `192.168.*`) and `*.local` hosts
  (checked syntactically by prefix/suffix on the URL host, not by
  resolving it). This covers a locally hosted dev registry; it is not
  a licence to serve production metadata over plaintext.
- **MITM threat — `sha256` does not authenticate the metadata.**
  The metadata record's `sha256` pins the exact bundle bytes, but
  only *if the metadata itself is authentic*. Over plain `http://`
  (or any unauthenticated channel) a man-in-the-middle sits between
  the installer and the registry: it can rewrite the metadata
  `version`/`file` fields *and* supply the matching `sha256` for a
  malicious bundle, and the `hash_file` check below still passes —
  the hash authenticates the bundle against the metadata, not the
  metadata against an attacker. That is why public registries must
  use `https://` (TLS peer verification + SNI/hostname above), and
  why `http://` is confined to local/private hosts.
- **Signing is future work.** There are no signatures over metadata
  or bundles yet (see [Non-goals](#non-goals)); until signing lands,
  transport authentication (https to public registries) plus the
  hash pin are the trust anchors, and nothing in the hash chain
  authenticates a registry by itself.

## Private registries

The registry base URL for a dependency is chosen, in order:

1. a per-dependency `registry` field on the dependency record, when
   present, or
2. the project registry: a `registry.lnix` file in the project root
   containing a literal record with a `url` field, `{url = "...";}`.

The base URL is used verbatim as `<registry>/<name>` (metadata) and
`<registry>/<name>/<file>` (bundle). Per-dependency registries let one
project mix packages from different registries; `registry.lnix` sets
the default for the whole project.

## Git sources

Phase 3.5 adds pinned Git dependencies to the pure-L installer, with a
pin model identical to the Node adapter's (`bootstrap/lpkg/git.mjs`):

- **Form.** A dependency item is a record
  `{git = "<url>"; rev = "<rev>";}`. `rev` is required — a missing rev
  fails (65, `git dependency requires rev`). An optional
  `path = "."` (the checkout root) is accepted; any other `path` fails
  (65, `git subdir not supported`). An optional `range` is checked
  against the package's `pkg_version` as for other dependency kinds.
  `lpkg add --git <url> --rev <rev> [--range <range>]` (no positional
  name) appends such a record to `lpkg.l`, then proceeds as install.
- **Rev.** Exactly 40 lowercase hex digits (`0-9a-f`) — a full commit
  ID, never a branch, tag or abbreviation. Enforced both in `local.l`
  (`valid_rev_str`, else 65 `invalid git rev`) and again in the
  `std.git` hosts.
- **URL policy.** Enforced by the `git_fetch` host, not by `local.l`:
  public `https://` only, no credentials in the URL authority, and no
  syntactically local/private host (`localhost`/`*.localhost`,
  `*.local`, `::1`, `127.*`, `10.*`, `192.168.*`, `172.16.*`–`172.31.*`)
  — see [Git hosts](BYTECODE.md#cli-bindings-l-run) in BYTECODE.md.
- **Cache key.** `S = sha256hex(url + "\0" + rev)` over the URL bytes,
  a NUL byte, then the rev bytes — the Node adapter's key derivation
  (`git.mjs`), so a given canonical url/rev maps to the same key in
  both installers (Node keys the URL-normalized `url.href`, the
  native installer the raw manifest string). The extracted package tree lives at the global entry
  `<cache>/<S>` (same cache-directory precedence as registry bundles,
  above) and the project entry `.lpkg/cache/<S>`; the project entry
  is the package directory for resolution, and transitive relative
  dependencies resolve against it.
- **Fetch and materialize (online).** On a cache miss the installer
  calls `git_fetch(url, rev, <cache>/.bare-tmp)`, which creates a bare
  repo holding exactly `rev` at `refs/lpkg/pinned` and verifies the
  pin (`refs/lpkg/pinned^{commit}` equals `rev`), then
  `git_materialize(bare, rev, <cache>/.tmp-extract)`, which
  prevalidates the tree with `git ls-tree` (regular `100644`/`100755`
  blobs only, at most 65535 bytes per file, 1024 entries and 4 MiB
  total, no absolute/empty/`.`/`..`/`.git`/backslash path components,
  root `lpkg.l` required — see BYTECODE.md) before checking it out.
  The temp extract is renamed onto `<cache>/<S>` (a rename failure is
  65, `cannot install cache entry: <S>`; if `<S>` appeared in the
  meantime the temp tree is left behind and the existing entry is
  used) and copied to `.lpkg/cache/<S>`. Fetch/materialize failures
  are 65 naming the URL. The fixed temp names (`.bare-tmp`,
  `.tmp-extract` under the global cache) make this single-threaded:
  stale trees from prior runs are overwritten per entry.
- **Cache hits.** A present `.lpkg/cache/<S>` directory is used
  directly; otherwise a present global `<cache>/<S>` is copied to the
  project cache. (Fetching verifies the pin, above; a cache hit is
  trusted by key — the key binds the exact url+rev that populated it.)
- **Lock.** A Git package's lock origin is `{git = "<url>"; rev =
  "<rev>"; path = ".";}` — field order `git`, `rev`, `path`, with
  `path = "."` for a package at the root of the pinned checkout (a
  subpath for a relative dependency inside such a checkout) — and its
  lock edges are `{git; rev; package}`. This is the Node v1 lock shape
  (`origin` spreads the pin `{git, rev}` and adds `path`), so locks
  are interchangeable between the installers. The lock `sha256` is
  the usual per-package source hash over the materialized tree.
  There is one rev per dependency (single-version; no multi-version
  coexistence, as elsewhere).
- **Offline.** `--offline` never fetches: the project
  `.lpkg/cache/<S>` and global `<S>` caches are checked first (a
  warm cache installs without any lock match); failing that, the
  locked `{git, rev}` origin recomputes `S` to name the error. A
  missing entry fails (65, `package not cached (offline): <name>`),
  with no network fallback.

## Security model

- **Integrity anchor = hashes, not transport — with an http limit.**
  The metadata `sha256` pins the exact bundle bytes and is checked
  with `hash_file` before extraction; the lock then records the
  extracted tree's source hash and the origin path
  `.lpkg/cache/<sha256>`. A tampered or truncated bundle fails the
  hash check and is not extracted. But the hash only binds the
  bundle to whatever the metadata says: over an unauthenticated
  channel a MITM can rewrite the metadata (including its `sha256`)
  to match a malicious bundle, and that check still passes (see
  [HTTP policy](#http-policy)). Hence the transport rule enforced in
  the host: public registries must use `https://` (peer verification
  + SNI); plain `http://` is allowed only for loopback/private
  (`*.local`, RFC1918, loopback) development registries, and there
  it provides no confidentiality (bundle contents and metadata are
  visible on the wire) and no registry authentication. Signing
  metadata is future work (see [Non-goals](#non-goals)).
- **Git pins:** a fetched rev is verified exactly
  (`refs/lpkg/pinned^{commit}` equals the 40-hex `rev`) before
  materialization, only public `https://` URLs without credentials
  are fetched, and the pinned tree is `ls-tree`-prevalidated (above)
  before checkout — no shell, no hooks, no submodule checkout
  (`--no-recurse-submodules`). The cache is local trusted state keyed
  by `sha256(url\0rev)`; do not build offline from an untrusted copy
  of it.
- **Extraction safety:** bundle entry names with a leading `/` or any
  `..` component are rejected, and only regular files are written.
- **Preflight, not a sandbox:** as with local packages, path checks
  are validated before use; the host does not prevent a symlink swap
  between check and open on local files.
- **Fail closed:** non-`200`, missing `Content-Length`, oversize
  bodies and unavailable TLS all fail the install; nothing falls back
  to a weaker fetch.

## Non-goals

- **Multi-version coexistence:** one canonical version per package
  (the maximum satisfying the collected ranges); two versions of one
  package are never both installed.
- **Registry signing:** no signatures over metadata or bundles; trust
  rests on the recorded hashes above. (Later.)
- **Publishing:** no upload/publish command; registries here are
  read-only `GET` endpoints. (Later.)
- **Git dependency forms:** pinned `{git, rev}` records at the
  checkout root are supported (see [Git sources](#git-sources));
  a git record naming a subdirectory (`path` other than `"."`) is
  rejected (65).
