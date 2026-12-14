# Language L

L is a small, statically typed language. This checkout has a C11 bootstrap
compiler (Stage 0), a bytecode verifier and VM, a frontend written in L
(Stage 1), and the [`lpkg` package manager](docs/LPKG.md). It is not a
complete L 0.1 implementation. The compiler needs neither LLVM nor external
libraries.

## Building

From the repository root, with a C11 compiler and GNU Make:

```sh
make
./build/l check examples/answer.l --manifest examples/package.json
./build/l compile examples/answer.l --manifest examples/package.json -o build/answer.lbc
./build/l run build/answer.lbc
```

The last command prints nothing and exits with status 42. For tests, Nix,
and CLI exit codes, see [Building and testing](docs/DEVELOPMENT.md).

## Source syntax status

Stage 0 uses C-like bootstrap syntax. Stage 1 is built and run by Stage 0;
it is not self-hosted. Its [syntax drivers](bootstrap/stage1/README.md#build-and-run)
accept legacy syntax and some provisional forms (`let/in`, `if/then/else`,
records, lists, and typed functions). They do not resolve names, check types,
or run the input. A separate [Stage 1 compiler](bootstrap/stage1/README.md#executable-slice)
checks and compiles a subset of the new syntax to the same 1.9 bytecode.

The replacement grammar is not final. Switching to it will break some
sources, not establish two permanent grammars. Static typing, eager
left-to-right evaluation and the [module rules](spec/module-system-v0.1.1.md)
stay the same. Stage 0 still treats `let`, `in`, `then`, `fn`, `type`, `do`
and `var` as identifiers.

### Supported Stage 1 subset

The 0.1.0 project compiler, used by `lpkg`, supports:

- Explicit modules with qualified, aliased or selective imports. No wildcards.
  The single-file stdin compiler accepts no imports.
- `int`, `bool`, `byte` and literal-backed `string` values, with string
  equality, `.length` and indexing. `void` is a function result only.
- Direct calls, scalar module constants, nominal records with 1–64 scalar
  fields, and transparent type aliases.
- `fn`, `let`, `var`, `do`, `if`, `while`, half-open integer range loops,
  `break`, `continue`, `return`, and explicit `int`/`byte` conversions.
- The [standard modules](#standard-library-modules), used by filters such as
  [rot13](examples/cli/rot13/) and [wc](examples/cli/wc/).

No dynamic strings or runtime lists, nested or array-valued record fields,
closures, functions as values, file or network I/O, `argv`, or generics.
`&&` and `||` work only in constant expressions.

Incompatible changes to this subset, `lpkg.l` or `lpkg.lock` v1, or bytecode
1.9 semantics require a new version and migration notes.

## Supported subset

The Stage 0 entry point is `int main()` at module scope in the entry file.
Stage 0 supports namespaces, function overloads, scalar type aliases
(`using Count = int;`), by-value structs, scoped enums, constants, and
mutable static storage. Function bodies have initialized scalar locals,
fixed arrays, `auto`, direct calls, `if`/`else`, `for`, `while`, and C-style
`switch`. Conditions must be `bool`; there are no implicit conversions.

See the [Stage 0 reference](docs/STAGE0.md) for value semantics, storage,
control flow and limits. [Bytecode and the VM](docs/BYTECODE.md) covers the
format, verification and the C observer API.

## Modules and manifests

Each source file declares `module a.b;`. The compiler uses explicit roots
and dependencies from `--manifest FILE.json`. It does not search for a
manifest, dependencies or the standard library. Bytecode needs no manifest.

```json
{
  "version": 1,
  "package": "example",
  "module_roots": [
    {"package": "example", "prefix": "app", "path": "src"},
    {"package": "stdlib", "prefix": "std", "path": "deps/std"}
  ],
  "dependencies": [{"from": "example", "to": "stdlib"}]
}
```

`app.main` maps to `src/main.l`. Root paths are absolute or relative to the
manifest's canonical directory. The longest matching prefix wins; ties
are errors. An empty prefix maps the entire dotted path under its root.
There is no implicit `index.l`. A package must declare a direct dependency
to import from another package.

Module behavior follows the [module-system specification](spec/module-system-v0.1.1.md)
for the implemented subset. Names are private by default, exports use `pub`,
and `::` qualifies a name. There are no wildcard imports, re-exports, import
cycles or executable module initialization. The [Stage 0 reference](docs/STAGE0.md#module-resolution)
lists bootstrap-specific checks and limits. `lpkg` generates this JSON from
[`lpkg.l`](docs/LPKG.md#manifest).

## Standard library modules

Register [`stdlib/`](stdlib/) for Stage 0 or [`stdlib/stage1/`](stdlib/stage1/)
for Stage 1 with prefix `std`, and import the modules you use. Both roots
provide the same public APIs.

| Module | API |
| --- | --- |
| `std.io` | Byte input; byte or string output. See below. |
| [`std.math`](stdlib/stage1/math.l) | `min`, `max`, `sign` (−1, 0 or 1), `clamp(value, lower, upper)` (inclusive; swaps reversed bounds). All take and return `int`. |
| [`std.ascii`](stdlib/stage1/ascii.l) | `is_digit`, `is_alpha`, `is_alnum`, `is_space`, `to_lower`, `to_upper` on bytes. Space means ASCII 9–13 or 32. Case conversion leaves other bytes alone. |
| [`std.strings`](stdlib/stage1/strings.l) | `starts_with`, `ends_with`, `index_of`, `contains` on byte strings. `index_of` returns the first byte offset or −1; an empty pattern matches at 0. NUL and non-ASCII bytes are ordinary bytes. |
| [`std.fmt`](stdlib/stage1/fmt.l) | `write_int` and `write_int_line` write signed 32-bit decimal to stdout. Only `write_int_line` appends LF. |

`std.strings` scans candidate offsets directly. Long, repetitive inputs may
hit the VM instruction limit. For a Stage 1 example with a registered
standard library, see [`examples/new_project/`](examples/new_project/).

### Standard stream I/O

With `import std.io;`, call `std::io::read_byte()` and the other functions
below, or use ordinary import aliases. The [Stage 0 declarations](stdlib/io.l)
are:

```c
pub extern int read_byte();
pub extern void write_byte(byte value);
pub extern void write_string(string value);
pub extern void write_error(string value);
```

`read_byte` reads stdin and returns 0–255 or −1 at EOF, including repeated
reads at EOF. Check before narrowing to `byte`. `write_byte` and
`write_string` write to stdout; `write_error` writes to stderr. Writes
preserve bytes without appending a newline or terminator, and flush even
for an empty string. Reported read, write and flush errors trap (status 70).
I/O already performed is not rolled back.

See [Stage 0 extern rules](docs/STAGE0.md#extern-declarations) and the
[C stream API](docs/BYTECODE.md#embedding).
