# `lpkg`

`lpkg` builds projects for the [experimental Stage 1 compiler](../README.md#supported-stage-1-subset)
using the original `fn`/`let`/`type` input, not the #63 binding-checker
grammar. The resolver is written in L; the Node.js adapter handles
filesystem and Git I/O.

## From a checkout

With Node.js 22 or newer, run from the repository root:

```sh
make lpkg
export PATH="$PWD/build:$PATH"
L="$PWD"
lpkg new hello
lpkg new helper --lib
cd hello
lpkg add ../helper
lpkg add "$L/stdlib/stage1"
lpkg check
lpkg build
lpkg run
```

Import `helper.lib` or `std.io` in `src/main.l` to use the added packages.
Commands find the nearest `lpkg.l` in the current directory or its parents.
`check`, `build` and `run` default to `<prefix>.main`; use `--entry MODULE`
to select another module with a public `main`. `check` verifies without
saving an artifact. `build` prints the path to `target/<name>.lbc`. `run`
forwards standard streams and returns the program status, including 70 for
a VM trap. Usage errors exit 64; compile and package errors exit 65.

## Invoking via `l pkg`

`l pkg [lpkg-args...]` execs the `lpkg` sitting beside the `l` binary:
`l` resolves `/proc/self/exe`, swaps the final component for `lpkg`
and `execv`s it with the remaining arguments forwarded unchanged (no
PATH or working-directory lookup). The process is replaced, so streams
and exit status pass through: 0 on success, 64 for `lpkg` usage
errors, 65 for its compile/package errors. If `l` cannot locate itself
or the sibling `lpkg` cannot be executed, `l` exits 74 and `lpkg`
never runs.

This needs both binaries side by side: in a checkout, `make lpkg`
puts `build/lpkg` beside `build/l`; the Nix `#lpkg` package installs
`bin/l` and `bin/lpkg` together. A compiler-only install (bare `make`,
or the Nix compiler package's lone `bin/l`) has no sibling, so
`l pkg …` exits 74 there. Standalone `lpkg` on `PATH` is unchanged.

## Nix toolchain

`nix build .#lpkg` installs `l` and `lpkg` in `result/bin/`. The package
bundles the compiler, resolver and compiler-driver bytecode, and Stage 1
stdlib; its wrapper supplies pinned Node.js and Git. The installed tool
doesn't need an L checkout. From outside the checkout, refer to the flake
by path, for example `nix run /path/to/L#lpkg -- new hello`.

With the installed `lpkg` on `PATH`, run these from your project (replace
`/path/to/L` with the checkout or another flake reference):

```sh
lpkg --version   # Currently lpkg 0.1.0-alpha.1
lpkg add "$(nix build --no-link --print-out-paths /path/to/L#lpkg)/share/l/stdlib/stage1"
```

## Manifest

`lpkg.l` describes one package. `lpkg` turns it into the project compiler's
internal JSON manifest. Stage 0 still uses its own explicit `--manifest`
input and does not discover `lpkg.l`.

```l
{
  version = 1;
  name = "hello";
  prefix = "hello";
  source = "src";
  dependencies = ["../helper"];
}
```

Manifests and locks are data, not programs. They accept records, lists,
strings, decimal integers and L comments, not functions, imports or other
expressions. Use `\xHH` escapes for UTF-8 bytes outside printable ASCII.

`source` is relative to the package and must stay inside it. Local
dependencies are relative to the manifest; `lpkg add DIRECTORY` accepts
working-directory-relative or absolute paths and saves a relative path.
The resolver rejects cycles and duplicate package names or module
prefixes. Imports require a direct dependency, even if the package
is present transitively.

## Git dependencies

With Git on `PATH`, add a package from a public HTTPS repository:

```sh
lpkg add --git https://github.com/OWNER/REPOSITORY.git --rev YOUR_FULL_COMMIT_ID
```

The revision must be all 40 lowercase hex digits of an available commit,
not a branch, tag or abbreviated hash. The commit must contain an `lpkg.l`
at its root. `add` saves a record with `git` and `rev` fields alongside
existing local paths.

Commands that resolve dependencies download missing Git revisions, including
transitive dependencies, into `target/.lpkg-git/`. Don't commit the cache.
`fetch` fills it without compiling. `--offline` uses cached Git revisions
only; missing revisions are errors.

The adapter extracts ordinary `.l` files from the pinned tree without
running hooks or checking out submodules. A Git package's path dependencies
must stay inside its repository. Authentication, registries, version
ranges and incremental builds are not supported.

### Trust model

Dependency URLs and revisions come from `lpkg.l` (including transitive
manifests) and are fetched over HTTPS only; literal private or loopback
hostnames are rejected, but DNS is not pinned, so DNS rebinding to a
private address remains possible. On a cache hit the pinned revision
in `target/.lpkg-git/` is verified before use. That cache is local
trusted state: do not build offline from a tarball or other untrusted
copy containing it. `lpkg.lock` SHA-256 hashes of dependency sources
are the integrity check for dependency sources.

## Locking dependencies

`lpkg lock` writes or regenerates the relocatable v1 `lpkg.lock`. It records
the root package, the ordered dependency edges and module roots, relative
local paths, and Git URLs and commit IDs. Each non-root package has a
SHA-256 digest of the names and contents of its compiler-addressable `.l`
files, up to 1,024 files and 4 MiB per dependency. Its `lpkg.l` is checked
as graph metadata, not hashed as a module. Root sources are not hashed.

`fetch`, `check`, `build` and `run` verify any existing lock. `--locked`
also requires a lock to be present. `add` leaves the lock alone; run
`lpkg lock` when you intend to accept dependency changes.

Commit `lpkg.l`, `lpkg.lock` and your root sources. In a fresh checkout with
the same toolchain and local dependency layout:

```sh
lpkg fetch --locked
lpkg build --locked --offline
```

Reproducing a build requires the same entry module, sources and toolchain.
The flake pins the toolchain, not your dependencies. The lock is not a
filesystem sandbox or source store. Don't edit sources during these commands.

To migrate from JSON, copy the manifest fields into an L record as above,
save it as `lpkg.l`, and run `lpkg lock`. Git pins must point to revisions
that contain the new manifest.
