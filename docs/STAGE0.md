# Stage 0 reference

This describes the C11 compiler's bootstrap syntax and core semantics.
See the [executable replacement subset](../README.md#first-executable-replacement-subset)
for the landed Nix-style forms and the [standard library](../README.md#standard-library-modules)
for its two source roots.

## Module resolution

The [JSON manifest](../README.md#modules-and-manifests) takes exactly the
fields shown there. Unknown or duplicate keys, invalid UTF-8 or escapes,
and unregistered dependency packages are errors. JSON accepts standard
escapes, including surrogate pairs. Package names start with an ASCII
letter or `_`, followed by ASCII letters, digits, `_` or `-`.
Root prefixes are empty or contiguous dotted identifiers after JSON
decoding. Whitespace or source comments inside a prefix are invalid.

Source paths must be canonical, and module declarations must match their
root-relative paths. Source-file symlinks cannot alias module identities.
The compiler registers reachable modules, reports complete import-cycle
paths, then checks the modules in dependency order. Filesystem resolution
uses POSIX `realpath` and `access`.

Module aliases are module-local. Selective imports can bind public types,
enum members, constants, statics and function overload groups. Redundant
module imports warn; conflicting bindings fail. Locals, enclosing namespaces
and module declarations take precedence over selective imports. Failed
qualified lookup does not fall back to another name. Reopening a namespace
does not change visibility. Public signatures, constants, statics and
public fields cannot expose private nominal types. An imported `main`
is an ordinary function.

Limits: 256 manifest roots, 1,024 dependency entries, 256 reachable modules,
and 1,024 imports per module. A linked program can contain up to 256 functions,
1,024 constants, 1,024 statics, 1,024 aliases, 256 structs and 256 enums.
Enum members do not count as module constants.

## Expressions and control flow

Identifiers are ASCII. Numbers are decimal; line comments use `#` or `//`
and block comments use non-nested `/* … */`. A `#` comment ends at LF or EOF;
`#` inside a string remains data.
Expressions use C precedence, with assignment, postfix `++`/`--`, unary
`+`/`-`/`!`, arithmetic, comparisons and short-circuit `&&`/`||`. Operands
and arguments evaluate left to right. There are no implicit conversions.

Scalar locals need initializers. `auto` infers the type of a local; function
parameters and results need explicit types. Blocks provide lexical scope
and allow shadowing. Direct calls can refer forward and recurse. Conditions
must be `bool`. Non-`void` functions must structurally return on every path;
a loop alone does not prove a return. Unreachable source is still checked.

`break` exits the innermost loop or switch. `continue` targets the innermost
loop, even inside a switch; it rechecks the `while` condition or executes
the `for` step first. Both require `;` and a matching enclosing construct.

`switch` takes an `int`, `byte` or enum selector. Cases fall through and
share a scope unless you add explicit blocks. Labels must fold to distinct
values of the selector's type; at most one `default` is allowed. Without
`default`, an unmatched value continues past the switch. Dispatch that skips
a declaration cannot read an uninitialized scalar or access its array;
assigning a scalar before reading it is allowed. A switch proves a return
only when every case group returns and a `default` exists. Limits: 1,024
labels per switch and 1,024 non-default table entries per function.

## Values and types

- **Integers and bytes.** `int` is signed 32-bit. Overflow, division or
  remainder by zero, and `INT32_MIN / -1` or `% -1` trap. `byte` is 0–255.
  `byte(intExpr)` evaluates once and traps outside that range; `int(byteExpr)`
  widens without loss. These are the only casts. Arithmetic, ordering
  and postfix updates require `int`.
- **Strings.** `string` is an immutable byte sequence backed by literals.
  Mutable bindings can be reassigned without changing earlier copies.
  Double-quoted literals accept printable ASCII and `\n`, `\r`, `\t`, `\0`,
  `\\`, `\"` and `\xHH` escapes. Hex escapes take exactly two digits in either
  case. Empty strings, NUL and escaped high bytes are valid. Equality compares
  all bytes; `.length` returns an `int` byte count. Indexing evaluates the
  string, then the `int` index, once each, and returns a `byte` or traps.
  There is no ordering, concatenation, conversion, string switch, string
  array, slice or dynamic allocation. Literals are interned by decoded
  content, even in unused code. Limits: 1,024 strings, 65,535 bytes each,
  and 1 MiB pooled bytes per program.
- **Aliases.** Module or namespace `using Count = int;` resolves to `int`,
  `bool`, `byte` or `string`, possibly through other aliases. Forward
  references work; all aliases are checked and cycles report the complete
  qualified path. Aliases work in scalar types and array element types.
  Ordinary visibility and shadowing apply, including shadowing by earlier
  parameters. Overloads match the underlying type, not the alias spelling.
  Public signatures may use a private alias to a public type. An alias
  is not a value or a cast. No local, array, function, `void` or `auto` aliases.
- **Structs.** A struct is a nominal type with 1–64 scalar fields, public by
  default. `Pair{41, true}` supplies one value per field in order, with
  an optional trailing comma. Assignment, calls and returns copy the value.
  `.field` reads work on temporaries; field writes and integer postfix
  updates require a mutable local or parameter as the root. `const` protects
  the whole value. Constructors and calls share a 2,048-entry argument
  vector per function. No struct equality, nested or array fields,
  struct arrays, field initializers, methods or aggregate globals.
- **Enums.** `Kind::Number` names a scoped member. Members share the type's
  visibility and do not enter the enclosing scope. The first implicit value
  is zero; later implicit values are the preceding value plus one, with
  overflow checking. Explicit values are checked `int` constant expressions.
  Trailing commas and equal values are allowed; duplicate member names are not.
  Each enum has 1–1,024 members. Enums support same-type equality, switches,
  scalar storage, struct fields and by-value calls. Equal-valued members
  cannot be separate labels in one switch. Enum membership does not prove
  exhaustiveness. No enum casts, arithmetic, ordering, updates, arrays
  or type aliases.

Runnable examples: [bytes](../examples/byte_demo.l),
[strings](../examples/string_demo.l), [aliases](../examples/alias_demo.l),
[structs](../examples/struct_demo.l), [enums](../examples/enum_demo.l).

## Constants and storage

Module and namespace constants and scalar statics need explicit scalar types
and compile-time initializers. Constants are inlined; statics have writable
cells initialized from data, not arbitrary code before `main`. Statics are
shared across calls and imports within one VM execution. Every execution,
including a retry after a trap, starts with fresh statics and leaves the
program's initializer data unchanged. `pub` permits cross-module reads and
writes. Aliases and selective imports refer to the same storage. There are
no function-local statics, static functions or implicit mutable globals.

Constant expressions allow literals, references to module constants,
pure unary and binary operators, byte/integer conversions, string
`.length` and string indexing. They cannot read mutable statics, call,
assign, update or index ordinary arrays, even in unevaluated operands.
All operands are name- and type-checked; evaluation short-circuits.
Evaluated overflow, division, narrowing and bounds failures are compiler
errors, even in unused declarations. Forward references work. Evaluated
constant cycles report the complete qualified path. Constant and alias
resolution have a 256-level nesting limit.

Array lengths and case labels use these same rules. Lengths must be `int`;
labels must have the selector's type. Locals, parameters and local `const`
are runtime values and shadow outer constants without fallback. A local
in a preceding case can shadow a constant in a later case label.

## Arrays

Only fixed `int`, `bool` and `byte` arrays are supported, including scalar
aliases to these types. Lengths are 1–65,535, with up to 65,536 local
elements per function and 1,048,576 static elements per program. Each
static array counts as one static declaration. Local arrays start at zero
each time their declaration runs; static arrays start at zero each execution.

Indices must be `int`. Negative or out-of-range indices trap. Element
assignment evaluates and checks the index once, before the value. Integer
element postfix updates return the old value, check overflow and do not
repeat the index expression. Local `const` arrays forbid mutation.
There are no array initializers, whole-array reads or writes, array
parameters or results, multidimensional arrays, or array `.length`.
See [static_buffers.l](../examples/static_buffers.l) for shared byte storage.

## Extern declarations

`pub extern Result name(parameters);` is accepted only at module scope, not
in a namespace, and must be `pub`. In `std.io` it must match one of the four
[exact intrinsic signatures](../README.md#standard-stream-io), which are
unchanged. Any other `pub` extern is a general host call: parameters and
result may be scalar (`int`, `bool`, `byte`, enum, `string`) or struct
values. String parameters/results are transferred as opaque cells;
embedder helpers `string_view` (borrowed bytes during the call),
`copy_string` (owned copy into caller storage), and `intern_string`
(copied, VM-owned bytes) handle them — see
[Host calls](BYTECODE.md#host-calls). Its host name is the linked
name (`pkg::module::name`), and a duplicate host name in one program is
rejected at compile time and by the bytecode verifier. Host `string`
results are type-checked before use (with `bool`/`byte`/enum and struct
fields), and dynamic string cells carry an execution epoch, so a cell
from another execution is invalid. The CLI (`l run`) binds the
`std.fs` (13), `std.env` (3), `std.hash` (4), `std.http` (1) and
`std.strings` (1) hosts — 22 total — all typed (see
[MODES](MODES.md)); calling any other host there
traps (70, "unbound host function"). The `std.fs` set includes
`fs_read_at` (positioned read: up to `count` bytes at `offset`), and
`std.strings` provides `str_slice` (bytes `[start, start+length)` of a
string, `""` when out of bounds) — the language itself still has no
slice syntax or operation (see Strings above).

Embedders bind the plain, name-only `l_bind_host` (unchecked: the host
must check `arg_cells` and resolve string cells itself) or the typed
`l_bind_host_typed`, which also records the expected result and
parameter types; at execution start, before the entry function runs,
a typed binding whose signature disagrees with the program's host
table traps (70, "host binding signature mismatch"), while plain
bindings stay unchecked by design. For string parameters,
`string_view` yields borrowed bytes valid only during the call
(`-1` for an invalid cell or `NULL` out-pointers), whereas
`copy_string(call, cell, dst, cap)` copies the bytes into
caller-owned storage (returning the byte count, or `-1` for an invalid
cell, a `NULL` destination, or a too-small buffer), which the host may
retain after the call; `intern_string` copies into a per-execution
preallocated arena with no allocation during interning, so its
failures are the `UINT32_MAX` sentinel only (see
[Host calls](BYTECODE.md#host-calls)).

Transparent scalar aliases are resolved first; parameter names and `const`
do not affect the signature. Private, namespaced, unknown or incorrectly
typed externs fail even when unused. A matching name without `extern`
is an ordinary function. Externs are not constant expressions. They use
normal argument order and call and instruction budgets.

## Tasks

`spawn f(args)` starts a task running `f` and yields its `int` id. `join f(id)`
waits for task `id` and evaluates to the result of `f`. A `void` join is a
statement; any other result may be discarded as an expression statement,
like a call result. `yield;` passes control to the next task (and is a
no-op when no other task is runnable). `spawn` snapshots its arguments
at spawn time. `spawn`,
`yield` and `join` are reserved words, and none of the three forms is a
constant expression.

`f` resolves as a call callee does: qualified names, imports, visibility
and shadowing apply, and `spawn` selects an overload from its arguments.
Both forms require a defined, non-extern function. As the id is not an
argument of `f`, `join` names one function and cannot select an overload;
its single argument must be an `int`. `yield` requires a function body.

The program starts with the main task, id 0. Tasks run one at a time in
first-in, first-out order. A spawned task first waits until the current
task yields or blocks in a join; `yield` moves the current task to the
back of the queue. Ids start at 1 and are never reused. At most 256 tasks
may exist at once. The instruction budget is shared by all tasks; the
call-depth limit (256) applies to each task separately and traps with
"call depth limit exceeded (256)" on the call that would exceed it.
When `main` returns, remaining tasks are discarded.

These trap (70): joining a never-created or already-joined id
("unknown task"), joining a task spawned from a different function than
the one named ("task function mismatch"), a deadlock in which no
remaining task is runnable ("deadlock: all remaining tasks are
blocked"), and spawning when 256 tasks — including main — already
exist ("task limit exceeded (256)"). A finished task's result is
consumed by the first joiner to resume it; any remaining waiters then
re-join a discarded task and trap as unknown (unless `main` returns
first, in which case they are discarded with it). A blocking stdin read blocks
every task: blocking I/O is not multiplexed. See
[tasks.l](../examples/tasks.l).
