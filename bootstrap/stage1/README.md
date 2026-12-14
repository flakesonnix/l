# Stage 1: L-written frontend slices

These are the first L-written implementation slices. Stage 0 compiles them to
existing **1.9 bytecode**, and the Stage 0 VM executes them. The file parser accepts
headers, functions, aliases, module constants, static storage, provisional
`let`/`type` declarations and namespaces; struct/enum declarations remain unimplemented.
The syntax drivers do not perform semantic checks or emit code; a separate
compiler driver does both for a narrow executable subset. The statement parser
includes local declarations; the separate header driver handles module/import
prefixes only. Running a
lexer over its own source is **not self-hosting**.

## Source syntax status

The implementation sources and legacy examples below use **legacy bootstrap
syntax**, the C-like grammar still compiled by Stage 0. Stage 1 input additionally
accepts the provisional [let/in](#letin-expressions), [record](#record-expressions),
[list](#list-expressions) and [conditional](#conditional-expressions) expressions,
plus provisional typed [function expressions](#function-expressions), including nested
[function](#function-types), [record](#record-types) and [list](#list-types) type
annotations.
Module/namespace files also support provisional
[file bindings](#provisional-file-bindings) and
[type declarations](#provisional-type-declarations). A narrow
[executable slice](#executable-slice) compiles `pub let main = fn(): int => …;`
and calls to local or imported functions with `int`, `bool`, `byte` or `string`
signatures to existing 1.9 bytecode. It also folds immutable module-level
values of those types and supports nominal records and
[transparent type aliases](#transparent-type-aliases).
The approved replacement is typed and Nix-inspired: declarative bindings,
`let/in`, records and expression-oriented functions, with explicit modules.
It is a breaking source migration, not a permanent dual grammar. The complete
replacement grammar is not finalized or implemented; these expression and
file-binding/type-declaration slices are syntax-checked, with the narrow executable
slice below producing bytecode.
`let`/`in`/`then`/`fn`/`type`/`do`/`var` are reserved in Stage 1 input, including in identifier
positions; Stage 0 still accepts them as ordinary identifiers.

Static typing, eager left-to-right evaluation and the normative
[module-system semantics](../../spec/module-system-v0.1.1.md) are preserved.
Nix laziness and dynamic typing are not implied. These provisional AST contracts
are not a source-compatibility promise or serialized format; IR/bytecode remains
**1.9**. Extending the legacy file parser with enum/struct declarations is deferred
behind syntax replacement. This does not remove Stage 0's existing enum/struct
support or add Stage 1 semantic analysis.

## Build and run

Choose the driver matching the input unit. All read stdin through EOF and are
silent on success; none prints tokens or an AST.

| Source entry point (under `bootstrap/stage1/`) | Artifact (under `build/`) | Accepted input |
| --- | --- | --- |
| `main.l` | `stage1-lexer.lbc` | Any lexically valid token stream; no grammar check. |
| `expression_main.l` | `stage1-expression.lbc` | Exactly one expression, without a trailing semicolon. |
| `statement_main.l` | `stage1-statement.lbc` | Exactly one statement or block, including local declarations. |
| `header_main.l` | `stage1-header.lbc` | A module declaration and imports only, without a body. |
| `function_main.l` | `stage1-function.lbc` | A module/import header and supported declarations, including namespaces, aliases, globals and provisional `let`/`type` declarations; no struct/enum definitions. |
| `compiler_main.l` | `stage1-compiler-driver.lbc` | One module with `pub let main = fn(): int => …;` and optional functions, scalar values and types; writes 1.9 bytecode to stdout. |
| `compile_project.mjs` + `project_main.l` | `stage1-project-driver.lbc` | An entry module and reachable imports from an explicit package manifest; writes 1.9 bytecode to stdout. |

From the repository root:

```sh
make
make stage1
./build/l run build/stage1-lexer.lbc < examples/answer.l
./build/l run build/stage1-lexer.lbc < bootstrap/stage1/lexer.l
printf 'a = f(1, 2) + -3' | ./build/l run build/stage1-expression.lbc
printf 'let answer: int = 42; in answer' | ./build/l run build/stage1-expression.lbc
printf '{ answer: int = 42; }.answer' | ./build/l run build/stage1-expression.lbc
printf 'if true then 42 else 0' | ./build/l run build/stage1-expression.lbc
printf 'let inc: fn(int): int = fn(x: int): int => x+1; in inc(41)' | ./build/l run build/stage1-expression.lbc
printf 'let value: { answer: int; } = { answer=42; }; in value.answer' | ./build/l run build/stage1-expression.lbc
printf 'let values: [int] = [20, 22,]; in values[0] + values[1]' | ./build/l run build/stage1-expression.lbc
printf '{ int sum=0; for(int i=0;i<3;i++) sum=sum+i; return sum; }' | ./build/l run build/stage1-statement.lbc
printf 'module app.main; import std.io; import app.types::{Pair as P,};' | ./build/l run build/stage1-header.lbc
./build/l run build/stage1-function.lbc < examples/answer.l
printf 'module app.main; pub using Count=int; namespace math{pub Count answer(){return 42;}}' | ./build/l run build/stage1-function.lbc
printf 'module app.data; pub const int answer=42; namespace buffers{static byte data[8];}' | ./build/l run build/stage1-function.lbc
printf 'module app.main; pub let answer: int = 42; namespace math{pub let inc = fn(x: int): int => x+1;}' | ./build/l run build/stage1-function.lbc
printf 'module app.data; pub type Item = { value: int; }; pub let items: [Item] = [{ value=42; }];' | ./build/l run build/stage1-function.lbc
./build/l run build/stage1-compiler-driver.lbc < examples/new_syntax_answer.l > build/new-answer.lbc
./build/l run build/new-answer.lbc
node tests/stage1.mjs ./build/l
node tests/stage1-expressions.mjs ./build/l
node tests/stage1-statements.mjs ./build/l
node tests/stage1-headers.mjs ./build/l
node tests/stage1-functions.mjs ./build/l
node tests/stage1-compiler.mjs ./build/l
```

Alternatively run the driver directly from source:

```sh
./build/l run bootstrap/stage1/main.l \
  --manifest bootstrap/stage1/package.json < examples/answer.l
```

Substitute any source entry point from the table to run another driver. The
manifest describes the parser implementation's dependencies, not the stdin
program's imports. Bytecode driver runs need no manifest. `make test` compiles its
own Stage 1 fixtures and does not require a prior `make stage1`.

The lexer driver reads raw stdin bytes. Success produces no output and exits 0. A
lexical error produces a diagnostic on stderr and exits 65; input overflow also exits 65.
Reported stream errors retain the VM's trap behavior (70). It validates tokens
only: input such as `module missing; return` intentionally succeeds. It does not
resolve the input's modules or check its entry point, grammar or types.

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

This is still syntax only: `break;` outside a loop, non-bool conditions, unknown
names and duplicate switch labels are not semantically checked. Input loops,
calls and other expressions are parsed, **never executed**.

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

`lexer.l` is an internal, single-scanner module, not a new standard-library API.
Its declarations use the existing module, enum, struct and static-array syntax.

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
match Stage 0's lexical subset. Punctuation/operators additionally recognize `=>`
as `Kind::Arrow` only in Stage 1. Keywords match Stage 0 plus `let` (`Kind::Let`),
`in` (`Kind::In`), `then` (`Kind::Then`), `fn` (`Kind::Fn`) and `type` (`Kind::Type`),
reserved for the replacement grammar. Only exact, lowercase spellings are keywords:
`let0`, `let_`, `_let`, `inlet`, `In`, `then0`, `Then`, `fn0`, `Fn`, `type0` and
`Type` remain names. Existing token tags are unchanged; no token format is
serialized. Stage 0 has no `=>` operator.
Comments are non-nesting and may contain high bytes, but not NUL.
Raw string contents must be printable ASCII; escapes preserve all 256 byte values.
Error kinds are internal diagnostics, not a serialized token or compiler-artifact
format.

## Current expression parser contract

`expressions.l` is another internal module, with no serialized AST format or new
standard-library API. It supports provisional `let/in`, record, list, conditional
and typed function expressions alongside existing expression syntax during migration:
literals, qualified names, grouping, prefix `+`/`-`/`!`, all binary operators,
right-associative assignment, calls, positional struct literals, field/index
access, postfix updates and `int(...)`/`byte(...)` conversions. Calls reject a
trailing comma; struct literals permit one, matching Stage 0. Syntax acceptance
does not imply semantic validity (for example, assigning to a literal is not
type/lvalue checked here).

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
struct/list literals and indexes refer to their opening delimiter; fields refer
to the field identifier. These spans are **not whole-expression spans**. Grouping is
discarded, while unary minus is retained rather than evaluated or folded.

- `Integer.value` retains the lexer's nonpositive decimal magnitude; `Bool.value`
  is 0/1. `Type.value` is its `type_kind` tag; other nodes use zero.
- Qualified names use a `right` chain of individual `Name` segments.
- Calls/struct literals use `left` for the callee/type expression and `right` for
  the first argument. Argument roots use `next` to link siblings. Binding,
  list-element, parameter, type-field and type-parameter lists below also use
  `next`. Index nodes use `right` for the index expression.
- String bytes are copied before advancing the lexer. `text_byte(node, index)`
  returns a retained decoded byte, or -1 outside that text node. Rewinding or
  advancing the lexer does not replace those copies; parsing again does.

The larger statement parser uses internal streaming operations:
`begin()` resets the expression arena/cursor, `current()` exposes the current
token, `consume(kind)` advances a matching token, and `parse_next()` parses an
expression without requiring EOF. They retain multiple roots in one arena.
Balanced `enter()`/`leave()` calls share the syntax-depth budget. Streaming callers
must check diagnostics and call `discard()` on failure; unlike standalone
`parse()`, intermediate streaming operations are not whole-input transactions.
`statements::parse()` owns that transaction and hides both arenas on failure.
Internal `parse_binding()` parses one `name [:type] = expression;` from the current
name token, returning an expression `Binding` node without requiring EOF or
resetting arenas. Let/record parsers and provisional file declarations share it;
its caller owns the enclosing depth level and rollback.
Internal `parse_type()` parses one primitive/named/compound `Type` descriptor from
the current token, without requiring EOF, resetting arenas or adding an enclosing
depth level. Type constructors retain their own shared-depth guards; callers own
the surrounding declaration level and rollback.

### Let/in expressions

This provisional syntax-only slice accepts:

```text
let-expression := "let" binding* "in" expression
binding        := identifier (":" type)? "=" expression ";"
type           := primitive | identifier ("::" identifier)* | function-type | record-type | list-type
```

Bindings are single unqualified names, each with an initializer and mandatory
semicolon. Empty binding lists, nested `let` values/bodies and normal expression
operands are accepted. Optional annotations record `int`, `bool`, `byte`, `string`,
`void`, `auto`, an unqualified/`::`-qualified name, or a function/record/list type
below.
`void`/`auto` and unresolved names are syntax-only forms, not claims of semantic
validity.
Fixed-length array type annotations, dotted/qualified binding names,
destructuring, `inherit` and function-declaration sugar are not part of this
slice. It does not finalize the rest of the replacement grammar or promise a
permanent parallel grammar.

The body after `in` is a full expression, including assignment and binary
operators, up to the surrounding delimiter. Thus `1 + let in 2 + 3` has a `Let`
right operand whose body is `2 + 3`. Parenthesize the entire `let` expression to
apply a following operator or postfix access to its result instead of its body.
Statement/file parsers use this same streaming expression parser for initializers,
array lengths, returns, conditions and other expression positions. Legacy
declaration/statement syntax is unchanged; provisional file bindings below also
reuse this binding parser, without introducing a new local-statement form.

- `kind::Let` refers to the `let` token. Its `left` is the first binding, or -1;
  its `right` is the body expression.
- `kind::Binding` refers to its name token, which retains the source span without
  allocating an extra `Name` node. Its `left` is its initializer; `right` is its
  optional `Type` node, or -1. `next` links the next binding in source order.
- `kind::Type` refers to the primitive keyword, first named-type token,
  function-type `fn`, record-type `{` or list-type `[`. Its `value` is an
  expressions-module `type_kind` tag (`Int`, `Bool`, `Byte`, `String`, `Void`,
  `Auto`, `Named`, `Function`, `Record` or `List`). Named types use `left` for their
  existing `Name` chain; primitives leave it absent. Function, record and list
  type child links are below;
  only function types use `right`, for their result. `Type.next` links function-type
  parameter siblings only. Other metadata is zero apart from the token span/location.
  This does not resolve a type or check that the initializer has that type.
- `Let`/`Binding` use `op::None` and zero value/text metadata. All three kinds use
  the existing expression arena. A `Let` root can still use `next` as an
  argument-list link independently of its own bindings. Retained strings follow
  the existing ownership rules.

No binding is evaluated, allocated as input-program storage, resolved or checked
for types, duplicate names, recursion, visibility or use-before-definition. Syntax
acceptance of `let x=x; x=unknown; in x` is not semantic acceptance or Nix-style
laziness. The intended language remains statically typed and eager; Stage 0 cannot
compile these expressions yet.

Each `Let` and `Binding` consumes one arena node in addition to its child nodes.
Bindings are parsed iteratively; initializer/body expressions share the existing
48-level syntax budget with surrounding statements/namespaces. A bare expression
fits 47 nested `let in` bodies plus one literal; 1023 flat integer bindings plus a
literal body exactly fill the 2048-node arena. Exhaustion and malformed bindings
retain the first diagnostic and roll back under the same whole-parse transaction
as other expressions, including retained string storage.
Primitive/named annotations consume one `Type` node and, for named types, one
`Name` per path segment. They add no recursive parse level. Thus 682 flat
primitive-annotated integer bindings plus a literal body exactly fill the same
arena. Type-name chains are iterative and consume this arena, not a separate one.

### Record expressions

The provisional expression parser also accepts:

```text
record-expression := "{" binding* "}"
```

Fields use the same single-name, optional `: Type`, `= value;` syntax as let
bindings. The final field's semicolon is required; commas are not separators.
Empty records, nested records and `let` values, retained strings and postfix
`.field` syntax are accepted. For example, `let value={answer:int=42;}; in
value.answer` is syntax-checked without evaluating the input.

`kind::Record` refers to its opening `{` token. Its `left` is the first field's
`Binding` node, or -1; `right` is absent. Fields preserve source order through
`Binding.next` and reuse the annotation/initializer links above. The record uses
`op::None` and zero value/text metadata. Its own `next` can link argument siblings
independently of its fields. Field access uses the existing `kind::Field` node.
All nodes share the expression arena; there is no separate record storage pool.

Bare braces in a **statement** position still introduce a legacy block, not a
record expression. Use `({answer=42;});` for a record expression statement.
Initializers, returns, arguments and other expression positions accept the braces
directly. Legacy positional `Type{1,2}` struct syntax remains distinct during
migration; this does not promise a permanent parallel grammar.

No record type is inferred, no runtime type is created, and no field value is
evaluated or input record allocated. Duplicate fields, unknown names, semantically
invalid annotations and missing fields are not checked. This adds no record
runtime, Nix laziness, `rec`/`inherit` directives, quoted/dynamic/dotted field
definitions, spread/update syntax, destructuring or structural type semantics.
Stage 0 cannot compile these records.

Each record consumes one node plus its bindings, annotations and values. Fields
are parsed iteratively, while nested values share the 48-level syntax budget with
lets, statements and namespaces. A standalone expression fits 47 nested field
values around a literal. A record with 1023 integer fields, or 682
primitive-annotated integer fields, uses 2047 nodes; one postfix field access fills
the 2048-node arena. Malformed/exhausted records use the existing first-error and
whole-parse rollback rules, including retained string storage.

### List expressions

This provisional form uses existing bracket/comma tokens, with no new keywords:

```text
list-expression := "[" (expression ("," expression)* ","?)? "]"
```

Empty lists and one trailing comma after a nonempty element sequence are accepted.
Commas are required between elements; whitespace alone is not a separator.
Elements are full expressions, including lets, records, functions, conditionals
and nested lists. For example, `let values=[20,22,]; in values[0]+values[1]` is
syntax-checked without constructing or reading an input list.

`kind::List` (24) refers to its opening `[` token. Its `left` is the first element,
or -1, and `right` is absent. Element roots use `next` to preserve source order;
the list root's own `next` remains available for argument/outer-element siblings.
The root uses `op::None` and zero value/text metadata. No element wrapper nodes
are allocated. Each element retains its own children and copied string bytes.

Postfix operations use the existing parser: `[1,2][0]` is an `Index` with the list
as `left` and the index expression as `right`. Calls, fields and postfix updates
are likewise recorded without checking semantic validity. A bare `[1,2];` is an
expression statement; legacy declaration/array syntax is unchanged.

Each list uses one arena node plus its elements, all in the shared 2048-node pool.
Elements are iterated; nested elements share the 48-level syntax budget with
expressions, annotations, statements and namespaces. Thus 2047 literal elements
fill the arena; 47 nested nonempty lists around a literal fit the depth budget.
An empty list needs no element parse, so 48 nested empty-list brackets fit too.
Malformed lists and exhausted limits retain the first diagnostic and follow the
same whole-parse rollback rules, including strings.

No input list is allocated or evaluated, and indexing is never executed. Element
types, homogeneity, bounds and index types are not checked. Written list type
annotations are recorded separately below, not inferred from elements. This adds
no comprehensions, spread/range syntax, concatenation or legacy array
initializers. The spelling is provisional, not Nix's whitespace-list grammar;
the intended language stays statically typed and eager. Stage 0 and bytecode 1.9
remain unchanged.

### Conditional expressions

```text
conditional-expression := "if" expression "then" expression "else" expression
```

Both branches and both separators are mandatory. Conditions and branches accept
normal expressions, including lets, records, calls and nested conditionals. The
nearest incomplete conditional consumes an `else`; the alternative is a full
expression, so `1 + if ready then 2 else 3 + 4` has `3 + 4` as its alternative.
Parenthesize the entire conditional to apply a following operator or postfix
access to its result instead of its alternative.

- `kind::If` refers to the `if` token. Its `left` is the condition; its `right` is
  a `kind::Branches` node.
- `kind::Branches` refers to the `then` token. Its `left` is the consequent and
  `right` is the alternative. Its `next` is absent.
- Both nodes use `op::None` and zero value/text metadata. An `If` root can use
  `next` for argument siblings without overwriting either branch. These are
  expression-arena IDs, not statement `If` nodes or serialized AST data.

In statement position, a leading `if` still selects the legacy
`if (condition) statement` grammar, whose `else` remains optional. Use
`(if ready then 1 else 0);` for a conditional expression statement; returns,
initializers, arguments and other expression positions accept it directly.
Legacy statement and expression `else` tokens keep their separate nesting.
`then` is reserved only in Stage 1 input; Stage 0 still accepts it as an identifier
and cannot compile the new conditional form.

Both branches are parsed even for a literal condition. No branch is chosen,
evaluated, folded, name-resolved or type-checked; non-bool conditions and
mismatched branch types can be syntax-valid. Input calls are never executed.
The intended language remains statically typed and eager; this adds no runtime
conditional feature or Nix-style laziness.

Each conditional uses two arena nodes in addition to its three subexpressions.
All subexpressions share the existing 48-level syntax budget, including with
surrounding statements/namespaces. A standalone expression fits 47 nested
conditionals in any of the three positions, with leaf expressions at level 48.
Arena exhaustion, missing separators and lexical errors retain the first
diagnostic and use the same whole-parse rollback rules as other expressions.

### Function expressions

This is a provisional typed, expression-bodied function form, not a finalized
replacement grammar:

```text
function-expression := "fn" "(" (parameter ("," parameter)*)? ")" ":" type "=>" expression
parameter           := identifier ":" type
```

Parameters have single unqualified names and mandatory type annotations. The
result type is mandatory too, including for zero parameters.
Types use the same syntax as binding annotations; syntactic `void`/`auto`, unknown
types and duplicate names are recorded without semantic validation. Defaults,
trailing commas, array type syntax, generic parameters and destructuring
are not supported.

The body is one full expression, including lets, records, conditionals and nested
functions. It is not a legacy statement block: `{answer=42;}` is a record body,
and `return 42;` is not a function-expression body. Parenthesize the entire
function to call its value, as in `(fn(x:int):int=>x+1)(41)`; without that grouping,
following operators/calls belong to its body. Such calls are syntax-checked only.

- Expression `kind::Function` refers to `fn`. Its `left` is the first parameter,
  or -1, and `right` is a `kind::Signature` node.
- Expression `kind::Parameter` refers to its name token. Its `left` is its `Type`
  descriptor, `right` is absent, and `next` links parameters in source order.
- `kind::Signature` refers to the result-type `:` token. Its `left` is the result
  `Type`, `right` is the body and `next` is absent.
- All three use `op::None` and zero value/text metadata. A function root's `next`
  remains available for argument siblings independently of its parameters. Names
  retain raw source spans, and strings follow existing ownership rules.

These are expression-arena nodes, not function-file declaration/parameter IDs.
Function expressions do not consume the file parser's 256-function declaration
budget. Both legacy `const auto callback=fn():int=>42;` and provisional file-level
`let callback=fn():int=>42;` are syntax-valid, not Stage 0 programs. Legacy statement
and declaration syntax is unchanged.

No input function value, closure or capture environment is allocated. Names,
captures, arity, annotations and return/body compatibility are not checked; bodies
and calls are never evaluated. This adds no first-class function runtime, closure
conversion, self-hosting or new bytecode. Stage 0 still accepts `fn` as an identifier
and cannot compile this expression form.

Parameters are iterative and use the existing expression arena. Each function
uses a root, signature and result `Type`, plus its body and two nodes per primitive
parameter (`Parameter` and `Type`); named types add one `Name` per path segment.
Thus 1022 primitive parameters plus a literal body fill the 2048-node arena.
Primitive/named annotations add no syntax depth; 47 nested zero-parameter function
bodies with primitive results plus a literal fit the 48-level budget. Shared
limits, first errors and whole-parse rollback, including strings, follow the
existing expression contract.

### Function types

Function types use the existing `fn` token in an annotation context, without an
arrow or body:

```text
function-type := "fn" "(" (type ("," type)*)? ")" ":" type
```

Parameter types are anonymous, comma-separated and may themselves be function,
record or list types. A result type is mandatory. Empty parameter lists and nested
result types are accepted: `fn(int):fn(bool):string` has a function result. Names,
defaults, trailing commas, array types, generic arguments and parenthesized type
grouping are not part of this slice.

All expression-side annotations share this parser: let bindings, record value/type
fields, and function-expression parameters/results. For example,
`fn(f:fn(int):int,x:int):int=>f(x)` records a higher-order signature and body.
Legacy declaration, alias and parameter type syntax is not expanded.

A function type is one `kind::Type` node with `type_kind::Function` (8) in `value`,
referring to its `fn` token. `left` is the first parameter `Type`, or -1; `right`
is the result `Type`. Parameter types use `next` to link siblings independently
of their own nested result types and qualified-name chains. A result type's
`next` is absent. No extra `Parameter` or `Signature` nodes are allocated for a
type: those describe function expressions, not anonymous type arguments.

Each function-type constructor enters the same 48-level syntax budget as its
surrounding expressions/statements/namespaces and leaves it on success or failure.
Primitive and named types remain iterative/nonrecursive at this level; function
type parameters are iterated, while nested parameter/result constructors share
the bound. Thus 47 nested function types fit inside a standalone let expression;
the 48th fails normally rather than reaching the VM's call-depth trap. Parameter
and result types consume the same 2048-node arena. A let binding with a function
type taking 2042 primitive parameters, a primitive result, literal initializer and
name body exactly fills it.

These are unresolved syntax descriptors. No function-type equivalence, arity,
variance, captures or assignment/return compatibility is checked; no runtime type,
closure or first-class function value is created. First diagnostics, retained
strings and whole-parse rollback follow the existing contract. Stage 0 and
bytecode remain unchanged.

### Record types

Record types use braces in an annotation context, with mandatory field types and
semicolons rather than value initializers:

```text
record-type := "{" type-field* "}"
type-field  := identifier ":" type ";"
```

Empty record types, single unqualified field names and nested primitive, named,
function, record or list types are accepted. For example,
`let value:{answer:int;}={answer=42;}; in value.answer` records a written shape,
and `fn(x:{value:int;}):{value:int;}=>x` records record-typed parameters/results.
These are syntax descriptors, not inferred or checked structural types.

The same annotation parser is used in let bindings, record value/type fields and
function-expression parameters/results, including inside function types. Legacy
declaration/alias/parameter type syntax stays unchanged. In an expression context
`{answer=42;}` remains a record value; `{answer:int;}` is not a value expression.
In a statement context bare braces still introduce a legacy block.

- A record type is one `kind::Type` with `type_kind::Record` (9) in `value`,
  referring to its opening `{`. Its `left` is the first `kind::TypeField`, or -1;
  `right` is absent. Its own `next` can link function-type parameter siblings.
- A `TypeField` refers to its field-name token. `left` is its mandatory `Type`,
  `right` is absent, and `next` links fields in source order. It uses `op::None`
  and zero value/text metadata. Names retain raw source spans, without extra
  `Name` nodes. These are not record value `Binding` or function `Parameter` nodes.

Fields are iterative; each record-type constructor enters/leaves the existing
48-level budget shared with function types, expressions, statements and namespaces.
Thus 47 nested record types around a primitive field type fit inside a standalone
let expression; the 48th is rejected. Each constructor uses one arena node, plus
one `TypeField` and its type nodes per field. A let binding with 1021 primitive
type fields, a unary literal initializer and a name body fills the 2048-node arena.
No separate type arena or serialized format is introduced.

Field presence, ordering equivalence, duplicate names, type compatibility and
width/row polymorphism are not checked or defined by this slice. Initializers,
optional/default fields, quoted/dynamic/dotted/qualified names, comma separators,
row tails, spreads and destructuring are not supported. Required semicolons apply
to the last field too. Missing field semicolons report `expected ';' after type
field`; first errors, retained strings and whole-parse rollback follow the existing
contract. No input records are allocated or evaluated, and Stage 0/bytecode stay
unchanged.

### List types

List type annotations reuse brackets in a type context, with exactly one mandatory
element type rather than an expression sequence:

```text
list-type := "[" type "]"
```

Element types can be primitive, qualified named, function, record or nested list
types. For example, `let values:[int]=[20,22]; in values[0]+values[1]` records a
written element type. `fn(xs:[{value:int;}]):[[int]]=>[[1]]` composes record and
nested-list descriptors with a function signature. All expression-side annotations
use the same parser, including record type fields and function type
parameters/results. Legacy declaration, alias and parameter type grammar stays
unchanged.

A list type is one `kind::Type` node with `type_kind::List` (10) in `value`,
referring to its opening `[`. `left` is its mandatory element `Type`, `right` is
absent, and its own `next` may link function-type parameter siblings. The element
descriptor's `next` is absent. Other metadata follows the existing type contract;
these are not `kind::List` value nodes or a new serialized/runtime type format.

Every list-type constructor enters/leaves the same 48-level syntax budget as
function/record types and surrounding expressions, statements and namespaces.
Primitive/named types retain their previous depth behavior. Thus 47 nested list
types around a primitive fit inside a standalone let expression; the 48th fails
normally. Each constructor uses one shared arena node plus its element's type
nodes. A let binding with a function type taking 1021 `[int]` parameters, a
primitive result, literal initializer and name body fills the 2048-node arena.

Empty `[]`, multiple element types, trailing commas, length expressions,
parenthesized type grouping and type qualifiers are not supported. An empty list
value is still `[]`; an empty list type is not accepted. No element compatibility,
homogeneity, `void`/`auto` legality, type equivalence or initializer compatibility
is checked. No input list is allocated or executed. First diagnostics, copied
strings and whole-parse rollback follow the existing contract. Stage 0 arrays and
bytecode 1.9 remain unchanged.

## Current statement and local-declaration contract

`statements::parse()` rewinds the loaded source, resets both syntax arenas, and
returns a statement root ID or -1. It requires EOF after that one statement.
`node_count()`, `node(id)` and `diagnostic()` follow the expression parser's
checked-access/replay conventions. Invalid statement IDs produce zero token
metadata and -1 for all child/expression links. Failed parses expose no partial
statement or expression nodes. IDs expire at the next parse/source replacement.

Statement and expression IDs are **different arenas**:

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

Its associated token is the leading `const` or type token. Non-declaration nodes
have zero name metadata, false `immutable`, and absent `type_name`/`array` links.
The `declaration` link is only used by a `For` node. Type references and array
lengths also consume expression-arena nodes and participate in whole-parse rollback.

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

There is no package/file lookup, canonical-path checking, dependency graph, alias
uniqueness, selective-binding resolution, visibility checking or cycle detection.
Duplicate/conflicting imports remain syntax-valid here. Header-only parsing does
not check import placement inside or after an unparsed top-level body. These
semantic and whole-file responsibilities still belong to Stage 0; this slice does
not claim a complete implementation of the module system.

`headers::discard()` exposes the existing header/expression rollback operation to
the enclosing file parser; it retains the header diagnostic.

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
namespaces, parameters, aliases, globals and provisional `let`/`type` declarations),
with **256 functions** per file.
Other declaration kinds do not count as functions. Header, statement and expression
arenas retain their existing limits; their budgets cover the entire file, **not
each function separately**. Named declaration types also use expression
`Name` chains. Function headers are parsed iteratively, without an extra shared
syntax-depth level. Each active namespace uses one level of the same **48-level**
budget as nested statements/expressions. Thus 48 nested empty namespaces fit, or
47 around an empty function block; the next level reports a normal diagnostic.

Each function `Node` records its integer `kind` (`Module`, `Function`, `Parameter`,
`Namespace`, `Alias`, `Constant`, `Static`, `Binding`, `TypeAlias`),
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
- A provisional file `Binding` records its name span and `exported` flag. Its
  `expression` is an **expression-arena `Binding` node**, not the initializer
  directly: that node's `left` is the initializer and `right` is its optional
  `Type`. `declared_type` is `Invalid`, `type_name` and other links are absent;
  `external`/`immutable` are false. The expression binding's `next` is absent.
  The associated file token is the leading `let` or `pub`.
- A provisional `TypeAlias` records its name span and `exported` flag. Its
  `expression` is the target's **expression-arena `Type` descriptor**, not an
  initializer. `declared_type` is `Invalid`, `type_name` and other links are absent,
  and `external`/`immutable` are false. The associated file token is the leading
  `type` or `pub`. Legacy `using` aliases retain the separate `Alias` contract.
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

### Provisional file bindings

The replacement slice adds one optionally annotated binding per declaration at
module or namespace scope:

```text
file-binding := "pub"? "let" identifier (":" type)? "=" expression ";"
```

For example, `module app.main; pub let answer:int=42;` or
`namespace math{pub let inc:fn(int):int=fn(x:int):int=>x+1;}`. The existing explicit
module/import header is still required and imports must precede declarations.
Bindings can coexist with legacy functions, aliases, constants and statics during
migration, including nested/reopened namespaces. `pub` is recorded per binding,
never inherited from a namespace. There is no `extern`/`const`/`static` modifier on
this form, no qualified/dotted/destructured binding name, and no array declarator.

Each declaration has its own `let` and mandatory initializer/semicolon, with no
`in` body. An initializer can itself be a complete `let … in` expression. All
provisional primitive/named/function/record/list annotations are supported here;
legacy signature/alias/declaration type grammar stays unchanged. This does not add
a local declaration form: in a statement/expression position, `let x=42;` still
requires an `in` body. Use the function-file driver, not the header-only driver.

A file `kind::Binding` (8) uses one declaration-arena node and refers to one
expression `Binding` node plus its initializer/type children. The two arenas have
distinct ID spaces. There is no duplicate name-chain node or new AST field/format.
`immutable=false` leaves the legacy `const` flag unused; it does not establish
mutability semantics for provisional bindings. Separate file `next` links preserve
declaration order without linking expression bindings from different declarations.

File bindings share all existing file budgets. They do not count as function
declarations or use statement nodes, even when their initializer is a function
expression. Thus 1023 unannotated literal bindings fill the 1024-node declaration
arena and use 2046 expression nodes. Each active binding owns one shared syntax
level around its annotation/initializer. A literal initializer uses another level,
so 46 surrounding namespaces fit; at 47, the initializer exceeds the 48-level
budget. The entry/type/initializer limits and all arena failures report normal
diagnostics and hide all four arenas, including earlier declarations and strings.

This is syntax-only, not a finalized replacement module grammar. No names are
resolved, duplicate/forward/recursive bindings checked, annotations type-checked,
values evaluated or input storage allocated. `pub` does not perform export lookup,
and no function value or capture environment is created. The intended language
remains statically typed and eager; Stage 0 and bytecode 1.9 remain unchanged.

### Provisional type declarations

Type declarations extend the replacement file slice at module and namespace
scope, using the same type parser as provisional annotations:

```text
type-declaration := "pub"? "type" identifier "=" type ";"
```

Targets include primitive and qualified names, records, lists and function types,
including arbitrary nesting within the shared limit. For example,
`pub type Item={value:int;};`, `type Items=[Item];` and
`type Mapper=fn(Item):[Item];` record written targets without resolving them.
An explicit module/import header is still required. Declarations coexist with
provisional `let` and legacy declarations, including in nested/reopened namespaces.
`pub` is recorded per declaration and does not change namespace visibility.

Names are single identifiers and the target/semicolon are mandatory. Type
parameters, opaque types, qualified/dotted declaration names,
`extern`/`const`/`static` modifiers and initializer expressions are not supported.
This does not add local type declarations: `type Item=int;` is rejected inside
legacy statement bodies. Legacy `using` targets and function/declaration types
remain primitive/qualified forms; this slice does not expand that grammar.

`kind::TypeAlias` (9) uses one declaration-arena node with an `expression` link
to the full target `Type`. The target's primitive/named/function/record/list tag
is an `expressions::type_kind`, not a legacy `statements::type_kind`. No extra
declaration-name node, new AST field or serialized format is added. Targets and
their children share the 2048-node expression arena with earlier strings, bindings,
bodies and later signatures. A function target with 2046 primitive parameter
types and a primitive result fills it exactly.

Type declarations use neither the 256-function budget nor statement nodes.
1023 primitive type declarations fill the 1024-node declaration arena and use
1023 expression nodes. Each active declaration enters one shared syntax level,
plus levels for recursive target constructors. Thus 47 surrounding namespaces
permit a primitive target; the next namespace makes declaration entry fail.
Inside one namespace, 46 nested target constructors fit. Failures preserve the
first nested diagnostic and hide all four arenas, including earlier strings.

`type` is reserved only in Stage 1 input, including identifier positions; `type0`
and `Type` remain names. Stage 0 still accepts `type` as an identifier. These are
unresolved syntax nodes: targets are not expanded or checked for cycles,
duplicates or structural equivalence. No nominal identity, layout or runtime type
is created by the syntax driver. See the executable slice for
[nominal records](#nominal-records) and [transparent type aliases](#transparent-type-aliases).
Self-referential, mutually recursive, unresolved, `void` and `auto` targets can be
syntax-valid without being semantically valid. Stage 0 and bytecode 1.9 are
unchanged.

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

## Executable slice

`compiler.l` is the first Stage 1 module that emits code rather than only an
in-memory AST. `compiler_main.l` reads one source file from stdin, compiles it
through the existing file/expression parsers and writes a complete 1.9 bytecode
program to stdout. Stage 0's `check`, `inspect` and `run` consume that output
unchanged:

```sh
./build/l run build/stage1-compiler-driver.lbc < examples/new_syntax_answer.l > build/new-answer.lbc
./build/l check build/new-answer.lbc
./build/l run build/new-answer.lbc   # exit 42
```

The input is one module header followed by function, scalar value and type
declarations. It must include `pub let main = fn(): int => …;`, in any declaration
position. Functions take `int`, `bool`, `byte`, `string` or nominal record
parameters and can return those types or `void`. An optional file-binding
annotation such as `let add: fn(int, int): int = …;` must match the signature.
Duplicate function and parameter names are rejected. Unqualified direct calls
can target later declarations or recurse, and arguments evaluate left to right.
Locals and parameters shadow file-level function names; calling a local scalar
is an error. All function bodies are checked, including unused helpers.

Bodies support `int`/`bool` literals, references to parameters and lexical
`let/in` bindings, assignment, unary `+`/`-`/`!`, integer arithmetic and
ordering, and `==`/`!=` on matching types. `if/then/else` requires a `bool`
condition and branches of the same type; only the selected branch executes.
Local `int`, `bool`, `byte` and `string` annotations are optional. Local bindings are
sequential and can shadow earlier names.

Function bodies can also use `=> do { ... }` with local `var`, `return`,
and [loops](#imperative-bodies-and-loops).

`byte(n)` narrows an `int` to 0..255; `int(b)` widens a `byte` without loss.
There are no implicit or same-type conversions. A runtime narrowing outside
that range traps using the existing `byte.checked` opcode. Same-type byte
equality (`==`/`!=`) is supported; widen operands explicitly for arithmetic or
ordering. The entry point still returns `int`.

Functions as values, closures, lists and namespaces are not supported.
Record values are limited to the nominal forms below.
Legacy declarations are unsupported except the four
standard stream externs in `std.io`; use `type`, not `using`, for executable
aliases. The stdin driver rejects imports.
Compilation errors write a `compiler:line:column:` diagnostic
to stderr, exit 65 and write no bytecode. Successful compilation writes only
bytecode to stdout.

Arithmetic uses the existing checked opcodes, so overflow, division by zero and
`INT32_MIN / -1` produce the documented VM traps. The emitted program has at most
256 functions and no globals or enums. Parameters occupy the
first slots of each function, followed by slots for locals and conditional
merges. Output uses the established bytecode verifier and VM without format
changes. The driver itself is still compiled by Stage 0, not self-hosted.

### Imperative bodies and loops

```l
pub let main = fn(): int => do {
    var total: int = 0;
    for i in 0..10: do {
        if (i == 6) break;
        if (i == 0) continue;
        total = total + i;
    }
    while total < 42: do {
        total = total + 1;
    }
    return total;
};
```

`var name[: Type] = expression;` declares an initialized mutable local.
The type is inferred if omitted. Locals can hold scalars or
[nominal records](#nominal-records). A block can shadow outer names, but duplicate
names in the same block are rejected. Existing `let/in` expressions still work
as before. `do` bodies support nested blocks, `if (condition) statement` with
optional `else`, and expression statements such as assignments and I/O calls.
Non-`void` functions must return a value on every path; a loop alone is not
proof of a return. A `void` body can fall through or use `return;`.

`while condition: do { ... }` reevaluates a `bool` condition on every pass.
`for name in start..end: do { ... }` evaluates both `int` bounds once, left to
right, before introducing the fresh mutable loop variable. It visits the
half-open interval `start <= name < end`; an empty or reversed interval runs
zero times. The increment uses checked integer arithmetic.

`break` and `continue` apply to the innermost loop. `continue` returns to the
condition in a `while`, or to the increment in a range loop. Loop bodies have
their own scope, and range variables are not visible after the loop. Both forms
require braces after `do`. These constructs reuse existing slots and 1.9
branch/jump instructions. Stage 0 and its grammar are unchanged.

### Module-level values

`[pub] let name[: Type] = constant_expression;` declares an immutable module value.
Its type must resolve to `int`, `bool`, `byte` or `string`; an omitted annotation
is inferred. Values, functions and types share the same module declaration
namespace. To read a value, use its unqualified name in the declaring module,
a qualified import (`math::factor`), or a selective import
(`import app.math::{factor as scale};`). Imports obey the same visibility rules
as functions. Lexical bindings shadow module names as usual.

Initializers support literals, value references, explicit byte conversions,
arithmetic, comparisons, string operations, short-circuit `&&`/`||`,
conditionals, and pure lexical `let/in`. Function calls
and assignments are not permitted. All initializers are type-checked, including
unused declarations and unselected branches. Evaluation skips unselected
branches and short-circuited operands. Forward references work; cycles in type
inference or evaluated dependencies are errors. An explicit type can break a
cycle in type inference, but cannot make an evaluated dependency cycle legal.
Overflow, division by zero and out-of-range byte conversions in evaluated
initializers are compilation errors.

The compiler collects declarations and binds imports before type-checking and
folding each module's values. Function lowering emits ordinary literal
instructions for value references: no global slots, runtime initialization, or
bytecode changes. A linked project has at most 1024 module values; initializer
analysis is bounded to 96 recursive expression/dependency steps on one path.

### Literal-backed strings

String literals use printable ASCII and the escapes `\n`, `\r`, `\t`, `\0`,
`\\`, `\"` and `\xNN`. The compiler interns decoded bytes across modules, so
different spellings of the same bytes occupy one entry in the existing 1.9
literal pool. Stage 1 caps the linked pool at 1024 distinct literals and
65535 total decoded bytes; the compiler's VM budget can be reached sooner.

Strings can be passed, returned, bound and imported like other scalars.
Their bytes are immutable; reassigning a local string binding does not
change previous copies. `==` and `!=` compare all bytes, including bytes after
an embedded NUL. `.length` returns the byte length as `int`. `s[i]` evaluates
the receiver before the index, requires an `int` index and returns `byte`.
Out-of-bounds indexing is an error in an evaluated constant initializer and
a trap at runtime. String concatenation, ordering and dynamic allocation are
not supported.

### Nominal records

```l
pub type Point = { x: int; y: int; };
pub let make = fn(x: int, y: int): Point => Point { y = y; x = x; };
pub let sum = fn(p: Point): int => p.x + p.y;
```

Each `type Name = { ... };` declares a distinct identity, even when two
layouts match. A record must declare 1–64 uniquely named fields whose types
resolve to `int`, `bool`, `byte` or `string`. Fields of a visible record are
readable; there is no separate per-field visibility syntax. The compiler
uses the existing 1.9 struct table (up to 256 record types); there is no
new runtime representation.

`Name { field = value; ... }` requires every field exactly once, with exact
types. Initializers evaluate in written order; storage follows field declaration
order. Record values can be held by local bindings, read via `p.field`,
passed as parameters and returned by value. `pub` record types can be imported
by qualification or selective import. A public function cannot expose a
private record type in its signature. Type annotations and constructors both
honor lexical shadowing: a local can hide a type or module alias, and an
earlier parameter can hide a name in a later parameter's annotation.

```l
var original = Point { x = 20; y = 22; };
var p: Point = original;
p.x = 0;
p = original;
```

In a `do` body, a local `var` can be updated with `p.field = value` or
replaced with `p = other`. Field writes require the exact scalar field type,
and whole-record assignments require the same nominal type. Both assignments
yield the right-hand value. Records are copied by value, so writing `p.x`
does not change `original.x`. Record `let` bindings and parameters remain
read-only, and writes to temporary records or chained fields are not supported.

Anonymous record types and legacy positional constructors remain syntax-only.
Nested records, record equality and module record constants are not supported.

### Transparent type aliases

At module scope, `type Count = int;` and `pub type Position = Point;` give
existing types another name, not a new identity. An alias can refer to `int`,
`bool`, `byte`, `string`, a named nominal record, or another alias. In contrast,
`type Point = { x: Count; y: Count; };` declares a new nominal record.
`void`, `auto`, and compound alias targets such as list and function types
are not supported.

Aliases support forward references but cannot form cycles. They are private
unless marked `pub`. Use public aliases through a qualified name
(`geometry::Position`) or a selective import (`import app.geometry::{Position as P};`).
A public alias cannot expose a private underlying nominal type, even through
another alias.

Use aliases in parameter and result types, local annotations, scalar module
constants and scalar record fields. An alias resolving to a record also works
as a constructor name: `P { x = 4; y = 5; }` constructs a `Point`. The compiler
uses the resolved type throughout; aliases add no runtime type tags or bytecode
metadata.

In the [points demo](../../examples/new_project/points_demo.l),
[`geometry::point`](../../examples/new_project/geometry.l) constructs and returns
a `Position`, which the caller uses as a `Point`. The demo exits with status 42:

```sh
make stage1
node bootstrap/stage1/compile_project.mjs --manifest examples/new_project/package.json app.points_demo > build/new-points.lbc
./build/l run build/new-points.lbc
```

### Compiling multiple modules

```sh
make stage1
node bootstrap/stage1/compile_project.mjs --manifest examples/new_project/package.json app.main > build/new-project.lbc
./build/l check build/new-project.lbc
./build/l run build/new-project.lbc   # exit 42
```

The Node.js 22+ adapter maps dotted module names to files using explicit version-1
manifest roots and direct package dependencies. It supplies immutable source
snapshots to the L driver; it does not parse source or link function calls.
Stage 1 validates headers, discovers reachable modules, rejects cycles with the
cycle path, and compiles dependencies before their importers. Only the entry
module supplies `pub let main = fn(): int => …;`.

Use `import app.math;` with `app::math::sum(...)`, `import app.math as math;`
with `math::sum(...)`, or `import app.math::{sum as total};` with `total(...)`.
Only `pub` functions, values and types are accessible from another module.
Transitive imports are loaded but are not visible unless imported directly.
Functions can recurse within their own module; mutual recursion across modules would require a
forbidden import cycle. Types, argument evaluation order and the 1.9 bytecode
format are the same as for the stdin driver.

The project driver bounds discovery to 256 reachable modules and 4096 import
edges; the 65535-byte source limit and parser arenas apply per module. Functions
and emitted code share the compiler's existing program arenas, and the VM's
instruction budget still applies to compilation. Project diagnostics include
the failing source filename and location. `tests/stage1-project.mjs` checks
emitted bytecode and compares successful results, compilation errors and
runtime traps against equivalent Stage 0 legacy source.

### Standard stream I/O

The project compiler supports the four fixed declarations in
[`stdlib/io.l`](../../stdlib/io.l). Register `stdlib` under the `std` prefix
with a package dependency and import `std.io` explicitly. Aliases and
selective imports work as for other modules. Only the exact public extern
signatures in `std.io` receive intrinsic bodies; there is no general FFI.

- `read_byte(): int` consumes one stdin byte, returning 0..255, or `-1` at EOF
  (including repeated EOF reads). Check for `-1` before narrowing to `byte`.
- `write_byte(byte): void` writes one raw byte to stdout.
- `write_string(string): void` and `write_error(string): void` write all bytes
  to stdout and stderr respectively, including NULs, with no added newline.

Use `let _ = io::write_string("hello"); in 0` to sequence a `void` call.
An unannotated discard binding whose initializer returns `void` is evaluated
in order but introduces no variable. `void` functions return no value; they
can end with a `void` call or a conditional with two `void` branches.
Stream intrinsics cannot run in constant initializers. Writes flush before
returning; I/O failures trap with status 70 and do not roll back earlier I/O.
The existing 1.9 opcodes and VM provide these semantics.

```sh
make stage1
node bootstrap/stage1/compile_project.mjs --manifest examples/new_project/package.json app.echo > build/new-echo.lbc
printf 'abc\n' | ./build/l run build/new-echo.lbc
```

The [echo example](../../examples/new_project/echo.l) imports a string and
function from another module, sends its greeting to stderr, and copies input
bytes unchanged to stdout until EOF. It uses `while`, not recursion, so it
has no program-imposed byte cap. The existing VM instruction budget still
applies.

## Limits and verification

The **65535-byte total input limit is this Stage 1 seed's buffer profile**, not a
new language rule or a Stage 0 source-file limit. It also bounds decoded strings:
quotes and escapes consume input capacity. The existing VM still enforces its
10-million-instruction, 256-call-depth and 128-MiB working-memory limits; satisfying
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
Let models additionally check ordered binding links, nested values/bodies, body
precedence, argument-list ownership, retained strings, delimiter diagnostics,
empty/duplicate/unresolved bindings, and exact flat/nested resource boundaries.
Annotation models check all seven written type kinds, mixed inferred/annotated
bindings, qualified-name spans, malformed types, type-node/name-chain exhaustion,
shared budgets across declarations and unchanged nesting limits. Large success
and failure fixtures are isolated to stay within the existing VM instruction budget.
Record models check empty/nested/annotated fields, order and independent argument
links, retained strings, let composition, field-access precedence, delimiter and
lexical failures, exact arena/depth limits, block/record disambiguation and shared
budgets/rollback through statement and file parsers.
Conditional models check all three child links, independent argument links,
retained strings, nearest-else association, full alternative precedence, keyword
boundaries, mixed legacy statements, separator/lexical diagnostics, all three
nesting boundaries, branch-pair allocation failure and arena budgets shared with
records, declarations and later signatures. No input branch is executed.
Function-expression models check primitive/named parameter/result types, ordered
parameters, qualified type spans, independent argument links, nested bodies,
strings, calls, unresolved captures/duplicates and malformed signatures/bodies.
Exact limits cover parameters, late signature allocation, nesting shared with
statements/namespaces and arena exhaustion in later declarations. Declaration
function counts stay independent; all tests parse input functions, never run them.
Function-type models additionally check higher-order and curried signatures,
anonymous parameter/result links, named types, malformed constructors, lexical
errors, exact parameter/result recursion limits and arena-exhaustion stages.
Statement/file models exercise shared depth, later-signature exhaustion and
all-arena rollback after earlier strings and declarations.
Record-type models check all primitive/named fields, empty/nested records,
composition with function types, independent field/parameter links, raw spans,
duplicates, malformed fields and lexical failures. Exact shared-depth and
field/type-node exhaustion cases run through expression, statement and file
parsers, including rollback after earlier strings and later declarations.
List models check empty/trailing-comma forms, full element precedence, mixed and
nested values, independent element/argument links, copied strings, trivia and
postfix indexing. Exact arena/depth boundaries include nested empty lists,
index-node exhaustion, shared statement/namespace limits and rollback after
strings or in later declarations. No input list or index is evaluated.
List-type models check all primitive/named elements, nested function/record/list
descriptors, independent parameter/element links, trivia, malformed constructors
and lexical failures. Exact shared-depth and arena boundaries include root and
element-type allocation failures, later statements/signatures and rollback after
earlier strings. Legacy list-typed declarations/aliases remain rejected.
File-binding models check optional primitive/named/compound annotations, independent
declaration/expression links, raw names, visibility flags, mixed legacy declarations,
nested/reopened namespaces, strings, duplicates and unresolved references. They
exercise streaming binding handoff, malformed declarations, all-arena rollback,
exact declaration/expression/depth limits and independence from function/statement
budgets. The largest fixture uses wider generated assertion chunks and one parse
per VM run to stay within unchanged bootstrap function/instruction limits.
Type-declaration models check all target forms, visibility/name metadata,
compound child links, mixed legacy/provisional declarations, namespaces, strings,
unresolved cycles, malformed targets and lexical failures. Exact declaration,
target-arena and depth boundaries include later signatures and rollback. Lexer
models additionally check `type` boundaries and Stage 0 identifier compatibility.
Statement/file models check streaming handoff, shared depth and all-arena rollback
when a binding fails after earlier declarations or retained strings.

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

### Validation snapshot

At parser implementation `4dd9e68`, the independent suites pass through both
source and serialized execution:

| Suite | Fixtures | Modeled checks |
| --- | --- | --- |
| Lexer | 1175 | 95048 token checks |
| Expressions | 351 | 25352 expression-node checks |
| Statements/locals | 409 | 14704 statement + 22752 expression-node checks |
| Module/import headers | 168 | 44012 header-node checks |
| Function files/globals | 478 | 135036 checks across all four arenas |

The file suite uses 185 batches and 805 commands. These are model assertion
counts, **not L-source coverage**. Stage 0 C coverage remains 2596/2596 lines,
163/163 functions and 2660/2660 branches (100%). Hosted results for this exact
implementation are available in [PR #18's CI](https://github.com/flakesonnix/l/actions/runs/42817722271).
