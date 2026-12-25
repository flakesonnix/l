# Stage 1: L-written tools

Stage 0 compiles these tools to **1.11 bytecode** and runs them. The six syntax
drivers turn input into tokens and syntax nodes, not executable programs.
The [experimental compiler](#executable-slice) takes a different input grammar
and emits bytecode. Neither path is self-hosted.

The legacy file parser handles headers, functions, aliases, constants, static
storage and namespaces. The replacement binding parser adds name-first forms,
enums, C-style structs and static/extern declarations. These parsers do not
perform semantic checking or code generation.

## Source syntax status

Unless a section says replacement syntax, it describes **legacy bootstrap syntax**.
The implementation sources still use that spelling. The
[experimental compiler's input](#executable-slice) is documented separately.
The L replacement driver
keeps C-style functions/control flow and adds selected Nix-inspired bindings and
expressions, including syntax-only `do` bodies with `var` locals and Nix loops.
The replacement driver rejects experimental `fn`/`let`/`type` declarations
and `=>` definitions; name-first records, aliases,
namespaces and enums are in. C-style structs remain the second aggregate spelling.
This is a source migration in progress, not two permanent user grammars.

The C compiler and the replacement binding driver accept typed Nix-style
expression-bodied functions and application:
`add : int -> int -> int; add = a: b: a + b;`, called as `add 20 22`.
These are complete direct calls, not curried functions or closures. Keep
three categories separate for the imperative forms below:

- **Stage 0-supported:** the C compiler executes `do { ... }` bodies,
  name-first `var` locals, half-open `for i in a..b: do { ... }` ranges and
  `while cond: do { ... }` loops.
- **Stage 1-recognized:** the binding driver records those forms
  syntactically, under the contracts below.
- **Not implemented by the replacement driver:** name resolution, type checking,
  evaluation, lowering and code generation for them. The range bounds are
  intended to be evaluated once, left to right, and iterated half-open;
  that is future lowering/semantics, not parser behavior.

The executable stack through **#37 is already merged** at `e2ca42a3`, but that work
is in the **C frontend**, not these L modules:

| Operation | Stage 0 C compiler | L-written syntax drivers |
| --- | --- | --- |
| Parse supported replacement forms | Yes | Yes, with the contracts below |
| Resolve imports, names, types and visibility | Yes | No |
| Evaluate constants, allocate input storage and generate code | Yes | No |
| Run the supplied program | Yes | No; successful syntax checks return 0 |

Stage 0 supports scalar and nominal aggregate `let`/conditional values, int/bool
name-first constants, transparent primitive aliases, reopened namespaces, checked
nominal enums and named-field value records. Record values run in written field
order. Value expressions accept int/bool/byte/string/enums and records/structs, not void or
whole-array results, and remain runtime-only. Aggregates use existing by-value
slots and branch temporaries, not references to lexical cells. This extends the
merged #37 snapshot. The L parser contracts below were later extended by
PR #62 (separate-signature expression bodies) and #63 (`do`
bodies, `var` locals, range loops and Nix-style `while`).
Aggregate globals, aggregate arrays and nested aggregate fields are still
unsupported. The [executable contract](../../README.md#first-executable-replacement-subset)
has the details; this file documents how the parsers record syntax.

The C parser treats `alias` and `record` as contextual words. The L replacement
parser has its own keyword handling, described below. Do not infer identical
lexical rules just because the spellings look the same.

Static typing, eager left-to-right evaluation and the
[module rules](../../spec/module-system-v0.1.1.md) stay intact. Nix-like syntax
does not imply lazy or dynamic semantics. These ASTs are provisional in-memory
contracts, not serialized formats or compatibility promises. Bytecode stays
**1.11**. Adding enum/struct declarations to the legacy file parser remains
deferred behind replacement work; Stage 0 already supports them.

## Build and run

For the syntax drivers, run from the repository root:

```sh
make
make stage1
./build/l run build/stage1-lexer.lbc < examples/answer.l
./build/l run build/stage1-lexer.lbc < bootstrap/stage1/lexer.l
printf 'a = f(1, 2) + -3' | ./build/l run build/stage1-expression.lbc
printf '{ int sum=0; for(int i=0;i<3;i++) sum=sum+i; return sum; }' | ./build/l run build/stage1-statement.lbc
printf 'module app.main; import std.io; import app.types::{Pair as P,};' | ./build/l run build/stage1-header.lbc
./build/l run build/stage1-function.lbc < examples/answer.l
printf 'module app.main; pub using Count=int; namespace math{pub Count answer(){return 42;}}' | ./build/l run build/stage1-function.lbc
printf 'module app.data; pub const int answer=42; namespace buffers{static byte data[8];}' | ./build/l run build/stage1-function.lbc
printf 'module app.main; int main(){return let value:int=42; in value;}' | ./build/l run build/stage1-binding.lbc
node tests/stage1.mjs ./build/l
node tests/stage1-expressions.mjs ./build/l
node tests/stage1-statements.mjs ./build/l
node tests/stage1-headers.mjs ./build/l
node tests/stage1-functions.mjs ./build/l
node tests/stage1-bindings.mjs ./build/l
```

Alternatively run the driver directly from source:

```sh
./build/l run bootstrap/stage1/main.l \
  --manifest bootstrap/stage1/package.json < examples/answer.l
```

The lexer driver reads raw stdin bytes. On success it says nothing and returns 0.
Lexical errors and input overflow print a diagnostic to stderr and return 65;
reported stream errors trap with 70. `module missing; return` intentionally passes:
the tokens are fine, even though this is not a valid program. This driver does not
resolve modules or check grammar, types or an entry point.

The separate expression driver accepts exactly one expression, without a trailing
semicolon. It also produces no output on success (0), reports syntax/input-limit
errors on stderr (65), and retains stream-trap behavior (70). Run it from source
with `bootstrap/stage1/expression_main.l` and the same manifest. It does **not**
evaluate expressions, resolve names or check types: `1 + true`, `unknown(42)` and
the boundary magnitude `2147483648` are syntactically accepted. The later semantic
checker must enforce the integer boundary's use under unary minus, as Stage 0 does.

The statement driver (`bootstrap/stage1/statement_main.l`, with the same manifest)
checks exactly one statement or block. It uses the same 0/65/70 success, diagnostic
and stream-trap conventions. Blocks, expression/empty statements, `if`/`else`,
`while`, `for`, `return`, `break`, `continue`, and `switch` labels are supported.
Local scalar/array declarations are supported, including declaration initializers
in `for` headers. Statement sequences must be wrapped in a block; full source files
with modules/functions are not accepted.

Keep the syntax/semantics boundary in mind: `break;` outside a loop, non-bool
conditions, unknown names and duplicate switch labels can all parse. Input loops
and calls are **never executed** by the driver.

The header driver (`bootstrap/stage1/header_main.l`, with the same manifest)
checks a module declaration followed by zero or more imports and EOF. It uses the
same 0/65/70 conventions. Dotted paths, module aliases, selective imports, qualified
selected names, selective aliases and optional trailing selection commas follow
the existing Stage 0 grammar and the normative module specification. Empty
selection lists and wildcard imports are rejected. Top-level bodies are rejected
as trailing input: this driver does **not** check complete source files.

The function-file driver (`bootstrap/stage1/function_main.l`, with the same
manifest) accepts a module/import header followed by function definitions,
`extern` declarations, aliases, module constants, static scalar/array declarations
or namespaces containing those declarations, then EOF.
Empty files after the header and empty namespaces are accepted.
`pub`, primitive/qualified result
and parameter types, and optional `const` parameters use existing Stage 0 syntax.
Arrays/default initializers/trailing commas are not supported in parameter lists;
non-extern functions require block bodies. Structs and enums
are not supported by this slice, including inside namespaces. The driver uses the same
0/65/70 conventions and never invokes the input's `main`, follows its imports,
executes its bodies, or requires a semantic entry point. The example above checks
`answer.l`'s syntax and returns 0, not its program result.

The manifest explicitly registers the `l.compiler` and `std` roots and the compiler
package's direct standard-library dependency. Nothing is implicitly searched.
The Nix package installs this directory under `share/l/bootstrap/stage1/`, together
with the stdlib at the relative location required by its manifest.

## Current scanner contract

`lexer.l` owns one scanner. It is a compiler internal, not a standard-library API.
Its implementation uses the existing module, enum, struct and static-array syntax.

- `reset()` discards the logical input and opens a fresh load phase.
- `append(byte)` accepts bytes until the 65535-byte capacity is reached. It returns
  false without changing the input when full or after scanning has started.
- `next()` seals the input and returns one `Token`. Comments and whitespace are
  skipped. EOF repeats without moving; the first error is sticky and also repeats.
- `rewind()` resets scanning and errors while retaining the source. It does not
  reopen sealed input for appending. `reset()` is required to load another source.
- `source_byte(index)` returns the original byte as an int, or -1 outside the
  logical input. It remains available after EOF or an error.
- `text_byte(index)` returns a decoded byte from the current `Text` token, or -1
  outside its logical decoded length. Those bytes expire at the next `next()`,
  `rewind()` or `reset()`. Errors expose no partially decoded string.

Each token has its kind, zero-based byte offset, raw source length, one-based line
and column, nonpositive decimal magnitude, decoded string length and error kind.
Only LF advances the line; tabs and CR each advance the byte column by one.
Quoted-token spans include quotes and escapes, while `text_length` counts decoded
bytes. Errors point to the opening token/comment; their raw span includes consumed
input up to detection. The unconsumed identifier suffix of an invalid integer is
not part of that span.

Integer magnitudes are stored as **minus the written decimal value**, allowing
`2147483648` to be represented as `-2147483648` using only an existing 32-bit int.
Signs are separate tokens. The later semantic checker must decide where that boundary
magnitude is legal; the lexer does not accept it as an ordinary positive int value.

ASCII identifiers, decimal literals, comments and literal-backed string escapes
match Stage 0's lexical subset. The scanner additionally recognizes replacement
keywords `let`, `in`, `var`, `then`, `record`, `alias` and the adjacent `->` token
for signatures. `=>` remains lexable for diagnostics/models, but is not part of
replacement syntax. Legacy parser cursors temporarily expose those six keywords as names
to keep existing bootstrap inputs usable; the replacement parser reserves them
in both headers and bodies. This compatibility is migration scaffolding, not a
permanent second source grammar. Comments are non-nesting and may
contain high bytes, but not NUL. A `#` line comment is trivia like
`//`: it runs to the next LF (in CRLF, the CR is consumed as comment
content before that LF) or to EOF, and a NUL inside it is invalid,
as in the other comment forms. `#` inside a string literal is string
content, not the start of a comment: trivia is skipped only between
tokens. This matches Stage 0's spelling; Stage 1 now skips the same
trivia and emits no token for it. Raw string contents must be
printable ASCII; escapes preserve all 256 byte values. Error kinds
are internal diagnostics, not a serialized token or compiler-artifact
format.

## Current expression parser contract

`expressions.l` is another internal module, with no serialized AST format or new
standard-library API. It supports the existing expression syntax: literals,
qualified names, grouping, prefix `+`/`-`/`!`, all binary operators, right-associative
assignment, calls, positional struct literals, field/index access, postfix updates
and `int(...)`/`byte(...)` conversions. Calls reject a trailing comma; struct
literals permit one, matching Stage 0. Syntax acceptance does not imply semantic
validity (for example, assigning to a literal is not type/lvalue checked here).

Load bytes through the existing lexer API, then call `expressions::parse()`:

- Parsing rewinds the source and rebuilds its arena. It returns a root node ID or
  -1 on failure and requires EOF after the expression.
- `node_count()` and `node(id)` expose the complete successful tree. IDs are
  zero-based; -1 means an absent child. An invalid ID returns an `Invalid` sentinel
  with zero metadata and absent children. Failed parses expose no partial nodes.
- `diagnostic()` returns the first encountered error, its byte span and location,
  plus the lexer error kind for a lexical failure. Diagnostics are streaming;
  their precedence need not match Stage 0's full-file lexical prepass.
- Repeating `parse()` replays the same input and resets both failures and storage.
  Loading another input requires the lexer's `reset()` as before. Node IDs expire
  at the next parse/begin or source replacement; they are not generation-checked handles.

Each `Node` contains an integer `kind` and `op` tag (from the module's `kind`/`op`
namespaces), an associated token's start/length/line/column, `value`, `text_length`,
and `left`/`right`/`next` links. Operator nodes refer to the operator token; calls,
struct literals and indexes refer to their opening delimiter; fields refer to the
field identifier. These spans are **not whole-expression spans**. Grouping is
discarded, while unary minus is retained rather than evaluated or folded.

- `Integer.value` retains the lexer's nonpositive decimal magnitude; `Bool.value`
  is 0/1. Legacy expression kinds otherwise use zero. Replacement-only `Type` and
  `Binding` nodes use the tags described below.
- Qualified names use a `right` chain of individual `Name` segments.
- Calls/struct literals use `left` for the callee/type expression and `right` for
  the first argument. Argument roots use `next` to link siblings. Other `next`
  links are absent. Index nodes use `right` for the index expression.
- String bytes are copied before advancing the lexer. `text_byte(node, index)`
  returns a retained decoded byte, or -1 outside that text node. Rewinding or
  advancing the lexer does not replace those copies; parsing again does.

The statement parser needs to parse more than one expression without throwing
the earlier nodes away. It uses these internal streaming operations:
`begin()` resets the expression arena/cursor, `current()` exposes the current
token, `consume(kind)` advances a matching token, and `parse_next()` parses an
expression without requiring EOF. They retain multiple roots in one arena.
Balanced `enter()`/`leave()` calls share the syntax-depth budget. Streaming callers
must check diagnostics and call `discard()` on failure; unlike standalone
`parse()`, intermediate streaming operations are not whole-input transactions.
`statements::parse()` owns that transaction and hides both arenas on failure.

## Current statement and local-declaration contract

`statements::parse()` rewinds the loaded source, resets both syntax arenas, and
returns a statement root ID or -1. It requires EOF after that one statement.
`node_count()`, `node(id)` and `diagnostic()` follow the expression parser's
checked-access/replay conventions. Invalid statement IDs produce zero token
metadata and -1 for all child/expression links. Failed parses expose no partial
statement or expression nodes. IDs expire at the next parse/source replacement.

Statement and expression IDs belong to **different arenas**. An integer ID is not
enough to tell you which one to index; follow the field's contract:

- `expression` refers to an expression-statement value, return operand, switch
  selector or case label in `expressions.l`.
- `condition` refers to an if/while/for condition. For loops additionally use
  `init` and `step` as expression IDs; omitted header expressions are -1. A
  declaration initializer instead uses `declaration` as a statement ID and leaves
  `init` at -1. These initializer forms are mutually exclusive.
- `body` is a statement ID: a block's first child, a control statement's body, a
  switch's first label, or a label's first child. `other` is an if's else branch.
- `next` links block/label-body siblings or switch labels. Empty case chaining
  and fallthrough structure are preserved, without executing dispatch.
- Replacement/`do`-body parsing additionally produces `RangeFor` nodes (see
  the binding-file contract below): `declaration` is its counter
  `Declaration`, `range_start`/`range_end` are expression-arena bound IDs, and
  `body` is its block. Legacy statement parsing does not produce them.

Nodes have an integer `kind` tag and the associated opening/keyword token's
start/length/line/column; expression statements refer to their first token.
These are not whole-statement spans. All absent links are -1. Diagnostics carry
the statement error plus underlying expression/lexer errors where applicable;
the first detected error is preserved. All these interfaces remain internal,
with no serialized statement or AST format.

Internal statement streaming operations compose function bodies: `begin()` resets
the statement arena/diagnostics and shared expression arena/cursor; `parse_next()`
parses one statement without requiring EOF or resetting storage; `discard()` hides
both arenas while retaining diagnostics. Streaming callers own rollback and must
check diagnostics. `primitive(lexer::Kind)` exposes the existing primitive type-tag
mapping to the function parser. These are provisional compiler internals.

### Local declarations

The existing Stage 0 declaration grammar is recognized: an optional `const`, a
primitive or qualified named type, one variable name, and either `= expression;`
for scalars or `[expression];` for arrays. Scalars require an initializer; array
initializers, empty array lengths, multidimensional arrays and comma-separated
declarators are rejected syntactically. `int(...)`/`byte(...)` remain conversion
expressions, while a qualified name followed by another identifier is a named-type
declaration. This disambiguation is one-pass: no source rewind or decoder snapshot
is needed.

A `Declaration` node keeps the original fields and additionally records:

- `declared_type`: an integer tag in `type_kind` (`Int`, `Bool`, `Byte`, `String`,
  `Void`, `Auto` or `Named`; `Invalid` on non-declaration nodes).
- `type_name`: an expression-arena `Name` chain for a named type, otherwise -1.
- `name_start`/`name_length`: the variable identifier's raw source span.
- `immutable`: whether `const` was written.
- `expression`: the scalar initializer, or -1 for an array.
- `array`: the length expression, or -1 for a scalar.

For legacy/C declarations its associated token is the leading `const` or
type token; a `var` declaration uses the `var` token, and a `RangeFor`
counter `Declaration` uses the counter name token. Non-declaration nodes
have zero name metadata, false `immutable`, and absent `type_name`/`array` links.
The `declaration` link is used by `For` nodes (including `var` initializers
in replacement/`do`-body parsing) and by `RangeFor` counter declarations.
Type references and array lengths also consume expression-arena nodes and
participate in whole-parse rollback.

Types, inference, visibility, duplicate bindings, constant array lengths, element
restrictions and readonly writes are **not checked**. For example,
`void value=1;` and `int items[true];` are syntactically accepted here but are not
valid typed Stage 0 programs. The driver does not allocate or initialize input
arrays, run initializers, or execute loop bodies.

Internal prefix operations `parse_name()`, `parse_from_name()` and
`parse_from_conversion()` let the statement parser distinguish declarations from
expressions without losing postfix/binary operators. Captured starting tokens
preserve the original location when the shared syntax-depth limit is exceeded.
These are provisional compiler-internal operations, not standard-library APIs.

## Current module/import header contract

`headers.l` uses the shared expression cursor, but allocates only header nodes:

- `parse_prefix()` rewinds the loaded source, resets the header and expression
  arenas/cursor, and parses one module declaration followed by consecutive imports.
  It leaves the first non-import body token in `expressions::current()`. This is a
  handoff boundary, **not validation of the remaining body**. The one-token
  lookahead can detect a lexical error at that boundary; later body errors are not
  scanned. Subsequent expression parsing does not change the header arena.
- `parse()` uses the same prefix parser but additionally requires EOF. A repeated
  module declaration at the header boundary is rejected by both entry points.
- On failure, both the header and expression arenas are hidden. `diagnostic()`
  preserves the first detected error's raw span, line/column and lexer error kind.
  Repeating either parse entry point replays the source and resets diagnostics.
- `node_count()` and `node(id)` expose successful nodes. Invalid IDs produce an
  `Invalid` node with zero metadata and absent (-1) links. IDs expire at the next
  header parse or source replacement; they are not generation-checked handles.

The separate **2048-node header arena** stores `Module`, `Import`, `Selection`
and `Name` integer tags in `kind`. Each `Node` has start/length/line/column metadata
and four links (`path`, `alias`, `items`, `next`), all in that same arena:

- A `Module` root's `path` is a `Name` chain, and `items` is its first `Import`.
- An `Import`'s `path` is its dotted module-name chain; `alias` is the optional
  explicit alias `Name`; `items` is its first selective `Selection` or -1.
- A `Selection`'s `path` is its `::`-qualified name chain; `alias` is an explicit
  rename or -1. With no rename, the eventual binding is the path's final segment;
  the parser does not synthesize a second name node.
- `Name.next` links path components. `Import.next` and `Selection.next` link their
  respective sibling lists. Other links are absent. The token metadata belongs
  to `module`/`import`, the selection's first identifier, or each name segment;
  spans are not whole-declaration spans. Names refer to the original source bytes.

All path/list parsing is iterative, without recursive syntax-depth growth. Node
exhaustion is a seed resource diagnostic, not a language restriction. No header
AST format or new standard-library API is introduced.

Parsing an import does not open a file. There is no package lookup, canonical-path
check, dependency graph, alias-uniqueness check, binding resolution, visibility
check or cycle detection here. Conflicting imports can be syntax-valid. The
header-only parser also cannot check placement inside a body it never parsed.
Those whole-file and semantic jobs still belong to Stage 0.

`headers::discard()` exposes the existing header/expression rollback operation to
the enclosing file parser; it retains the header diagnostic.
`parse_replacement_prefix()` is the migration parser's internal variant: it enables
replacement keyword handling before scanning the header, retaining the same
module/import grammar and source-order rules.

## Current function-file contract

`functions::parse()` rewinds the loaded source, resets all four syntax arenas and
their diagnostics, parses the header and all supported declarations,
and requires EOF. It returns a `Module` root in the **function arena**, or -1 on failure. A
header-only file is syntax-valid. The parser rejects misplaced module/import
declarations after functions or inside namespaces. It performs no entry-point, duplicate/overload,
binding, visibility, type, return-flow, lvalue, or extern-implementation checks.
For example, unknown named types, `void`/`auto` parameters, duplicate signatures,
and `break` outside a loop remain syntax-valid.

The separate function arena permits **1024 nodes** (including the root,
namespaces, parameters, aliases and globals), with **256 functions** per file.
Other declaration kinds do not count as functions. Header, statement and expression
arenas retain their existing limits; their budgets cover the entire file, **not
each function separately**. Named declaration types also use expression
`Name` chains. Function headers are parsed iteratively, without an extra shared
syntax-depth level. Each active namespace uses one level of the same **48-level**
budget as nested statements/expressions. Thus 48 nested empty namespaces fit, or
47 around an empty function block; the next level reports a normal diagnostic.

Each function `Node` records its integer `kind` (`Module`, `Function`, `Parameter`,
`Namespace`, `Alias`, `Constant`, `Static`),
associated token's start/length/line/column, `declared_type`, `type_name`,
`name_start`/`name_length`, `exported`, `external`, `immutable`, and the links below:

- A `Module`'s `header` is a **header-arena ID**, and `items` is its first
  **function-arena** declaration. Other type/name metadata is empty.
- A `Function` records its result type using `statements::type_kind` and an
  optional **expression-arena** `type_name` chain. The name span refers to its
  identifier; `exported`/`external` record `pub`/`extern`. `items` is the first
  **function-arena** `Parameter`; `body` is a **statement-arena** block or -1 for
  an extern declaration. `immutable` and `header` are unused.
- A `Parameter` uses the same type/name fields, with `immutable` recording `const`.
  Other flags/links are empty apart from its sibling `next`.
- A `Namespace` records its single identifier in `name_start`/`name_length`;
  `items` is its first nested supported declaration. Other type/flag/link
  fields are empty apart from its sibling `next`. Its associated token is the
  leading `namespace` keyword.
- An `Alias` records its target type in `declared_type` and an optional
  **expression-arena** `type_name` chain. Its own identifier is recorded by
  `name_start`/`name_length`, and `exported` records `pub`. `external`/`immutable`
  are false; `header`, `items` and `body` are absent. The associated token is the
  leading `using` or `pub`; `next` links sibling declarations.
- A `Constant` or `Static` records its written type/name and `exported` flag.
  `immutable` is true for a module constant and false for static storage;
  `external` is false. `expression` is a scalar initializer's **expression-arena**
  ID, or -1 for an array. `array` is a static array length's **expression-arena**
  ID, or -1 for a scalar. `header`, `items` and `body` are absent.
- Other node kinds have absent `expression`/`array` links. All previous fields
  retain their meaning; these two appended links are internal AST data, not a
  new serialized format.
- `next` links sibling declarations or parameters; the root's `next` is absent. Metadata
  belongs to the leading modifier/type token, not the full declaration span.

All absent links are -1; unused type/name fields are `Invalid`/zero and flags are
false. `node_count()`/`node(id)` provide checked access; invalid IDs return an
`Invalid` sentinel with zero metadata and absent links. IDs expire at the next
file parse or source replacement. The arenas have different ID spaces.

Any file failure hides **all four arenas**, including earlier successful headers,
signatures, bodies and retained strings. `diagnostic()` records the first file,
header, statement or expression failure with nested error kinds, lexer error and
source location. Replay resets every failure and arena. Diagnostics still reflect
streaming detection rather than Stage 0's full-file lexical prepass.

### Namespace syntax and limits

The existing `namespace name { declarations }` grammar is supported, including
nesting and reopening. A namespace name is one identifier, not a dotted or
`::`-qualified path; namespaces have no trailing semicolon. `pub namespace` is
rejected because namespaces do not change declaration visibility. `pub` on each
contained exported declaration is recorded independently; it is not inherited. Module/import
declarations are rejected at namespace scope, matching the normative module rules.

Reopened namespaces remain **distinct syntax nodes in source order**. No logical
scope merge, qualified-name synthesis, duplicate detection, name lookup or
visibility enforcement occurs. Later semantic analysis must implement the
namespace scope and reopening rules. All syntax arenas and the 256-function count
remain shared across nested/reopened namespaces; entering a namespace does not
reset any budget. A failed nested parse hides all earlier file nodes and strings.

### Type-alias syntax and limits

The existing `[pub] using Name = Type;` grammar is supported at module and
namespace scope, not in function bodies. Alias names are single identifiers;
targets use the same primitive/qualified type syntax as signatures. Arrays,
function calls/conversions and `const`-qualified targets are not part of that type
grammar. Named targets retain their written `Name` chains without being followed.

An alias uses one node in the shared 1024-node declaration arena. Named target
segments consume the shared 2048-node expression arena, including when aliases
appear after function bodies or in reopened namespaces. Aliases do not consume
the function count or introduce another syntax-depth level. Exhaustion still
hides all four arenas and preserves the first diagnostic.

Alias expansion, forward-reference resolution, cycle detection, duplicate-name
checking, visibility and target-type validity are **not checked**. Self-referential,
mutually recursive, unresolved, repeated, `void` and `auto` targets are recorded
syntactically; semantic analysis must decide their validity. Nothing is evaluated
or recursively expanded by this parser.

### Module constants and static-storage syntax

The existing `[pub] const Type name = expression;` and
`[pub] static Type name = expression;` forms are supported at module/namespace
scope. Static arrays use `[pub] static Type name[expression];` and cannot have an
initializer. Scalars require an initializer. Module-constant arrays, empty array
lengths, multidimensional declarations, comma-separated declarators and combined
`static const` modifiers are not in this Stage 0 grammar. Local `const` declarations
still use the separate statement arena; local `static` declarations are unsupported.

Global nodes belong to the shared declaration arena; named types, scalar
initializers and lengths use the same expression arena as bodies and aliases.
They do not consume the function count. Namespace and expression parsing share
the depth budget: a bare initializer/length uses one level, so 47 surrounding
namespaces fit, not 48. On failure, all four arenas are hidden, including earlier
globals and retained strings. Metadata refers to the leading `pub`/`const`/`static`
token, not a whole-declaration span.

No constant folding, initializer evaluation, type/name checking, array-length
evaluation, storage allocation, initialization or readonly-write enforcement is
performed on input. Nonconstant expressions, unknown names/calls, duplicate
bindings, and invalid typed forms such as `const void value=1;` or
`static int items[true];` can be syntax-valid here. These are **not claims of
semantic acceptance**. The parser's own bounded arenas are its implementation
storage, not storage allocated for the parsed program.

These ASTs remain provisional and are not serialized. Parsing the driver itself
or an I/O/infinite-loop example only checks syntax; it is not self-hosting or input
execution. Stage 0 still compiles and runs the parser implementation.

## Replacement binding-file contract

`bindings.l` and `binding_main.l` parse **replacement-syntax** files. Stage 0 still
compiles their bootstrap implementation. This driver records syntax; it does not
compile its input or connect these arenas to a backend. The C frontend separately
executes the supported replacement subset described in the README.

The replacement file grammar combines C-style functions, selected name-first
bindings and C-style struct declarations:

```text
module app.main;
import app.types as types;

pub answer: int = 42;
pub int add(int a, int b) { return a + b; }
int main() {
  int value = add(20, 22);
  return let var saved = value; in saved;
}
```

Top-level constants require a written type. C-style functions use `[pub] Type name([const]
Type parameter, ...) { statements }`, without a trailing semicolon. Parameters/results
use the same primitive/qualified written types as bindings and fields. Named result
types are distinguished from name-first bindings without backtracking or retaining
extra name nodes for ordinary binding identifiers. No parameter defaults,
array/pointer/variadic signatures, `(void)` shorthand or prototypes without
`extern` are added. Empty parameter lists use `()`. External declarations keep
the same signature grammar with leading `extern` and a trailing `;`, not a body.

Nix-style expression-bodied functions use adjacent signatures and definitions:

```text
pub add: int -> int -> int;
add = a: b: a + b;
main: () -> int;
main = add 20 22;
```

The last written type is the result. The definition repeats the exact signature
name and supplies one `name:` per parameter, in signature order. `()` is required
for a zero-parameter signature. In the expression body, `f arg1 arg2` puts both
arguments in one call, application binds above infix operators, and `f ()` calls
with no arguments. Group nested calls, conditionals, `let` and unary operands
when passing them as arguments. Field and index tails bind to an argument unless
the application is grouped or was a zero-argument call. There is no comma
separator in application. C-style bodies and initializers keep `f(...)`.
Arity at call sites, name resolution and types are not checked by this driver.

### Imperative `do` bodies and name-first `var` locals

A separate-signature definition may use an imperative body instead of an
expression body. Its colon parameters are followed by `do` and a block, and
the definition ends with `;`:

```text
pub count: int -> int;
count = n: do {
  var total: int = 0;
  for (var i = 0; i < n; i++) {
    total = total + i;
  }
  return total;
};
```

`do` is recognized only as a definition body or after `:` in a Nix-loop
body (`do_body`); it is not a general block expression. The block uses the
existing statement grammar in replacement-expression mode, plus the `var`
locals and Nix loops below. A
`Function` node keeps `separate_signature` true and adds `imperative_body`
true; its `body` link is then a **statement-arena** block. An expression-
bodied Nix definition has `imperative_body` false and an expression-arena
`body`. C-style definitions have both flags false and a statement-arena
`body`. Stage 0 executes these bodies; this parser does not.

Inside a `do` body, a statement (or `for` initializer) may use the
name-first local form `var name = expression;` (inferred) or
`var name: Type = expression;` (annotated). It is recorded as the existing
`Declaration` node: `declared_type` is `Auto` when no type is written, or
the written type's tag (with a `type_name` chain for a named type);
`expression` holds the required initializer, `array` is -1, and
`immutable` is false. Only the scalar form is added: no array-length form.
In a C-style header, `for (var i = 0; condition; step)`, the `For` node's
`declaration` link holds that node and `init` stays -1, as for other
declaration initializers. This is distinct from `var` in a `let` binding.
The form is not added to C-style bodies or parameter lists, and inference,
scope and mutability are not checked here.

### Range loops

Inside a `do` body, `for name in start..end: do { statements }` is recorded
as the new statement kind `RangeFor` in the statement arena. The counter is
a single identifier; there is no written type or step expression in this
form. The `do` block is required, even when empty. Its node fields are:

- `declaration`: the statement-arena `Declaration` node for the counter,
  recording its name span with `declared_type` `Int` and no initializer.
  The bounds are not stored on that node.
- `range_start` / `range_end`: expression-arena IDs of the start and end
  expressions, split by the `..` token.
- `body`: the **statement-arena** block after `do`.

Other links are absent (-1), apart from the usual sibling `next` link. The
associated token is `for`. Stage 1 does not lower or run the loop: bounds
are not evaluated (once, left to right, before the counter is bound),
half-open iteration `start <= counter < end` is not performed, and the
counter's scope, mutation, `break` and `continue` are not implemented.
Those remain future lowering/semantics matching Stage 0.

### Nix-style `while` loops

Inside a `do` body, `while condition: do { statements }` and the grouped
spelling `while (condition): do { statements }` reuse the existing
`While` node: `condition` holds the condition expression ID and `body`
holds the statement-arena block after `do`. The block is required, even
when empty. A group may also be the left operand of a longer condition,
as in `while (n + 1) < 4: do { ... }`.

For an ungrouped condition, the parser reads one full expression and then
requires `: do { ... }`. For a grouped condition, a `:` right after the
group selects the Nix form. Otherwise a non-`+`/`-` infix or postfix token
extends the condition unconditionally (no scan) and then requires that
colon. The two remaining ambiguous openings are decided by token-only
lookahead with no speculative AST allocation, restoring the scanner state
including a snapshot of any pending decoded text:

- `{` after the group: `lexer::while_brace_continues` skips the balanced
  brace group to its first matching `}` and gates on the following token
  (a colon, a field/index/postfix tail, or an operator including `=`).
  Only then does it seek a top-level `:` before a top-level `;`, EOF, an
  invalid token, or an unmatched closing delimiter, tracking
  `()`/`[]`/`{}` nesting and `let`/`in` bindings. With no gate or no such
  colon the brace group is a plain C block, so it cannot borrow a later
  loop's colon.
- An application argument or `+`/`-` after the group:
  `lexer::colon_before_semicolon` seeks a top-level `:` under the same
  tracking and stop rules.

With no continuation and no scanned colon, the legacy C form is unchanged:
a parenthesized condition followed by any statement, so
`while (condition) { ... }` stays a C-style block. C-style `while` remains
valid in both body styles. This parser does not check that the condition
is bool, re-evaluate it, or execute the body.

### Conditional expression statements

Inside a `do` body, `if cond then expr else expr;` may be used as a
statement. It is recorded as an ordinary `Expression` statement whose
expression is the conditional-expression tree (`Conditional` over
`Branches`); the result is discarded, and the trailing `;` is
required. The `else` branch is mandatory, unlike C-style `if`.

Statement-start `if` is ambiguous with C-style `if (cond) stmt`, so
in a `do` body the parser first asks the lexer token-only lookahead
`lexer::if_expression_ahead` whether this is the expression form. The
lookahead scans tokens only, restores the scanner state (including a
snapshot of any pending decoded text), and builds no speculative statement
or expression nodes; the selected form is then parsed once. Outside a
`do` body nothing changes:
statement-start `if` still selects C-style syntax there.

Stage 0 supports and executes this form, evaluating the condition
once, running only the selected branch, and discarding its result.
Stage 1 does none of that: it does not check that the condition is
bool or that the branches match, does not evaluate either branch,
and does not implement the discard. Both branch trees are retained,
so `if 1 then "wrong" else false;` is syntax-valid here, as with
conditional expressions in other positions.

### Indexed call statements and named arrays

In a `do` body, `consume values[i];` is an `Expression` statement
holding an ordinary Nix-mode application `Call` tree: `left` is the
callee `consume`, and `right` is its single argument, the index
expression `values[i]`. There is no parenthesis or comma form here;
application syntax is the existing one.

That exact single-argument shape is also how a named-type array
declaration is written: `Name name[index];`. Plainly, the gate is wider
than that shape: in a `do` body a non-`const` `Name name...` statement
takes the Call path whenever the token after the second name is not
`=`, with no index check. So `Buffer values[32];` parses as a `Call`
at syntax level, not as a `Declaration` node, and so does a bare
`Buffer values;`. Stage 0 parity: the later semantic phase reinterprets
that shared shape, as a declaration when the first name resolves to a
type or as a direct call when it resolves to a function. Stage 1
performs no such reinterpretation: no name resolution, arity check,
array allocation, or length/type check. An `=` immediately after the
second name (`Name name = expr;`) is a different shape and remains a
`Declaration` node, as before, as does a `const` named declaration (the
immutable branch runs first). Primitive-keyword arrays such as
`int values[32];` are likewise unchanged `Declaration` nodes. A named
array with `=` after its bracket (`Buffer values[32] = expr;`) takes
the Call path instead.

Stage 1 implements none of the semantics of these forms: no name
resolution (including no declaration-versus-call reinterpretation
of the indexed shape), type/inference checks, evaluation, loop
lowering or code generation. Expression-bodied functions and all
legacy C-style syntax above are unchanged.

C-style bodies compose the existing statement parser in replacement-expression
mode: blocks, `if`/optional `else`, `while`, `for`, `switch`/`case`/`default`,
`break`, `continue`, bare/value `return`, expression statements and C-style local
declarations. Locals are mutable by default, with explicit `const` readonly intent;
scalar initializers remain required. Local arrays retain the existing single-length,
zero-initialized syntax and reject explicit initializers. Types, lengths, readonly
writes, return flow and control-flow contexts are not checked. This is not full C,
and does not introduce pointers, implicit conversions or unspecified argument order.

`let/in`, Nix conditional expressions and named record literals can
occur in return values, conditions, loop headers, calls and
initializers. Outside a `do` body, statement-start `if` selects
C statement syntax, so a discarded Nix conditional there must be
parenthesized; inside a `do` body the bare conditional-expression
statement above is also available. `return if ready then 1 else 0;`
needs no such grouping. The superseded
`name = (arg: Type): Result => expression;` form is rejected, not retained as a
second function-definition grammar.

Local bindings inside `let` may omit `: Type`, but require `= expression;`.
`var` marks a mutable local; plain locals are immutable. Empty binding lists and
nested `let/in` expressions are syntax-valid. The body after `in` is a full
expression; grouping bounds its extent when it is used before another operator.
Existing scalar expressions, qualification, conversions, field/index access and
update/assignment syntax can be recorded, but positional legacy struct literals
are rejected in this mode.

The intended binding semantics are **eager and sequential**. This parser records
source order, names, written types and mutability; it does not implement scope
resolution, inference, type/readonly checks or evaluation. Unknown names/calls,
duplicate/forward local bindings, invalid written `void`/`auto` types, mutation of
plain bindings and nonconstant top-level initializers may be syntax-valid here.
These are not semantic acceptance claims. No input initializer, function or
import is executed, and no input program storage is allocated.
Nested function values/definitions are not declarations in these replacement
slices. Statics, module static arrays and external functions keep their C-style
spellings below; name-first enums and C-style structs are separate declaration nodes.

### Static storage and external functions

Static storage uses `[pub] static Type name = expr;` or
`[pub] static Type name[length];` at module/namespace scope. Scalar initializers
are required; arrays have exactly one explicit length expression, require `]`
and reject `= expr` initializers. The type is written first, using the same
primitive/qualified grammar as other written types. This does not add local
statics, `static const`, multidimensional arrays or name-first static syntax.

External functions use `[pub] extern Type name([const] Type parameter, ...);`.
The `extern` marker is required for a standalone signature; ordinary C-style
definitions still require their block. External declarations require `;` and reject a body,
default parameters, array/pointer/variadic signatures or external variables.
Leading parameter `const` keeps the same readonly-intent metadata as definitions.

```text
module app.storage;
pub static int value = 42;
static byte buffer[32];
pub extern int read(const byte value);
int main() { return value; }
```

Both forms keep the legacy Stage 0 spellings verbatim. Intended static lifetime,
zero-initialized arrays, constant scalar initialization and extern binding remain
semantic/runtime work: **no input storage is allocated/initialized, expression
evaluated, size/type/visibility checked or extern implementation resolved**.
Unknown/nonconstant values, invalid lengths/types, duplicate/conflicting signatures
and non-I/O externs can remain syntax-valid data, not semantic acceptance.

Each static uses one declaration node plus a written `Type` and initializer or
length in the shared expression arena. There is no extra static-count budget
beyond the existing 1024-node declaration arena. External functions count toward
the same 256-function cap as definitions; parameters share the declaration/type
arenas but externs consume no statement nodes or body depth. Namespaces do not
reset any count/storage. Static expressions consume their ordinary expression
depth; external signatures add no depth beyond active namespaces.

### Const parameters

Parameters accept one optional leading `const`, matching the existing Stage 0
C-style spelling: `int read(const int value) { return value; }`. The same qualifier
can precede primitive or `::`-qualified written types. Parameters without it remain
mutable by intended semantics; `const` records readonly intent for that parameter,
not a new type, reference/ownership mode or an overload discriminator. This parser
does not enforce writes, resolve types or compare signatures: assigning to a const
parameter or repeating const/nonconst signatures can still be syntax-valid.

Trailing/repeated qualifiers, parameter defaults and array/pointer/variadic forms
are not added. Parameter metadata refers to `const` when present and otherwise to
the written type's first token; the separate type subtree and identifier span keep
their ordinary meanings. The provisional declaration `Node` appends `immutable`,
true only for a `Parameter` with written `const`. All other node kinds and invalid
sentinels expose false. This is internal AST data, not an artifact/API format.

The modifier adds no node, type tag, function/record count or depth level. Parameter
lists still share the same declaration/type arenas across functions/namespaces.
Replay resets metadata, and failures still hide all four owned arenas.

### Conditional expressions

The replacement parser additionally accepts **`if condition then positive else
negative`** as an expression. `else` is mandatory for this form, independently of
C statement `if`/optional `else`. Nested expressions can occur in any of the three
positions, including bare nested branches. Each `else` belongs to the conditional
whose positive expression is being completed. For example:

```text
module app.choose;
int choose(bool ready) {
  return let
    value = if ready then 42 else 0;
  in if ready then value else 1;
}
```

Conditions and both branches are full expressions, so `let` bindings, calls,
conversions and operators compose without a separate statement arena. The full
negative expression extends to its enclosing delimiter: `if p then a else b + c`
places `b + c` in the negative branch. Use `(if p then a else b) + c` to apply the
operator outside the conditional. Call commas, binding semicolons and closing
delimiters bound bare conditional expressions as usual.

Stage 0 requires a bool condition and matching scalar or nominal aggregate
results, evaluates the condition once and runs only the selected branch.
**This parser does none of that checking or execution.** Even
`if 1 then "wrong" else false` can be syntax-valid. Both branch trees and their
strings are retained; malformed syntax or lexical errors in either branch still
fail parsing, even for a literal condition. `ExpectedThen`/`ExpectedElse` preserve
the first detected token span and underlying lexical failures.

### Record declarations and named literals

The approved declaration is `[pub] Name = record { field: Type; ... };` at module
scope. Field names are single identifiers; every written type and field requires
its colon/semicolon, with no default values, array suffixes or visibility modifiers.
Public record declarations record `pub`; fields keep the existing intended public-
field semantics, not inherited private/export flags.

Literals use `Name { field = expression; ... }`, with `::`-qualified names allowed.
The prefix must be a name chain, not a call, field read or other computed value.
Every field value requires its trailing semicolon, including the last. Positional
values, commas, anonymous literals, shorthand and dotted field paths are not added.
Values can contain calls, operators, `let`, conditionals and record temporaries;
field reads/indexing/calls can follow a completed literal as ordinary syntax.

```text
module app.records;
pub Pair = record { x: int; ready: bool; };
int main() {
  Pair pair = Pair { x = 42; ready = true; };
  return pair.x;
}
```

Stage 0 implements nominal identity, by-value copies and eager evaluation in
**written field order**, independently of field layout. These are not structural
types or recursive attribute scopes. This parser just keeps the syntax: it does
not match fields/types, resolve the prefix, check visibility/readonly writes or
enforce copy behavior. Empty declarations/literals,
duplicate declarations/fields, unknown/missing fields, invalid `void`/`auto` field
types and oversized initializer lists may be syntax-valid, not semantically valid.
The intended existing nonempty/scalar-field restrictions remain semantic work.

There are seed limits of **256 aggregate declarations** (records plus structs)
per file and **64 fields**
per declaration, shared with the same **1024 declaration-node** arena as functions,
parameters and constants. Record/function counts are independent and reset on
replay or failure. Named literal fields use only the shared expression arena;
their count is bounded by that arena, not checked against an unresolved record's
arity. These are parser resource limits, not new language or artifact limits.

### Enum declarations

The approved declaration is `[pub] Name = enum { Member; ... };` at module or
namespace scope. Members are single identifiers, each terminated by `;`; a member
may carry an optional `= expr` value that accepts the same full replacement
expressions as initializers, including `let`, conditionals, calls and record
temporaries. Empty member lists parse, trailing member values need their `;`,
and the closing `}` requires `;`. Stage 0's C-style spelling `enum Name {
Member, ... }` is not replacement syntax and is rejected.

```text
module app.enums;
pub Color = enum { Off; On = 1; };
int main() { return 0; }
```

Member values are expression nodes in written order, never evaluated; no member
value, duplicate/overflow or range check runs yet. Enum nodes are recorded with
their identifier span and `pub` flag; `Member` nodes keep their identifier span
and optional `body` value link. Members are siblings in the declaration arena,
one `Member` per member plus the parent `Enum` node. A seed limit of **256 enum
declarations** per file applies, shared across namespaces, resetting on replay
or failure like the record/function counts.

### Struct declarations

The second aggregate spelling is `[pub] struct Name { Type field; ... };`,
keyword-first like Stage 0 structs and separate from name-first records.
The name is a single identifier, required before `{`. Each field is
`Type name;` with the written type first — the same primitive/qualified type
grammar as record fields — and requires its `;`. Empty field lists parse;
there are no initializers, array suffixes, visibility modifiers or inline
aggregate declarations. The closing `}` requires `;`.

```text
module app.structs;
pub struct Point { int x; bool ready; };
int main() { return 0; }
```

Struct nodes share the record budget: the same **256 aggregate declarations**
per file (records plus structs combined), the same **64-field** limit, and the
same **1024 declaration-node** arena. A struct records its own identifier span,
`pub` flag and first `Field`; each `Field` keeps its identifier span and written
`Type`, parsed before the field name (unlike name-first record fields). Named
aggregate literals keep the existing `Name { field = expr; }` syntax; positional
Stage 0 literals remain rejected.
Field order, types, duplicate names and struct/enum identity are unchecked
semantic work. These are parser resource limits, not new language limits.

### Transparent alias bindings

The approved form is `[pub] Name = alias Type;` at module scope. A target uses the
same primitive/`::`-qualified written-type grammar as signatures and fields.
Aliases cannot have initializer expressions, array suffixes, call/function target
syntax or local `let` declarations. A later ordinary binding can use the alias
name in written parameter/result/local/field types:

```text
module app.types;
pub Count = alias int;
Count increment(Count value) { return value + 1; }
```

Intended semantics are the existing **transparent scalar aliases**, ultimately
resolving to `int`, `bool`, `byte` or `string`, directly or through other aliases.
This does not add nominal type wrappers, aliases to records/enums, implicit
conversions, runtime type values or executable alias initialization. **Expansion,
lookup, visibility/target validity, duplicate checking and cycle detection are not
performed**. Unknown, repeated, self/mutually recursive, `void`/`auto` and record-
named targets can remain syntax-valid data, not semantically accepted types.

An alias uses one declaration node and its written `Type` subtree in the same
expression arena as fields and bodies. It adds no depth level and does not consume
the record/function counts. Long target chains are parsed iteratively, never
followed as alias dependencies. Exhaustion still hides all four owned arenas;
replay resets diagnostics and storage. These are provisional internal ASTs, not
a serialized alias format or a source-compatibility guarantee for legacy syntax.

### Namespace bindings

The approved form is `Name = namespace { declarations };` at module or namespace
scope. Names are single identifiers, not dotted or `::`-qualified paths. The
trailing semicolon is required, including for empty namespaces. The body accepts
the same constants, functions/externs, statics, records, enums, structs, aliases and namespaces
as the module body, but not module/import headers. Namespace bindings are not expression/local values;
keyword-first `namespace Name { ... }` remains legacy bootstrap syntax only.

```text
module app.math;
math = namespace {
  pub int add(int a, int b) { return a + b; }
};
int main() { return math::add(20, 22); }
```

Namespaces retain their intended compile-time organizational meaning. They do not
create runtime objects, perform initialization, introduce imports or change member
visibility. **`pub` on the namespace itself is rejected**; each contained exported
declaration records its own `pub`, not an inherited flag. Nested and reopened
namespaces remain **distinct syntax nodes in written order**. Logical scope merging,
qualified-name synthesis, name lookup, duplicate checks and visibility enforcement
remain semantic work; even conflicting repeated members can be syntax-valid here.

Each namespace consumes one node in the same **1024-node declaration arena** and
one active level of the shared **48-level syntax budget** while parsing its body.
No arena or function/aggregate/enum count resets at entry or reopening. Thus **48 nested
empty namespaces** fit, **47 around an empty function block or constant expression**,
or **45 around a function block containing `return 0;`**.
Written types add arena nodes but no expression-depth level; aliases and aggregate
field types can occur at the deepest namespace level. Namespace exit releases its
depth level before later siblings; any failure still hides all four arenas and
retained strings with the first diagnostic preserved. These are seed parser limits,
not language limits or an executable namespace implementation.

### Arenas and node ownership

`bindings::parse()` replays input and requires EOF. It returns a `Module` root in
its own **1024-node declaration arena**; at most **256 functions** fit. Parameters
and constants use declaration nodes but do not count as functions. The shared
header and expression arenas each retain their **2048-node** limit; C-style
function bodies share the existing **1024-node statement arena**. All budgets cover the whole file;
the shared expression/statement depth remains **48**, including `let`
initializers and bodies. Iterative sibling/parameter lists add no depth level;
each active namespace body adds one.
Any failure hides all four owned arenas and retains the first diagnostic.
Diagnostics distinguish header, statement, expression/lexical and declaration failures.
Repeated parses reset both data and errors. Invalid IDs return zero metadata and
absent links; IDs expire at source replacement or any shared-parser restart.

Declaration nodes expose token start/length/line/column, identifier
`name_start`/`name_length`, `exported`, parameter-only `immutable`, function-only
`external`, `separate_signature` and `imperative_body`, and six links:

- `Module.header` is a header-arena ID; `items` is its first declaration.
- `Constant.type` is an expression-arena `Type`; `body` is its initializer.
- `Static.type` is its written expression-arena `Type`. A scalar has an initializer
  in `body` and absent `array`; an array has its length in expression-arena `array`
  and absent `body`. `items`/`header` are absent and `immutable` is false.
- `Function.type` is its written result `Type`; `items` is the first declaration-
  arena `Parameter`. C-style definitions have a statement-arena block in `body`;
  externs have `external` true and absent `body`. Nix-style definitions have
  `separate_signature` true and an expression-arena ID in `body`, unless the
  body is imperative: then `imperative_body` is true and `body` is a
  statement-arena block instead. Other kinds expose both flags as false.
- `Parameter.type` is its written `Type`; `immutable` records leading `const`.
  Parameters have no initializer. Other declaration kinds keep `immutable` false,
  including constants whose kind already records their separate intended meaning.
- `Alias.type` is its written target `Type`; `header`, `items` and `body` are
  absent. Its identifier and `pub` flag use the normal declaration metadata.
- `Namespace.items` is its first nested declaration in this same arena. Its
  identifier span is recorded normally; `exported` is false and `header`, `type`
  and `body` are absent. Reopenings keep separate nodes and child lists.
- `Record.items` is its first declaration-arena `Field`. `type` and `body` are
  absent. `Field.type` is its written expression-arena `Type`; its identifier span
  is recorded normally, with no initializer or own export flag.
- `Struct` matches the record shape except for its node kind: `items` is its first
  declaration-arena `Field`, each `Field` carrying its written `Type` and
  identifier span, and its identifier/`pub` metadata uses the normal declaration
  fields. `type` and `body` are absent.
- `Enum.items` is its first declaration-arena `Member`; `type` and `body` are
  absent on the enum node. `Member` metadata refers to its identifier;
  `body` is its optional written value expression, or absent for plain members.
  `Member.type`, `items` and `header` are absent, and members carry no export flag.
- `next` links declaration/parameter siblings. Other links are absent (-1).
  `array` is absent on nonstatics and `external` false on nonfunctions. Invalid
  sentinels expose false flags and absent links. These fields are provisional
  in-memory AST data, not a permanent API or serialized/artifact change.
  Declaration metadata refers to the leading `pub`, `static`, `extern`, `struct`, result type or binding name,
  not the whole span. Parameter metadata refers to leading `const` or its written
  type token, with a separate identifier span (in the definition for a Nix parameter).

The existing expression `Node` shape is unchanged. Replacement-only internal kinds use
the same expression arena:

- Applications reuse `Call`: `left` is the callee and `right` is the first
  argument or -1. Argument siblings are linked through `next` in written order.
  The token span points to the first argument (or `(` in `f ()`).
- `Type.value` is `expressions::type_kind` (`Int`, `Bool`, `Byte`, `String`, `Void`,
  `Auto` or `Named`). A named type has its retained `Name` chain in `left`.
- `Binding` metadata refers to its identifier. `value` is 0 for plain bindings or
  1 for `var`; `left` is its written `Type` or -1 for inferred syntax; `right` is
  the initializer. `next` links successive bindings in that `let`.
- `Let` metadata refers to `let`; `left` is the first `Binding` or -1, and `right`
  is the body. As with other expressions, a root used as a call argument can have
  a sibling `next` link.
- `Conditional` metadata refers to `if`; `left` is the condition and `right` is
  an internal `Branches` node. Its `next` can link call-argument siblings.
- `Branches` metadata refers to `else`; `left` is the positive expression and
  `right` the negative expression. Its `next` is absent. Both new conditional kinds
  have zero `value`/`text_length` and no operation tag. The container is syntax
  structure, not input allocation, a new runtime record, or a serialized format.
- Expression-arena `Record` metadata refers to `{`; `left` is the written type's
  `Name` chain and `right` the first `FieldInit`. `FieldInit` metadata refers to its
  identifier; `left` is its value, `right` is absent, and `next` links fields in
  written order. Both kinds have zero values/text lengths and no operation tag.
  Literal roots can link call-argument siblings through `next` as usual.

Retained string bytes, first-error spans and invalid-node conventions are unchanged.
`expressions::replacement()` and `parse_type()` are provisional internal migration
operations. Legacy `begin()`/`parse()` reset to legacy mode. No AST is serialized,
no standard-library API is added, and IR is **1.10** while bytecode is **1.11**.

`tests/stage1-bindings.mjs` emits independent declaration/header/expression trees
and checks every field/link, unique reachable IDs, source spans, retained bytes,
replay, recovery and all-four-arena rollback through source and serialized
execution. Generated corpora assert every new node/type kind and both mutability
forms. Exact boundaries cover declarations, parameters, functions, shared type/body
expression storage, `let` bindings and nested expression depth. The largest
declaration/parameter/let-arena fixtures use one parse per VM invocation; smaller fixtures retain replay. A
separate probe checks that replacement parsing does not leak into legacy parsing.
Conditional models additionally cover every nesting position, bare-expression
extent, operator/call/conversion/let composition, retained strings in both
branches, malformed/missing delimiters and keyword isolation. Generated mixed
trees assert nested conditionals and branch-container ownership. Exact limits
cover branch-pair allocation, arena budgets shared with earlier declarations, and
conditional-only or mixed let/conditional depth; the same 2048-node/48-level
expression limits are unchanged.
Record models check declaration/literal field ownership, all written types,
visibility, field order, name spans, retained strings, invalid forms and mode
isolation. Exact limits cover fields/records, combined record/function counts,
the declaration arena, literal expression storage, named-field types shared with
earlier/later function bodies, and nested literal depth. Generated mixed corpora
assert record/field nodes, all written field types and both record visibilities.
Alias models check every written target kind, visibility, source spans, retained
strings, forward/cyclic syntax without expansion, malformed declarations and
rollback. Bounds cover full alias declaration/target arenas and type storage
shared with earlier/later bodies. Combined count fixtures retain 256 records and
256 functions alongside aliases. Generated aliases assert all written types and
both visibility forms; legacy keyword-name isolation remains checked.
Namespace models check nested/reopened lists, all supported member kinds/types
and visibilities, source order/spans, retained strings, punctuation/header/local
errors, rejected namespace `pub`, replay and all-four-arena rollback. Exact
bounds cover namespace-only and mixed declaration arenas, independent shared
function/record counts across reopenings, type/body storage shared across sibling
namespaces, and namespace-only or mixed let/conditional/record syntax depth.
Generated mixed namespaces assert all member kinds, written types and visibility
forms. No logical scopes or input namespace objects are constructed by these models.
C-body models additionally check every statement/local/label field and link,
mutable/const locals, named-result versus binding disambiguation, full resumed
result-type storage, dangling statement `else`, optional for headers, switch
fallthrough, bare returns and Nix expressions in each control-flow position.
Exact limits cover full/shared statement arenas, mixed block/namespace/expression
depth and first rejected cases. Generated bodies assert every statement kind,
local type and both const flags. The extra block/return levels reduce the available
expression depth inside functions; the shared budget itself has not increased.
Const-parameter models check every written type and both qualifier states, mixed
parameter lists, exact qualifier/type/name spans, false flags on nonparameters,
retained strings, syntax-only mutation/signature conflicts, malformed qualifiers,
replay and rollback. Exact bounds include full const-parameter declaration/type
arenas, type storage shared with earlier/later bodies, unchanged function/record
counts and deepest namespace signatures. Generated models assert all parameter
types in both const states and preserve ordinary local-const metadata separately.
Enum/struct models check member/field ownership, both aggregate spellings,
all written field/member types, both visibilities, name spans, retained strings,
malformed declarations, punctuation errors and mode isolation. Exact limits cover
the 256-enum count, the shared 256-aggregate record+struct count across
namespaces, the 64-field limit, the declaration arena (255 empty enums plus an
enum with 767 members), member-value expression storage shared with earlier/later bodies and
first rejected cases. Generated mixed corpora assert enum/member/struct/field
nodes, every written field type, both aggregate visibilities and
valued/plain members. The 48-level budget is unchanged: aggregate declarations
add no depth, while member values consume one expression level like any other.
Static/extern models check every written type and visibility, scalar/array
ownership, const/nonconst external parameters, spans, retained strings, rejected
modifiers/initializers/bodies and all-four-arena rollback. Exact boundaries cover
full static/parameter/type arenas, storage shared with earlier/later bodies, mixed
definition/extern function counts, namespace depth and independent aggregate/enum
budgets. Generated models assert all written storage/result/parameter types,
both qualifier/visibility states, mutually exclusive scalar/array links and
false/absent metadata on unrelated kinds. No input storage or calls are executed.
Nix-body models check `imperative_body` against expression- and C-style
bodies, inferred/annotated `var` declarations as statements (the `for`
initializer fixture is inferred-only), `RangeFor` counter/bound/body
links, grouped and ungrouped Nix `while` conditions, colon-scan
disambiguation against C-style loops, conditional-expression statements,
indexed calls and hash comments, spans, replay and all-four-arena
rollback. For a `{` opening the implementation uses
`lexer::while_brace_continues`: it stops at the first matching `}` and
gates on the following token before seeking `:`. No input body is executed.

## Executable slice

The experimental compiler from #64 uses private `l.compiler.provisional.*`
modules in [`provisional/`](provisional/) for the lexer, expression parser and
module headers. Its compiler drivers do not consume the #63 binding checker's
ASTs. They parse and check the original `fn`/`let`/`type` input and emit **1.11
bytecode** for Stage 0's existing verifier and VM, including `task.spawn` (38),
`task.yield` (39) and `task.join` (40) for `spawn`/`yield`/`join` (no version
bump; IR stays 1.10). The host trailer is real:
`compiler.l` records each host extern (name, result type and parameter types,
up to 256 hosts, duplicate linked names rejected), lowers it to a wrapper
emitting `host.call` (37), and `compiler_main.l` writes the trailer from that
table via `host_length`/`host_at` (the project driver shares the same
`emit_bytecode` path). The count is zero only when the program declares no
hosts. General host externs are supported: any other *public* extern that is
not one of the four exact `std.io` signatures is classified as a host
(`intrinsics.l`), resolved with typed result/parameter annotations, and
compiled to `host.call` instead of an intrinsic opcode — the four `std.io`
signatures stay intrinsics and never fall through to the host path, and a
non-public extern is invalid. At runtime such a host still needs an embedder
binding under its linked name; with none bound it traps 70 ("unbound host
function"), as under Stage 0. They do not accept #62/#63
separate signatures, whitespace application or name-first `record` declarations.

Host linked names (`retain_host_name` in `compiler.l`) are component-joined
with `::`. The single-file (stdin) driver has no package, so it emits the
module-qualified name only (`<module>::<name>`, e.g. `app::main::host_add`);
such hosts bind only against embedders using that exact name. In project
mode the intended form is Stage 0's `<package>::<module>::<name>`, but the
package qualifier is approximated: `stdlib` for `std.*` modules, otherwise
the first module component. That matches Stage 0 when the manifest package
equals that component (the current fixtures) and for `std.*`, and diverges
otherwise pending a package-carrying transport extension.

The stdin driver accepts one module without imports. Its entry point is
`pub let main = fn(): int => ...;`. Calls use `f(a, b)`, evaluate arguments
left to right, and can call later declarations or recurse. Functions as values,
partial application, closures, runtime lists and namespaces are not supported.
`spawn f(args)` (→`int` id), `join f(id)` and statement `yield;` are supported
(see Tasks). List literals, anonymous record literals, and `fn` values parse but are
rejected by the compiler as unsupported. Register and argument arenas are
program-wide (4,096 registers and 2,048 arguments total, not per function).
`void` is a result type only. Function signatures use exact types.

```sh
make stage1
./build/l run build/stage1-compiler-driver.lbc < examples/new_syntax_answer.l > build/new-answer.lbc
./build/l check build/new-answer.lbc
./build/l run build/new-answer.lbc   # exits 42
```

Compiler diagnostics go to stderr (status 65); successful compilation writes
only bytecode to stdout. Stream failures trap (70). The VM budget applies to
the compiler itself as well as to its compiled programs.

### Imperative bodies and loops

```l
module app.main;
pub let main = fn(): int => do {
    var total: int = 0;
    for i in 0..7: do {
        total = total + i;
    }
    while total < 42: do {
        total = total + 1;
    }
    return total;
};
```

The type of an initialized `var` can be inferred. Blocks have lexical scope;
`do` bodies support C-style `if (condition) statement` with optional `else`,
assignment and explicit returns. Non-void bodies must return on every path.
`while` reevaluates its bool condition. A range evaluates both int bounds once,
left to right, before introducing the fresh mutable loop counter. It runs
half-open, with zero iterations for empty or reversed bounds. Both loop forms
require braces after `do`. `break` and `continue` apply to the innermost loop.
`yield;` (statement only, do-body only) passes control to the next task; no-op
when nothing else is runnable.

### Tasks

`spawn f(args)` snapshots evaluated args and yields an `int` id (≥1, never reused;
FIFO, ≤256 live tasks including main); `join f(id)` takes exactly one `int` arg,
names a single defined non-extern `f` (no overload selection; Stage 1 declarations
are unique by name), and yields `f`'s result (`void` join is a statement);
`yield;` is do-body-only. Lowers to `task.spawn`/`task.join` (c=0)/`task.yield`.
Spawn/join arg evaluation is left-to-right like calls.

### Module-level values

`[pub] let name[: Type] = constant_expression;` declares a scalar module constant.
Types are `int`, `bool`, `byte` and `string`, optionally inferred. Forward
references work, but type inference and evaluated dependency cycles are errors.
Conditions must be bool and value branches must match; evaluation skips unselected
branches and short-circuited operands. Runtime `&&` and `||` are unsupported;
they work only in constant expressions. `spawn`/`join` are not constant
expressions and are rejected in constant initializers. Constants are inlined; there are no
global cells or runtime initializers. Evaluated overflow, division by zero,
narrowing and bounds failures in constants are compile errors. Equivalent
runtime failures trap.

### Literal-backed strings

Strings use the same literal escapes and byte semantics as
[Stage 0](../../docs/STAGE0.md#values-and-types). Equality compares bytes;
`.length` counts bytes; indexing evaluates the string then the int index and
returns a `byte`. There is no concatenation or dynamic allocation. The linked
literal pool is limited to 1,024 distinct literals and 65,535 decoded bytes.

### Nominal records

```l
pub type Point = { x: int; y: int; };
pub let make = fn(x: int, y: int): Point => Point { y = y; x = x; };
```

Records have 1–64 unique scalar fields and nominal identity. Named literals
require every field exactly once with its exact type; field expressions run in
written order. Bindings, calls and returns copy records by value. Assignments to
local `var` records or their fields preserve exact types; record `let` bindings,
parameters and temporary fields are not writable. Nested records, equality
and record constants are excluded.

### Transparent type aliases

`type Count = int;` and `pub type Position = Point;` name existing types,
including records. Aliases can refer forward but cannot form cycles; an alias to
a record is also usable as its constructor name. Public declarations cannot
expose private nominal types. Aliases add no runtime types or metadata.

### Compiling multiple modules

```sh
make stage1
node bootstrap/stage1/compile_project.mjs --manifest examples/new_project/package.json app.main > build/new-project.lbc
./build/l run build/new-project.lbc   # exits 42
```

The Node.js adapter resolves paths with an explicit JSON manifest and supplies
source snapshots to `build/stage1-project-driver.lbc`. The L driver checks
headers, rejects import cycles and compiles dependencies before their importers.
Only the entry module supplies the entry point. Qualified, aliased and
selective imports expose `pub` declarations and require direct package
dependencies. The driver caps discovery at 256 reachable modules and 4,096
import edges; the source limit is 65,535 bytes per module. [`lpkg`](../../docs/LPKG.md)
generates the manifest from an L package file.

### Standard stream I/O

Register [`stdlib/stage1/`](../../stdlib/stage1/) under `std` and explicitly
import `std.io`. Only its four exact public extern signatures provide
[stream intrinsics](../../README.md#standard-stream-io) (opcodes 33–36, never
host calls). Other public externs are general hosts, not intrinsics: they
compile to `host.call` (37) against the serialized trailer above and require
a matching embedder binding at runtime — there is still no `dlsym`/dynamic
symbol lookup available to L programs.
An unannotated discard binding such as `let _ = io::write_string("hello"); in 0`
evaluates the void call without introducing a variable. See the
[echo example](../../examples/new_project/echo.l) and [CLI filters](../../examples/cli/).

## Limits and verification

The **65535-byte total input limit belongs to this Stage 1 buffer**, not the
language or Stage 0 source files. It also bounds decoded strings:
quotes and escapes consume input capacity. The existing VM still enforces its
10-million shared-instruction, 256-call-depth-per-task, 128-MiB working-memory
limits and at most 256 tasks including main (traps: unknown task, task-function
mismatch, deadlock, task limit — see `docs/STAGE0.md#tasks`); satisfying
the input-size bound does not disable those limits.

The expression arena permits **2048 nodes**, the statement arena **1024 nodes**,
and both parsers share **48 active syntax parses**. These are separate arena and
recursion budgets, not language rules or the VM's stack limit. A standalone bare
literal uses one parse level, so 47 nested grouping pairs or prefix operators fit.
A bare expression statement uses an additional statement level. A block counts
as a statement node/level; 47 nested blocks around an empty statement fit, and a
flat block can contain 1023 empty children. Exhaustion reports a normal diagnostic
before an out-of-bounds access or VM call-depth trap. Argument links reuse nodes;
the retained text pool cannot exceed the raw input's byte bound.

`tests/stage1.mjs` uses regex spans, BigInt decimal values and independently derived
positions as its successful-input model. Explicit malformed cases check error
categories and detection spans. Generated L assertions run through both direct
source execution and serialized bytecode, including replay, sticky EOF/errors and
loading a new source after failure. The corpus includes every input byte in plain,
quoted, line-comment and block-comment contexts, keyword near misses, deterministic
mixed-token models and repository sources (including the lexer itself).

`tests/stage1-expressions.mjs` checks every pair of binary precedences with an
independent shunting-yard model, then tests generated trees with explicitly marked
source spans. Assertions check all node fields, unique/reachable arena IDs,
argument/name links, retained decoded bytes, diagnostics, replay and recovery.
Exact arena/depth boundaries and their first rejected cases are exercised. Input
expressions are **parsed, never evaluated** by this test suite.

`tests/stage1-statements.mjs` generates control-flow trees before emitting syntax,
then checks all statement fields and all referenced expression fields, unique
reachable IDs in both arenas, copied strings, dangling-else binding, switch
fallthrough and optional for headers. It checks first-error diagnostics, replay,
recovery, shared-depth limits and both arena boundaries through source and
serialized execution. Declaration models check primitive/named types, exact name
spans, qualifiers, scalar/array forms, for-initializer links and prefix ambiguity.
Generated corpora assert coverage of all declared-type and expression-leaf kinds.
Large success and failure fixtures are isolated to avoid exhausting the VM budget
through test batching. Existing expression-only tests remain unchanged in meaning.

`tests/stage1-headers.mjs` emits headers from independent trees, checks every field
and unique/reachable node, and asserts generated coverage of every node/import
form. It checks exact spans with comments/newlines, alias/default-binding forms,
replay, failure rollback, shared-cursor handoff, repository-source prefixes and
the exact path/import/selection/alias arena boundaries through source and bytecode
execution. The header driver also rejects actual top-level bodies and checks input
capacity and diagnostics. Parsing imports never loads files or evaluates input.

`tests/stage1-functions.mjs` independently emits function files and checks every
field and unique/reachable link in all four arenas, including strings retained
across later signatures/bodies. Generated corpora assert all seven function and
parameter type kinds, modifiers, expression-leaf and body-statement coverage.
Tests cover extern/definition syntax, parameter restrictions, diagnostics, replay,
all-arena rollback, streaming body parsing, shared arena exhaustion across functions,
exact function/parameter/header/depth bounds, and source/bytecode drivers. Actual
examples and the driver's own syntax are accepted without executing input.
Namespace models additionally check nesting, reopened/sibling order, visibility
metadata, comments/source spans, namespace-local import rejection, combined
namespace/body depth, shared function/node/expression/statement budgets and
all-arena rollback. Generated namespace trees assert nested structure plus
public/extern function coverage.
Alias models check all seven target-type kinds, private/public declarations,
qualified names, module/nested/reopened scope, exact spans, retained strings,
forward/cyclic syntax without expansion, malformed input and all-arena rollback.
They exercise exact declaration/parameter/target-expression limits, budgets shared
with bodies, and aliases at the maximum namespace depth. Generated alias corpora
assert every target-type kind and both visibility forms.
Storage models check both global kinds, all seven written types, visibility,
scalar/array links, source spans, retained strings, local/global ownership,
malformed modifiers/initializers/lengths and all-arena rollback. Generated corpora
assert both storage kinds, each type, static arrays, both visibility forms and all
four expression-leaf kinds. Exact bounds cover global/declaration exhaustion,
shared body/global expression storage and combined namespace/initializer depth.
Full-capacity global-arena fixtures run one parse per VM invocation to fit the
unchanged instruction budget; smaller fixtures retain replay checks.

Driver tests cover diagnostics, maximum-size input and overflow. All suites run
under `make test`, `make sanitize`, `make coverage` and the Nix checks. The existing
**100% line/function/branch gate applies to Stage 0 C code only**; there is not yet
a coverage gate for L source. No arbitrary mutant bytecode or cyclic verifier
graphs are executed by these tests.

At the snapshot below, the replacement suite had **1043 fixtures / 366266
modeled node checks** across its declaration, header, statement and
expression arenas, in **324 batches / 1389 commands**. The scanner had
**1184 fixtures / 121540 token checks**. Those are assertions about parsed
nodes and tokens, not percentages of L source executed.

### Validation snapshot

At merged compiler snapshot **`e2ca42a3`**, these independent parser suites pass
through source and serialized execution. The table is a historical record:
it predates PR #62 (Stage 1 separate-signature expression bodies) and this
slice (`do` bodies, `var` locals, range loops and Nix-style `while`), and
its counts do not include the new binding-suite cases for those forms:

| Suite | Fixtures | Modeled checks |
| --- | --- | --- |
| Lexer | 1184 | 121540 token checks |
| Expressions | 351 | 25352 expression-node checks |
| Statements/locals | 409 | 14704 statement + 22752 expression-node checks |
| Module/import headers | 168 | 44012 header-node checks |
| Function files/globals | 478 | 135036 checks across all four arenas |
| Replacement bindings | 1043 | 366266 checks across all four arenas |

The legacy file suite uses 185 batches and 805 commands. At that snapshot,
all expression, statement, header and file suites passed. The executable
C-frontend tests are a different set: 620 replacement fixtures / 3458 CLI
checks, plus the module and bounded semantic models described in the root
README.

For that merged snapshot, **Stage 0 C** coverage is **2722/2722 lines,
165/165 functions and 2804/2804 branches**, all 100%, across 11 files. The
[resulting-main run](https://github.com/flakesonnix/l/actions/runs/44551718137)
passed, and its downloaded report matches native, local Nix and merge-gate
reports. None of this is L-source coverage or a self-hosting result. For older
parser results, [PR #18's CI](https://github.com/flakesonnix/l/actions/runs/42817722271)
remains a historical snapshot, not the current totals.
