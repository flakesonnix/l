# `.lnix` grammar — Phase 2a (design)

Status: **design only.** No parser, evaluator, CLI verb, or `.l` lowering is
specified here beyond what a Phase 2a implementation must accept/reject.
`.lnix` remains a reserved mode with no verb (`docs/MODES.md`: mode `nix`,
exit 65 for every verb) until an implementation phase changes that registry.

Phase 2a defines one thing: the literal `.lnix` data grammar, its limits,
its canonical form, and the schema boundary above it. Everything that would
make `.lnix` an expression language — bindings, conditionals, operators,
imports, functions, calls, paths, interpolation — is **deferred**, with the
entry criteria for revisiting each item recorded in §10.

## 1. Grounding: what exists today

### 1.1 `bootstrap/lpkg/data.mjs` — the literal grammar `.lnix` extends

`parseData` is the only `.lnix`-shaped parser in the tree. Verified facts
(`bootstrap/lpkg/data.mjs`):

| Aspect | Current behaviour | Lines |
| --- | --- | --- |
| Values | record `{ ident = value; … }`, list `[value, …]`, string, decimal integer. Nothing else. | 77–109 |
| Record keys | bare `[A-Za-z_][A-Za-z_0-9]*` only; no quoted, hyphenated, or dotted keys; duplicates rejected; `;` required after every field | 3, 81–91 |
| Lists | comma-separated; trailing comma accepted; `[1 2]` rejected | 93–103 |
| Strings | `"`…`"`; raw bytes printable ASCII (32–126) or escapes `\" \\ \n \r \t \0 \xHH` (`\x` takes exactly two hex digits, either case); decoded bytes must be valid UTF-8; no `\'`, `\b`, `\f`, `\u` | 6–8, 48–76 |
| Integers | `[0-9]+` only — no sign, no hex/float/exponent; magnitude ≤ 2147483647; leading zeros accepted | 4, 104–108 |
| Booleans / null | **absent** — `true`, `false`, `null` all fail with "expected an L record, list, string or decimal integer" (verified by execution) | 104–105 |
| Comments | `//` line and non-nested `/* … */` only (`#` is rejected); unterminated block comment rejected | 26–37 |
| Whitespace | space, tab, CR, LF | 5 |
| Limits | nesting `depth > 16` rejected at `value()` entry; source must be valid UTF-8 with no NUL byte; trailing input after the root value rejected | 11–12, 77–78, 110–118 |
| Errors | `line:col: message` | 15–19 |
| Formatting | 2-space indent, `key = value;` per field, one list item per line with trailing comma, empty `[]`/`{}`; field order is caller-supplied, never sorted | 130–144 |

Two formatter/parser asymmetries an implementation must not inherit
(verified by execution against `data.mjs`):

- `formatData({a: true})` emits `a = {};` — the `typeof` dispatch at
  `data.mjs:131–142` has no boolean case, so a boolean silently becomes an
  empty record. A `.lnix` formatter needs an explicit boolean case.
- `formatData({a: -5})` emits `-5`, which `parseData` then rejects
  (no sign in the integer token). Negative integers are therefore currently
  **unrepresentable round-trip** in `lpkg.l`/`lpkg.lock` files.

Also note `string()` allocates `new Uint8Array(source.length)` per call
(`data.mjs:13, 48`): reuse the grammar, not that allocation strategy, if the
65535-byte file limit in §6 is adopted.

### 1.2 Consumers that already speak this grammar

- **Package manifest** (`lpkg.l`): `parseData` plus an exact-key schema in
  `bootstrap/lpkg/lpkg.mjs:65–72` — exactly `version` (= 1), `name`,
  `prefix`, `source`, `dependencies`; file ≤ 65535 bytes
  (`lpkg.mjs:30, 56`); each dependency is either a relative-path string or a
  `{git, rev}` record validated by `gitDependency`
  (`bootstrap/lpkg/git.mjs:112–125`, public HTTPS URL, 40 lowercase hex rev).
- **Lock graph** (`lpkg.lock`): same parser, schema `validGraph`
  (`bootstrap/lpkg/lock.mjs:29–54`): `version`/`root`/`packages`, ≤ 256
  packages, ≤ 1024 edges, ≤ 4 MiB file. Field order does not affect graph
  identity (semantic comparison is by value, `lock.mjs:130–143`).

Lesson carried into §7: grammar and schema are separate layers. The grammar
accepts any literal tree; a per-file-kind schema (host code) rejects the
wrong shape. `.lnix` Phase 2a keeps that split.

### 1.3 Stage 0 constant folding (`bootstrap/stage0/constants.c`)

`expression_value` folds a **single int32 cell** (int/bool/string-handle):

- Supported: int/bool/string literals, references to module constants
  (forward references, cycle detection via visiting/folded states),
  string `.length`/indexing, `byte()` narrowing checks, unary `+ - !`,
  binary `+ - * / % == != < <= > >=`, short-circuit `&&`/`||`.
  Overflow, division by zero, `INT32_MIN / -1`, byte-range and
  string-bounds failures are compile errors when evaluated (lines 39–64).
- Rejected by the `default:` case (line 65): calls, `let`, `if`, record/struct
  literals, array indexing, extern/host calls, static reads, assignments.
  This matches the documented rule: "Calls, mutable-static reads, `let` and
  conditionals are not constant initializers" (`README.md` Constants;
  `docs/STAGE0.md` "Constants and storage").
- Budgets: 256 nesting (`L_MAX_DEPTH`, `bootstrap/stage0/l.h:37`), 1024
  constants program-wide, 1024 strings ≤ 65535 bytes each.

Stage 0 *does* have runtime `let`/`if` (`README.md` "Local values and
conditionals"), but they are explicitly **not** compile-time folds: array
lengths, switch labels, enum members and constant/static initializers still
reject them.

### 1.4 Stage 1 folding (`bootstrap/stage1/values.l`, provisional compiler)

`values.l` folds module values into one `int folded[max_values]` cell
(max 1024 values, `bootstrap/stage1/symbols.l:16`; depth cap 96,
`values.l:12`). Its header states the limit plainly: "Only scalar types and
folded bits survive into subsequent modules" (lines 1–2). Concretely:

- `check()` (lines 91–171) accepts integer/bool/text literals, name
  references (lexical or module), string `.length`/index, `byte`/`int`
  conversions, unary/binary operators, `if` (bool condition, both branches
  checked, branch types must match exactly — lines 146–153) and `let`
  (sequential bindings, optional annotation must match — lines 154–168).
  Everything else — calls, records, lists, functions — hits
  `diag::reject(Error::Constant)` at line 169.
- `evaluate()` (lines 217–280) evaluates `if` by evaluating only the
  selected branch (lines 266–271), `let` bindings sequentially into an
  `int` locals array (lines 272–277), and `&&`/`||` short-circuit in
  evaluation while `check()` still visits both sides (lines 260–261).
- Parser budgets above it: 2048 expression nodes, depth 48
  (`bootstrap/stage1/provisional/expressions.l:6–7`); the provisional parser
  already *tokenises* `let`, `if`, records, lists and `fn` (lines 14–46,
  420–459, 544–579) — folding is what rejects them.
- Documented Stage 1 subset ceiling: "Lists, closures, first-class
  functions, dynamic strings, nested record fields … are outside the
  subset" (`README.md` "Supported Stage 1 subset").

### 1.5 Consequence for Phase 2a

Neither existing folder can evaluate an attribute-set/list tree: Stage 0
folds scalars only and rejects `let`/`if`; Stage 1 folds scalars only and
its single-int cell cannot carry a tree even where its `let`/`if` checkers
accept the syntax. The Phase 2a evaluator is therefore a **tree parser in
the `data.mjs` lineage**, not a reuse of either constant folder. That is
also stronger than the purity design sketched in `docs/MODES.md`
(reachability scan over verified bytecode rejecting host calls): in the 2a
grammar there is no call, name, path, import, or extern syntax at all, so
purity holds by construction, and string *contents* are inert data
(§4.3, §9).

## 2. Decision summary

| Feature | Phase 2a | One-line rationale (detail in §10) |
| --- | --- | --- |
| Attribute sets `{ k = v; }` | **Include** | Identical to `data.mjs` records; every existing `lpkg.l`/`lpkg.lock` is already this shape |
| Lists `[v, …]` | **Include** | Identical to `data.mjs` lists (trailing comma allowed); heterogeneity is a schema question |
| Strings | **Include** | `data.mjs` escapes only; no interpolation, no indented strings |
| Integers | **Include, signed** | Lexical `-` added: range −2147483648…2147483647 (one token change; old files unaffected) |
| Booleans `true`/`false` | **Include** | Both folders already have a bool scalar; configs need flags; absent from `data.mjs` today (§10.1) |
| `null` | **Exclude** | No precedent in `data.mjs`, Stage 0 scalars, or current schemas (absence of a field carries it) |
| `let` bindings | **Defer (2b)** | Neither folder folds a tree-valued binding; needs env/scoping semantics (§10.2) |
| `if` expressions | **Defer (2b)** | Branch-type discipline for trees is undefined; Stage 1 form is scalar-only (§10.3) |
| Imports | **Defer (2b+)** | A host resolver (canonical paths, containment, cycles, budgets), not grammar (§10.4) |
| Functions / calls | **Defer (indefinite)** | Function values are not serialisable data; would void purity-by-construction (§10.5) |
| Operators (`+`, `==`, `!`, indexing, `.field`, …) | **Defer (2b)** | Needs per-kind type rules + overflow/short-circuit semantics over trees (§10.6) |
| Names/references, self-reference, `inherit` | **Exclude (2a)** | No binding syntax exists for a name to refer to |
| Path literals (`./x`, `/etc/x`) | **Exclude** | Filesystem access as syntax; paths enter `.lnix` only as strings (§9) |
| Quoted/dotted/hyphenated keys | **Defer (2b)** | Bare-ident keys cover all current schemas; quoting needs collision/escaping rules (§10.7) |
| `#` comments, floats, hex ints, `+1` | **Exclude (2a)** | Keep the `data.mjs`/Stage 0 intersection; `#` can be added compatibly later (§10.7) |

## 3. Lexical grammar (EBNF)

Whitespace and comments (`WS`) may appear between any two tokens.
`//` runs to LF or EOF; `/* … */` is non-nested and must terminate.
`#` is not a comment in 2a (inside a string it is ordinary data, as in
`data.mjs`).

```ebnf
File        := WS Value WS EOF
Value       := AttrSet | List | String | Integer | Bool
AttrSet     := "{" WS (Key WS "=" WS Value WS ";")* WS "}"
List        := "[" WS (Value WS ("," WS Value WS)* ","?)? "]"
Key         := Ident                      (* excluding "true" / "false", §3.1 *)
Ident       := [A-Za-z_] [A-Za-z_0-9]*
String      := '"' (PrintableASCII | Escape)* '"'
Escape      := "\" ( '"' | "\" | "n" | "r" | "t" | "0"
                     | "x" HEXDIG HEXDIG )
Integer     := "-"? [0-9]+                (* range-checked, §5 *)
Bool        := "true" | "false"
PrintableASCII := %x20-21 | %x23-5B | %x5D-7E   (* excludes '"' and '\' *)
HEXDIG      := [0-9A-Fa-f]
WS          := ( %x20 | %x09 | %x0D | %x0A | LineComment | BlockComment )*
LineComment := "//" *( %x20-7E ) ( LF | EOF )
BlockComment:= "/*" *( CharNotStarOrSlash | "*" ) "*/"   (* non-nested *)
```

### 3.1 Lexical rules that need care

- **`true`/`false` are keywords, not identifiers.** A bool token is only
  recognised when the following character is not `[A-Za-z_0-9]`
  (`truex` is a name, hence a parse error as a value). Consequently
  `true`/`false` cannot be attribute-set keys in 2a. No current schema uses
  them as keys. All other words (`let`, `if`, `import`, `fn`, `null`, …) are
  ordinary identifiers grammatically — usable as keys, never as values.
- **Strings** replicate `data.mjs` exactly: raw characters must be printable
  ASCII excluding `"` and `\`; the only escapes are `\" \\ \n \r \t \0 \xHH`;
  the decoded byte sequence must be valid UTF-8 (so non-ASCII text is
  written as `\xHH` UTF-8 bytes, e.g. `"caf\xc3\xa9"`). There is no string
  interpolation: `"${HOME}"` is a literal 7-byte string (§9).
- **Integers** are an optional `-` immediately followed by decimal digits
  (no space, no `+`). Leading zeros are accepted on input (`007` = 7) and
  removed by the canonical formatter; `-0` parses as `0`. The magnitude must
  be accumulated with a checked algorithm — not `data.mjs`'s
  `Number(token) > 2147483647` test (`data.mjs:104–108`), which cannot
  represent the sign extension: magnitude ≤ 2147483647 unsigned,
  ≤ 2147483648 when `-` is present.
- **No floats, hex, or exponents**: `1.0`, `0x10`, `1e3` are parse errors
  (trailing-input / expected-value errors at the offending character).
- **Source encoding**: valid UTF-8, no NUL byte anywhere (including inside
  comments), no byte-order mark. Tab/CR/LF/space are the only whitespace;
  other Unicode spaces are parse errors.

## 4. Values and evaluation semantics

### 4.1 Value model

Evaluation is parsing: a `.lnix` file denotes exactly one immutable tree

```
Value ::= AttrSet(ordered map Ident → Value)
        | List(Value*)
        | String(bytes, valid UTF-8)
        | Int(−2147483648 … 2147483647)
        | Bool(true | false)
```

There is no environment, no memoisation, no sharing observable in the
result: two occurrences of the same literal are two copies. Because `let` is
deferred (§10.2), a bare name has nothing to refer to and is a parse error.

### 4.2 Attribute sets and lists

- Duplicate keys within one set are a parse error
  (`duplicate field '<key>'`, as in `data.mjs:86`). The same key in
  different (nested or sibling) sets is fine.
- Field order is preserved by the parser and formatter (round-trip), but is
  **not** semantic: `{a = 1; b = 2;}` and `{b = 2; a = 1;}` denote equal
  values (mirroring lock-graph comparison, `lock.mjs:130–143`). List order
  **is** semantic.
- Lists are heterogeneous at grammar level. A schema may require homogeneity
  or a mixed union per field (package `dependencies` is the precedent:
  path strings and `{git, rev}` records in one list, `lpkg.mjs:76–79`).
- There is no merging, concatenation, indexing, or recursive
  self-reference in 2a: `{ a = a; }` is a parse error (bare name), and
  `{ a = { b = 1; }; }` does not create a scope in which `a` is visible.

### 4.3 Purity

The 2a grammar contains no application, name resolution, import, path,
environment, or host-call syntax — there is nothing to execute. Any byte
sequence inside a string (shell text, `${…}`, paths) is inert data.
Filesystem access, when a host needs it (reading the `.lnix` file itself,
resolving schema path strings, fetching Git dependencies), happens in host
code under that host's existing rules (§7), never inside evaluation. This
realises the "` .lnix` never executes a shell" rule in `docs/MODES.md` by
construction rather than by post-hoc reachability scanning.

### 4.4 No operators

`1 + 2`, `"a" + "b"`, `!true`, `x && y`, `v[0]`, `s.length`, `(v)` are all
parse errors in 2a (parentheses are not grouping in this grammar). Stage 0
has no string concatenation at all (`docs/STAGE0.md`, Strings), so no
operator should be assumed to exist for strings in any later phase without
an explicit design (§10.6).

## 5. Integers and booleans (the two extensions over `data.mjs`)

- **Bool** is the only new literal kind. Both Stage 0 (`EX_BOOL`,
  `constants.c:12`) and Stage 1 (`kind::Bool`, `values.l:99, 222`) already
  fold a bool scalar, and app/workspace configs need flags that today would
  have to be encoded as `0`/`1` or `"yes"` strings. The schema layer must
  distinguish `true` from `1` (a host-language `typeof` check, not truthiness).
- **Signed integers** extend the token only. Stage 0/1 `int` is signed
  32-bit; `-2147483648` is a legitimate value that unsigned `data.mjs`
  cannot write at all, and Stage 1 needs a special `min_literal` case to
  spell it via unary minus (`values.l:95–96, 134, 249`). Lexing the sign
  avoids that special case. Every currently-valid `lpkg.l`/`lpkg.lock`
  (unsigned magnitudes only) remains valid `.lnix`; the converse is false —
  a `.lnix` file using `true`/`false` or a negative integer is **not** a
  valid `lpkg.l`, and writers for `lpkg.l`/`lpkg.lock` must keep rejecting
  bool/negative values at schema level before formatting (§6).

## 6. Canonical formatting and limits

Formatting (for files a tool *writes*) follows `formatData` (`data.mjs:131–144`),
extended with the two cases it lacks:

- AttrSet: `{`, then `  key = value;` lines (2 spaces per level), then `}`.
  Empty set is `{}`.
- List: one item per line ending with `,`, then `]`. Empty list is `[]`.
- String: `"`…`"` with `\" \\ \n \r \t \0` short escapes and `\xhh`
  (lowercase) for any other byte outside 32–126.
- Integer: decimal, `-` only for negative values, no leading zeros.
- Bool: `true` / `false` (explicit formatter case — see the `a = {};`
  defect in §1.1).
- File ends with exactly one `\n`. Field order is the order supplied by the
  schema/writer, never sorted.

Hard limits for a 2a parser (exceeding any is a parse/limit error, §8):

| Limit | Value | Grounding |
| --- | --- | --- |
| File size | ≤ 65535 bytes | `lpkg.mjs:30` manifest cap; Stage 1 lexer input buffer |
| Container nesting | `value` depth ≤ 16 → at most 17 nested containers incl. root | `data.mjs:77–78` (verified: 17 nested lists parse, 18 rejected); far below Stage 0 (256) / Stage 1 (48) because `data.mjs` schemas are shallow |
| Integer range | −2147483648 … 2147483647 | int32 everywhere (`constants.c:4–7`, `values.l:13–14`) |
| AttrSet keys | unique per set | `data.mjs:86` |
| Schema caps (not grammar) | e.g. ≤ 256 packages/members, ≤ 1024 dependencies/edges | `lpkg.mjs:28–29`, `lock.mjs:11–12` |

Depth counting, concretely: the root value is depth 0 and every nested
value increments depth by 1, regardless of kind (`data.mjs:77–109`); a value
entered at depth 17 is rejected. A future phase may raise this to the
Stage 1 figure (48) only with a node-budget design (§10.2); 2a copies the
`data.mjs` budget so no existing manifest or lock can become unparseable.

There is intentionally **no total-node cap** in 2a beyond file size +
depth (the `data.mjs` parser has none); if a host implementation imposes
one for safety it must be ≥ what a 65535-byte file at depth ≤ 16 can
contain, and the cap belongs in that host's documentation, not here.

## 7. File kinds: grammar vs schema

The grammar accepts any root `Value`; each `.lnix` file kind adds a schema
checked by host code after parsing (the `readPackage`/`validGraph` split,
§1.2). All three 2a kinds require an AttrSet root.

1. **Package manifest** (`package.lnix`, the `.lnix` spelling of `lpkg.l`):
   exactly `version = 1`, `name`, `prefix`, `source`, `dependencies`, with
   the same field rules as `lpkg.mjs:65–79` (name regex, relative `source`
   staying inside the package, dependencies ≤ 1024, each a relative-path
   string or `{git, rev}` per `git.mjs:112–125`). A conforming 2a manifest
   that uses no bool/negative values is byte-for-byte a valid `lpkg.l`.
2. **Application config** (`app.lnix`): no standard schema in 2a. The
   consuming application defines required/optional keys and value kinds;
   the grammar only guarantees a literal tree. Path-*strings* inside config
   are inert data; if the host opens them, containment/symlink rules are
   host policy (cf. `source` must stay inside its package, `docs/LPKG.md`).
3. **Workspace** (`workspace.lnix`): a new schema, deliberately minimal:
   `version = 1` (int), `members` (list of relative-path strings, ≤ 256,
   host-resolved package directories — in 2a these are *data read by the
   host*, not evaluator imports, §10.4), and optional host-defined settings.
   Workspace membership does not replace per-package dependency declaration:
   imports still require a direct dependency, as today.

Schemas reject unknown or missing keys where the kind says "exactly"
(package manifest, workspace `version`/`members`); app-config schemas are
owned by their applications and may allow extra keys.

## 8. Diagnostics

Errors keep the `data.mjs` shape — `line:col: message` (1-based line,
column of the offending token), with the file path prepended by the host.
Messages reused verbatim where the construct is reused
(`duplicate field '<key>'`, `integer is out of range`,
`unterminated block comment`, `unterminated string`,
`invalid L string escape` → `.lnix string escape` wording is an
implementation choice, the *condition* is normative). New conditions:

| Condition | Diagnostic (message) |
| --- | --- |
| Value expected, found `let`/`if`/`import`/name/`(`/operator/path token | `expected an .lnix value` |
| Integer magnitude out of range for its sign | `integer is out of range` |
| Nesting depth exceeded | `.lnix nesting exceeds 16 levels` |
| Duplicate key | `duplicate field '<key>'` |
| `true`/`false` used as a key | `expected a field name` |
| Trailing input after root value | `unexpected input after the .lnix value` |
| File > 65535 bytes, NUL byte, invalid UTF-8, BOM | `file exceeds 65535 bytes` / `unexpected NUL byte` / `string is not valid UTF-8` (host may add encoding detail) |
| Schema mismatch (wrong key/kind/count) | host/schema message naming the file kind, e.g. `expected a version 1 package manifest: <path>` |

Deferred constructs (§10) must fail as parse errors in 2a — never silently
accepted-and-ignored, and never partially evaluated.

## 9. Examples

Accepted files are shown in canonical form (§6). Comments (`//`, `/* */`)
may appear between tokens anywhere.

### 9.1 Package manifest — `package.lnix`

Also a valid `lpkg.l` (no bools/negatives used):

```lnix
{
  version = 1;
  name = "hello";
  prefix = "hello";
  source = "src";
  dependencies = [
    "../helper",
    {
      git = "https://github.com/owner/lib.git";
      rev = "0123456789abcdef0123456789abcdef01234567";
    },
  ];
}
```

### 9.2 Application config — `app.lnix`

Uses the two 2a extensions (bool, negative int); the meaning of `-1` is
schema-defined by the application:

```lnix
{
  listen = {
    host = "127.0.0.1";
    port = 8080;
    backlog = -1;
  };
  workers = 4;
  debug = false;
  features = [
    "logging",
    "metrics",
  ];
  limits = {
    timeout_ms = 2500;
    retries = 3;
    memory_limit_mb = -1;
  };
  log_path = "var/log/app.log";
}
```

`log_path` is inert string data in the `.lnix` file. Whether the host opens
it, and under what containment rules, is application policy (§7).

### 9.3 Workspace — `workspace.lnix`

```lnix
{
  version = 1;
  members = [
    "packages/hello",
    "packages/helper",
    "stdlib",
  ];
  settings = {
    locked = true;
    max_packages = 256;
  };
}
```

`members` entries are path strings the host resolves with its own
canonicalisation/containment rules (as `lpkg` does for `source` and local
dependencies today); the evaluator never opens them (§10.4).

### 9.4 Rejected constructs

Each snippet is the *value* position shown; expect the §8 diagnostic.
Shell and filesystem *text inside strings* is accepted as data — execution
syntax is what is rejected.

```lnix
{ init = run "make all"; }                 // bare name / application: expected an .lnix value
{ init = builtins.exec "sh"; }             // name (.field is not a value either)
{ init = "make all"; }                     // ACCEPTED — inert string, never executed
{ s = "${HOME}/bin"; }                     // ACCEPTED — literal string, no interpolation
{ cfg = readFile "/etc/passwd"; }          // function call: expected an .lnix value
{ cfg = ./secret.txt; }                    // path literal: '.' is not a value start
{ cfg = /etc/passwd; }                     // absolute path literal likewise
{ data = import "./other.lnix"; }          // import deferred (§10.4)
import "./other.lnix";                     // statement form likewise
let root = "src"; in { source = root; }    // let deferred (§10.2); bare name root also invalid
{ a = if true then 1 else 2; }             // if deferred (§10.3)
{ f = fn (x: int): int => x; }             // functions deferred (§10.5)
{ f = x: x; }                              // Nix-style lambda likewise (':' , bare name)
{ v = 1 + 2; }                             // operator deferred (§10.6); trailing input at '+'
{ v = base + 2; }                          // name reference likewise
{ s = "a" + "b"; }                         // no string concatenation (§4.4)
{ v = null; }                              // excluded kind (§2)
{ v = 1.5; }                               // float: unexpected input at '.'
{ v = 0x10; }                              // hex: unexpected input at 'x'
{ v = -2147483649; }                       // integer is out of range
{ a = 1; a = 2; }                          // duplicate field 'a'
{ a = 1 }                                  // expected ';' (field terminator required)
{ "a-b" = 1; }                             // quoted keys deferred; expected a field name
[ 1 2 ]                                    // expected ',' or ']'
{ true = 1; }                              // bool is not a key (§3.1)
{ s = "\q"; }                              // invalid string escape
{ s = "unterminated; }                     // unterminated string
/* never closed { a = 1; }                  // unterminated block comment
{ a = 1; } garbage                         // unexpected input after the .lnix value
```

## 10. Deferred items: rationale and entry criteria

### 10.1 Booleans — included

`true`/`false` are literal keywords (§3.1, §5). Grounding: both folders
already represent bool as a folded scalar (`constants.c:12`,
`values.l:99`), Stage 0's lexer reserves them (`TK_TRUE`/`TK_FALSE`), and
every schema author currently fakes flags with ints/strings. This is the
only new value *kind* in 2a; it needs no evaluation machinery.

### 10.2 `let` bindings — deferred to 2b

Form under consideration (not 2a grammar): the L spelling already used by
both Stages — `let name = value; … in body` (Stage 0 runtime;
`provisional/expressions.l:420–428`).

Why not 2a: a `let` whose binding is an attrset/list cannot fold through
either existing folder — Stage 0's constant folder rejects `let` outright
(`constants.c:65` default case) and Stage 1's `let` evaluation writes into
an `int` locals array keyed by expression node (`values.l:29–32, 272–277`),
i.e. scalar bindings only. A tree-valued `let` therefore needs new
semantics that neither folder supplies: sequential vs recursive binding,
shadowing a binding by its own initializer (Stage 0 runtime `let` allows
reading the outer same-name value), undefined-name and cycle diagnostics,
and whether canonical formatting preserves the binding or inlines the
expanded tree. None of that is needed to express any current
`lpkg.l`/`lpkg.lock`/config file within the 65535-byte limit.

2b entry criteria: (a) env-based tree evaluator design answering the four
questions above; (b) node/depth budget decision (the 2048-node / depth-48
Stage 1 budgets are the reference points, `expressions.l:6–7`);
(c) a named consumer file that cannot be written readably by repeating
literals.

### 10.3 `if` expressions — deferred to 2b (with `let`)

Form under consideration: `if cond then a else b`, mandatory `else`, as in
Stage 0 runtime and Stage 1 (`values.l:146–153`).

Why not 2a: Stage 1's rule — condition `bool`, both branches checked,
branch types *exactly equal* — is well-defined for scalars but undefined
for trees in 2a, where lists are legitimately heterogeneous (§4.2) and no
value-type discipline exists yet. Stage 0's folder rejects `if` entirely;
its runtime `if` is explicitly not a fold. Adopting the Stage 1 spelling in
2a would silently restrict branches to scalars, which is the opposite of
what config files need. `if` only becomes coherent together with the 2b
pure-expression layer (name references to `let` bindings, a bool-producing
condition language, and a branch-compatibility rule).

2b entry criteria: the `let` criteria plus a branch rule (one of: exact
structural kind equality, schema-decides-after-selection with both branches
still purity-checked, or a nominated scalar subset), and short-circuit
accounting consistent with §10.6.

### 10.4 Imports — deferred to 2b+ (host resolver, not grammar)

No `import` syntax in 2a. A future form might be a string-literal path in
value position (`{ cfg = import "shared.lnix"; }`), but the load-bearing
decisions are all host-side and already have machinery to reuse or bound:
canonicalisation and inside-root containment (`lpkg` `within()` /
"must be inside its package" rules), symlink refusal, cycle detection over
a delegated graph (Stage 0 module DAG, ≤ 256 modules; `lpkg` snapshot
≤ 256 packages / ≤ 1024 edges / 65535 snapshot text bytes), and the trust
question that an imported file is *data* whose schema is checked like any
other, never code that runs.

2a workspaces compose through host-read member manifests (§9.3) precisely
so this resolver is not on the critical path. Entry criteria: a workspace
that must merge (not merely list) member attrsets, plus a resolver spec
covering containment, cycles, budgets, and error attribution per file.

### 10.5 Functions and calls — deferred indefinitely

No `fn`, no `\`/`:`-lambda, no application, no builtins namespace in 2a.
Grounding: function values are not serialisable to the §6 canonical form;
the Stage 1 provisional parser recognises `fn` syntax
(`expressions.l:544–579`) but its folder rejects `Function`/`Call` nodes
(`values.l:169`) and closures/first-class functions are outside the
documented subset; Stage 0 functions are statically typed direct calls,
which would import a type system into a data format. Function application
is also the construct that would break purity-by-construction (§4.3) and
force the `docs/MODES.md` reachability-scan design to become load-bearing
for `.lnix`.

Revisit only with: a typed pure-function design, a serialisation story for
results (functions may exist during evaluation but never in output), and
the verifier/reachability requirements written down first. No 2b commitment.

### 10.6 Operators and projections — deferred to 2b

`+ - * / %`, comparisons, `&&`/`||`/`!`, indexing, `.field`, `.length`:
both folders support the scalar subset (with checked overflow/division and
short-circuit *evaluation* but both-sides *checking*, §1.3–1.4), but
`data.mjs` has no operators, and over trees every operator needs a kind
rule (string `+`? attrset `==` order-sensitivity? list indexing bounds
diagnostics?) plus a decision on whether an unevaluated operand is still
checked. Bundling operators with the `let`/`if` layer (§10.2–10.3) keeps
one coherent "pure scalar expressions over literal trees" design instead
of three incompatible partial ones. The lexical `-` in §5 is **not** an
operator and does not belong to this item.

### 10.7 Lexical deferrals

- **Quoted keys** (`"a-b" = …`, `"a.b" = …`): defer to a phase that defines
  escaping and collision rules between bare and quoted spellings of the
  same key. All current schema keys are bare-ident-safe (§1.2). Note that
  hyphenated *values* (`"my-package"`) already work as strings today.
- **`#` line comments**: Stage 0 L accepts them; `data.mjs` does not.
  Adding `#` later is a safe superset (outside strings `#` is currently an
  error), so 2a keeps the smaller grammar and records the extension point.
- **Floats, hex/octal integers, `+1`, digit separators**: excluded. Config
  numbers that are not int32 (versions-as-strings, hashes, byte counts)
  are strings in every current schema.
- **Indented (multi-line) strings, `\u` escapes, interpolation**: excluded;
  `\xHH` byte escapes cover arbitrary UTF-8 in strings today (§3.1).

## 11. Compatibility invariants (for the implementation phase)

1. Every valid `lpkg.l` and `lpkg.lock` v1 file is a valid 2a `.lnix`
   file (2a is a strict superset: + bools, + signed integers).
2. The converse does not hold: `.lnix` files using `true`/`false` or
   negative integers must not be emitted as `lpkg.l`/`lpkg.lock`; those
   writers keep their existing schema rejections (and must not call
   `formatData` on a bool/negative value — §1.1).
3. Canonical formatting of a schema-valid package manifest reproduces
   `formatData` output for the same ordered tree (field order is
   schema-supplied, `data.mjs:130`), so `lpkg add`/`lpkg lock` rewrites
   stay byte-identical when the manifest stays within the old subset.
4. Depth, file-size, and integer-range limits in §6 are ≥ the limits every
   existing consumer already imposes on the files they feed this parser,
   so no current manifest/lock becomes unreadable.
5. Rejected-in-2a spellings (`let`, `if`, operators, imports, functions)
   are parse errors with §8 diagnostics, reserving the option to adopt the
   L spellings in 2b without a flag-day grammar change.
