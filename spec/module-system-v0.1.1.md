# L Language Specification — Module System

**Specification:** 0.1.1\
**Status:** Normative\
**Scope:** Modules, imports, namespaces, name resolution, visibility and dependency cycles.

This document replaces sections 2.2 and 2.3 of Language L Specification 0.1.0.

> **Implementation note (non-normative):** These examples use Stage 0-style
> syntax to show the module rules. Some use features the bootstrap does not
> implement: `println`, `read_line`, classes, `float` and function prototypes.
> The manifest in §3.1 is illustrative, not accepted by the bootstrap. For
> runnable code, see the
> [implemented subset](../README.md#supported-subset),
> [JSON manifest format](../README.md#modules-and-manifests) and
> [stream I/O interface](../README.md#standard-stream-io). For Stage 1 syntax,
> see [source syntax status](../README.md#source-syntax-status).

## 1. Module model

A module is an independent compilation unit identified by a fully qualified module path.

Each `.l` source file MUST declare exactly one module.

Example:

```
module app.network.http;

import std.io;
import std.net;
```

Module identity consists of the package identity, fully qualified module path
and source file location. Module paths are case-sensitive. In version 0.1, a
module MUST NOT be defined by more than one source file in the same package.

### 1.1 Module naming

A module path is a dot-separated sequence of identifiers:

```
module app.main;
module app.network;
module app.network.http;
module std.io;
```

Use `::` to access declarations:

```
app::network::http::Client client;
```

### 1.2 File mapping

Module paths map to source files relative to a declared module source root.

Example source tree:

```
src/
├── app/
│   ├── main.l
│   ├── network.l
│   └── network/
│       └── http.l
└── std/
    └── io.l
```

Corresponding module declarations:

| File | Module |
| --- | --- |
| `src/app/main.l` | `app.main` |
| `src/app/network.l` | `app.network` |
| `src/app/network/http.l` | `app.network.http` |
| `src/std/io.l` | `std.io` |

The module declaration MUST match the canonical path derived from the source root.

No implicit `index.l`, header files or directory merging are supported.

## 2. Import syntax

Imports are compile-time declarations. They MUST NOT execute code, introduce
implicit runtime initialization or include source text. All imports MUST appear
after the module declaration and before other top-level declarations.

### 2.1 Module import

A module import lets you refer to declarations by qualified name without
bringing their unqualified names into scope.

```
module app.main;

import std.io;

int main() {
    std::io::println("Hello");
    return 0;
}
```

### 2.2 Module aliases

A module MAY be imported under an explicit alias.

```
import std.network.http as http;
```

Usage:

```
http::Client client;
```

An alias is local to the importing module and MUST be unique within its import
scope.

### 2.3 Selective imports

Individual public declarations can be imported directly.

```
import std.io::{
    println,
    read_line,
    write
};
```

Usage:

```
int main() {
    println("Hello");
    return 0;
}
```

Selective imports MAY rename declarations.

```
import std.io::{
    println as print,
    read_line as input
};
```

### 2.4 Wildcard imports

In version 0.1, a wildcard import MUST produce a compilation error:

```
import std.io::*;
```

### 2.5 Duplicate imports

Importing the same module more than once without conflicting aliases or bindings SHOULD generate a warning.

Conflicting aliases or selective imports MUST generate a compilation error.

### 2.6 Import restrictions

The following constructs are excluded from version 0.1:

- Textual `#include` and header inclusion
- Implicit module imports, including standard library imports
- Implicit namespace imports
- Wildcard imports
- Conditional imports
- Runtime imports and module loading
- Module re-exports
- Circular imports

## 3. Module resolution

Every import MUST resolve to exactly one module. Resolution MUST be deterministic
and independent of the current working directory.

### 3.1 Module roots

The package manifest declares module source roots and dependency module prefixes.

A module prefix maps to exactly one package and source root.

Example conceptual manifest:

```
package {
    name = "my_application";

    module_roots = {
        app = "src/app";
    };

    dependencies = {
        std = "standard_library";
        networking = "networking_package";
    };
}
```

The exact manifest representation is defined by the build-system specification.

### 3.2 Resolution procedure

For an import:

```
import networking.http;
```

The compiler MUST:

1. Parse the module path.
2. Identify the matching module prefix from the package dependency graph.
3. Resolve the remaining path relative to the associated source root.
4. Map the path to a `.l` source file.
5. Verify the module declaration.
6. Verify that the module is accessible.
7. Add the resolved module to the dependency graph.

The compiler MUST select the longest matching registered prefix. If two package
registrations match equally well, compilation MUST fail with an ambiguity error.

### 3.3 Resolution failures

The compiler MUST distinguish:

- Module not found
- Invalid module path
- Duplicate module definition
- Invalid module declaration
- Ambiguous module resolution
- Missing package dependency
- Inaccessible module

These failures MUST be reported during semantic analysis, before code generation.

### 3.4 No implicit search paths

The compiler MUST NOT search:

- The process working directory
- Arbitrary system directories
- Unregistered package directories
- Environment-dependent source locations

All source roots MUST be declared by the build configuration.

## 4. Visibility

Declarations are private by default. Use `pub` to export a declaration.

### 4.1 Private declarations

```
module app.database;

struct Connection {
    int handle;
};

int internal_helper() {
    return 0;
}
```

Without `pub`, declarations are visible only inside their defining module,
including its namespaces.

### 4.2 Public declarations

```
module app.database;

pub struct Connection {
    int handle;
};

pub int connect() {
    return 0;
}
```

Another module can access these declarations through an import.

```
module app.main;

import app.database;

int main() {
    app::database::Connection connection;
    return app::database::connect();
}
```

A public declaration's signature MUST use only publicly accessible types.

### 4.3 Visibility rules

Functions, structs, classes, enums, type aliases, constants and globals are
private unless marked `pub`. Namespaces are scoped to their module.

### 4.4 Struct and class members

Module visibility and member visibility are separate concepts.

Struct members are public by default.

```
pub struct User {
    string name;
    int age;
};
```

Class members are private by default.

```
pub class Database {
public:
    void connect();

private:
    int handle;
};
```

External module visibility does not override class access restrictions.

### 4.5 Private access

A module MUST NOT access another module's private declarations, even within
the same package.

### 4.6 Re-exports

Version 0.1 does not support re-exports. A module MUST NOT expose another module's
declarations through an implicit import. A future version MAY allow explicit
public re-exports.

## 5. Namespaces

Namespaces are compile-time scopes within a module, not separate compilation units.

Example:

```
module app.main;

namespace network {
    struct Client {
        int socket;
    };

    int connect() {
        return 0;
    }
}
```

Access:

```
network::Client client;
network::connect();
```

### 5.1 Nested namespaces

```
namespace graphics {
    namespace rendering {
        struct Renderer {
            int width;
            int height;
        };
    }
}
```

Access:

```
graphics::rendering::Renderer renderer;
```

### 5.2 Namespace reopening

A namespace MAY appear more than once in a module. All its declarations share
one scope. The compiler MUST reject duplicate symbol definitions.

### 5.3 Namespace limitations

Namespaces MUST NOT:

- Cross module boundaries implicitly
- Change declaration visibility
- Create runtime objects
- Perform initialization
- Introduce implicit imports

## 6. Name lookup

Name resolution MUST follow a deterministic lookup algorithm.

### 6.1 Unqualified name lookup

For an unqualified identifier, the compiler searches:

1. Current lexical scope.
2. Enclosing lexical scopes.
3. Enclosing namespace scopes.
4. Current module scope.
5. Explicit selective imports.

Local declarations MAY shadow imported names according to ordinary lexical scoping rules.

Two selective imports introducing the same unqualified name MUST produce an ambiguity error unless the conflict is resolved with explicit aliases.

There is no implicit global namespace import.

### 6.2 Qualified name lookup

Qualified expressions use `::`.

Examples:

```
std::io::println("Hello");
app::network::Client client;
http::Request request;
```

The first component MUST resolve to one of:

- A registered imported module path
- An imported module alias
- A declaration in the current module
- An enclosing namespace

Every subsequent component is resolved within the preceding module, namespace or type.

A failed qualified lookup MUST NOT fall back to unqualified lookup.

### 6.3 Shadowing

Local variables and parameters MAY shadow declarations in outer lexical scopes.

Imported module aliases MUST NOT be shadowed by declarations in the same module scope.

Duplicate declarations in the same lexical scope MUST be rejected unless the language explicitly supports overloads for the relevant declaration category.

### 6.4 Overloading

Function overloading is supported.

```
int calculate(int value);
float calculate(float value);
```

The compiler resolves overloaded functions using static parameter types and generic constraints.

Dynamic arguments require runtime overload resolution only when explicitly supported by the dynamic call model.

## 7. Circular dependency handling

### 7.1 Dependency graph

Each module is a node, and each import creates a directed edge from the importing
module to the imported module. The graph MUST be acyclic.

For example:

```
app.main
   |
   v
app.network
   |
   v
app.database
```

### 7.2 Cycle detection

The compiler MUST detect cycles after resolving all imports and before code generation.

This includes self-imports and cycles of any length, even across package
boundaries or through the standard library. The compiler MAY use a three-state
depth-first search or an equivalent algorithm.

### 7.3 Cycle errors

Example:

```
// app.a
module app.a;
import app.b;

// app.b
module app.b;
import app.a;
```

The compiler MUST reject the dependency graph.

The compiler SHOULD report the complete cycle path, for example:

```
Module dependency cycle: app.a -> app.b -> app.a
```

### 7.4 No partial module compilation

The compiler MUST NOT resolve a cycle by exposing partially compiled modules,
and MUST NOT allow partially initialized module symbols. Cycles are errors even
if they involve only types. Version 0.1 does not support type-only imports or
forward module declarations.

### 7.5 Compilation order

After successful cycle detection, modules MUST be processed in dependency order.

A module may be semantically analyzed only after the interfaces of its dependencies are available.

Function recursion inside a module remains legal.

Cross-module mutual recursion is not supported in version 0.1.

Future versions MAY introduce explicitly declared interface modules or type-only imports to support more complex dependency graphs.

## 8. Module initialization

Modules do not have executable initialization blocks in version 0.1.

Top-level declarations are limited to:

- Functions
- Structs
- Classes
- Enums
- Type aliases
- Constants
- Static storage declarations

Module-level constants MUST be initialized using compile-time constant expressions.

Mutable module-level storage MUST use explicit `static` declarations and compile-time initializers.

Example:

```
module app.counter;

static int counter = 0;
const int maximum = 100;
```

The compiler MUST NOT execute arbitrary module initialization code before `main`.
Static storage with a constant initializer is initialized before `main` according
to the target runtime's zero- and constant-initialization rules.

## 9. Semantic analysis pipeline

The compiler MUST implement module processing in the following order:

1. Discover source modules from declared source roots.
2. Parse module declarations.
3. Register module identities.
4. Parse import declarations.
5. Resolve module paths.
6. Construct the module dependency graph.
7. Detect duplicate module definitions.
8. Detect circular dependencies.
9. Determine dependency compilation order.
10. Register module and namespace symbols.
11. Check declaration visibility.
12. Resolve imported symbols.
13. Perform type checking.
14. Perform generic instantiation as required.
15. Generate typed intermediate representation.
16. Continue into ownership analysis and backend lowering.

This ordering ensures that module lookup does not depend on filesystem traversal order or compilation timing.

## 10. Compatibility and future extensions

Version 0.1 does not support partial module compilation. Future versions MAY add
features, provided existing import and visibility semantics remain compatible.
