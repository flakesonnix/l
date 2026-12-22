# native-package -- DRAFT example layout

> **Status: draft.** The `.lnix`, `.lbuild` and `.ltest` files in this
> directory are inert proposals. No `.lnix` evaluator exists yet, no
> tool reads `build.lbuild`, and no test runner executes
> `tests/main.ltest` (there is no `l test` verb). `l` currently rejects
> all three extensions for every verb (exit 65; see
> [Modes](../../docs/MODES.md)), and `lpkg` reads only `lpkg.l`. The
> one real file is `src/main.l`: a Stage0 L program (module
> `app.main`, no imports) that compiles today with `build/l`, as
> shown below.
>
> **Dialect warning:** `src/main.l` uses Stage0 entry/helper syntax
> (`int`/`pub int main() {...}`). Today's `lpkg build` uses the
> Stage1 compiler, which requires the modern
> `pub let main = fn(): int => ...;` entry form and rejects Stage0
> declarations -- and Stage0 `build/l` in turn rejects the modern
> form. No single syntax satisfies both compilers today; see
> "Existing `lpkg` flow" below for the verified modern equivalent.

```
native-package/
  package.lnix        draft package config  (literal data, not evaluated)
  build.lbuild        draft build record    (literal data, not read)
  src/main.l          real L program        (module app.main)
  tests/main.ltest    draft test record     (literal data, not executed)
  README.md           this file
```

## Draft -> today mapping

| Draft file / field | Today |
| --- | --- |
| `package.lnix` (whole file) | Not read by any tool. No `.lnix` evaluator exists; `l` rejects the `nix` mode for every verb, and `lpkg` looks for `lpkg.l` only. |
| `package.lnix`: `name`, `prefix`, `source`, `dependencies` | Map onto `lpkg.l` fields of the same name (see the `lpkg.l` snippet below; shape mirrors [examples/cli/rot13/lpkg.l](../cli/rot13/lpkg.l)). |
| `package.lnix`: `entry = "app.main"` | No `lpkg.l` field. `lpkg check|build|run` defaults to `<prefix>.main`, i.e. `app.main` here; use `--entry MODULE` for anything else. |
| `package.lnix`: `version = "0.1.0-draft"` | No `lpkg.l` counterpart. `lpkg` requires `version = 1;` (integer), which is the `lpkg.l` schema version, unrelated to a package version string. |
| `package.lnix`: `description`, `license` | No `lpkg.l` counterpart; draft only. `license = "TBD"` is a placeholder, not a license grant. |
| `build.lbuild`: `target`, `entry`, `output` | Not read by any tool. Today `lpkg build` ignores this file: it builds the default (or `--entry`) entry module and hardcodes the output as `target/<name>.lbc` (here `target/native-package.lbc`). |
| `tests/main.ltest`: `checks` | Future only. The `test` mode is a reserved name with no verb and no semantics, so this record is never executed. Its expectation (`main` exits 42, no output) was verified manually today, not by running this file. |
| `src/main.l` | Real program today: Stage0 syntax (`int triangular(...)` helper plus `pub int main()`, spanning multiple lines/statements), no imports, hence `dependencies = []`. Compiles with `build/l check` today; `lpkg build` today rejects this syntax (Stage1 requires `pub let main = fn...`), so the manifest mapping below is necessary but not sufficient for `lpkg`. |

The draft records use literal-data syntax only (records, lists,
strings, decimal integers, comments -- the subset implemented by
[data.mjs](../../bootstrap/lpkg/data.mjs)); no expressions are
evaluated anywhere yet.

## Compiling `src/main.l` today

Stage0 (`build/l check`), with a temporary manifest whose single
module root is prefix `app` at path `examples/native-package/src`
(paths in a manifest are relative to the manifest file, so this
manifest sits at the repository root):

```json
{
  "version": 1,
  "package": "native-package",
  "module_roots": [
    {"package": "native-package", "prefix": "app", "path": "examples/native-package/src"}
  ],
  "dependencies": []
}
```

```sh
./build/l check examples/native-package/src/main.l --manifest <temp-manifest>.json
./build/l run   examples/native-package/src/main.l --manifest <temp-manifest>.json
# run exits 42 (the program's return value) with no output
```

Existing `lpkg` flow -- manifest shape only, not this syntax:
`lpkg` accepts exactly five manifest keys (`version`, `name`,
`prefix`, `source`, `dependencies`, with `version = 1;`), so do
**not** rename `package.lnix` to `lpkg.l` verbatim -- its extra
fields and string `version` would be rejected. Add this `lpkg.l`
next to the draft files instead (shape mirrors
[examples/cli/rot13/lpkg.l](../cli/rot13/lpkg.l)):

```l
{
  version = 1;
  name = "native-package";
  prefix = "app";
  source = "src";
  dependencies = [];
}
```

That adaptation is necessary but not sufficient for `src/main.l` as
written: `lpkg check` today rejects its Stage0 declarations
(`error: unsupported form in the executable slice`, exit 65),
because the Stage1 project driver requires the modern entry form
(see [lpkg](../../docs/LPKG.md): `lpkg` builds the `fn`/`let`
input). The equivalent modern program below was verified with
`lpkg check`, `lpkg build` (writes `target/native-package.lbc`)
and `lpkg run` (exits 42, no output); note it in turn fails
`build/l check` (`expected Stage 0 type`, exit 65). Pick the
syntax for the compiler you run today:

```l
module app.main;

let triangular = fn(limit: int): int => do {
    var sum = 0;
    for index in 1..limit + 1: do {
        sum = sum + index;
    }
    return sum;
};

pub let main = fn(): int =>
    if triangular(8) == 36 then 42 else 0;
```

## Not yet

- No `.lnix` evaluator: `package.lnix` is parsed by nothing.
- No build-description semantics: `build.lbuild` does not drive
  `lpkg build` or any other command.
- No test runner: `tests/main.ltest` is not executed by `l test`
  (which does not exist) or anything else; re-verify its expectation
  by hand with the commands above until a runner exists.
- No common dialect yet: Stage0 (`build/l`) and the `lpkg` Stage1
  driver accept different entry syntaxes today, so `src/main.l`
  cannot compile under both without translation (see above).
