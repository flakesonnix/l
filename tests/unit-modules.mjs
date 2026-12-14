// Stage-1 module/import header and function-file syntax, driven through the
// shipped header_main.l / function_main.l diagnostics drivers. Syntax only:
// no name resolution, typing, evaluation or input storage is claimed here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-modules.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'l_compiler', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
  { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }, { from: 'l_compiler', to: 'stdlib' }] }));

let commands = 0;
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, ''); ++commands; return result;
}

// Compile each driver once; every case then runs the self-contained bytecode.
const binaries = {};
for (const [driver, output] of [
  ['header_main.l', 'header.lbc'],
  ['function_main.l', 'function.lbc'],
]) {
  const source = resolve(root, 'bootstrap/stage1', driver);
  const target = resolve(work, output);
  command(0, ['compile', source, '--manifest', manifest, '-o', target]);
  binaries[driver === 'header_main.l' ? 'header' : 'function'] = target;
}

const cases = [];
const add = (driver, name, input, ok, diagnostic) => cases.push({ driver, name, input, ok, diagnostic });
const h = (name, input, ok, diagnostic) => add('header', name, input, ok, diagnostic);
const f = (name, input, ok, diagnostic) => add('function', name, input, ok, diagnostic);

// ---- header driver: one module declaration followed by imports only ----
h('minimal module declaration', 'module app.main;', true);
h('deeply qualified module name', 'module a.b.c.d.e.f;', true);
h('several plain imports', 'module m; import std.io; import app.types; import l.compiler.headers;', true);
h('aliased imports', 'module m; import std.network.http as http; import pkg.data as data;', true);
h('plain, alias and selective imports together',
  'module app.main; import std.io; import a.b.c as abc; import app.types::{Pair, ns::Value as V,};', true);
h('selective imports without a trailing comma', 'module m; import p::{x, y::z};', true);
h('single selective import with a rename', 'module m; import p::{x as y};', true);
h('trivia around the header', '\n/*lead*/ module \n a . b ; import /*x*/ c as d ; // end\n', true);
h('hostile-looking identifiers', 'module constructor; import toString as __proto__;', true);

h('empty source has no module', '', false, /must begin with a module declaration/);
h('import without a module', 'import p;', false, /must begin with a module declaration/);
h('duplicate module declaration', 'module m; module n;', false, /must not repeat/);
h('duplicate module after imports', 'module m; import p; module n;', false, /must not repeat/);
h('import path with a trailing dot', 'module m; import p.;', false, /expected identifier/);
h('dotted alias is not a single name', 'module m; import p as a.b;', false, /after module\/import declaration/);
h('reserved word as an alias', 'module m; import p as int;', false, /expected identifier/);
h('wildcard import is unsupported', 'module m; import p::*;', false, /selective imports require/);
h('module missing its semicolon', 'module m', false, /after module\/import declaration/);
h('header driver rejects a body token', 'module m; int main(){}', false, /unexpected token after module\/import header/);
h('pub is not allowed on module', 'pub module m;', false, /must begin with a module declaration/);
h('unsupported character is diagnosed', 'module m; @', false, /unsupported character/);

// ---- function driver: header plus supported declarations ----
f('header-only file is valid', 'module m;', true);
f('module with one function', 'module m; int main(){return 42;}', true);
f('pub and extern functions',
  'module m; pub int main(){return 0;} extern ns::T copy(const ns::T value);', true);
f('nested and reopened namespaces',
  'module m; namespace n{pub int f(){return 1;}namespace inner{extern ns::T copy(const ns::T p);}}'
  + 'namespace n{int g(){return missing;}}', true);
f('using type aliases', 'module m; using Count=int; namespace n{using Item=pkg::Record;}', true);
f('module constants and static storage',
  'module m; pub const int answer=unknown(42); namespace n{pub static byte bytes[size]; static string text="a";}', true);
f('provisional let file bindings',
  'module m; pub let answer:int=42; namespace n{pub let inc:fn(int):int=fn(x:int):int=>x+1;}', true);
f('provisional type declarations',
  'module m; pub type Item={value:int;}; let items:[Item]=[{value=42;}];'
  + 'namespace n{pub type Mapper=fn(Item):[Item];}', true);

f('pub namespace is rejected', 'module m; pub namespace n{}', false, /namespaces do not change declaration visibility/);
f('namespace name is a single identifier', 'module m; namespace a.b{}', false, /after namespace name/);
f('import after a function is misplaced', 'module m; int f(){} import p;', false, /must precede other declarations/);
f('import inside a namespace is misplaced', 'module m; namespace n{import p;}', false, /must precede other declarations/);
f('struct definitions are unsupported', 'module m; struct T{};', false, /expected primitive or qualified type/);
f('enum definitions are unsupported', 'module m; enum E{};', false, /expected primitive or qualified type/);
f('invalid using alias name', 'module m; using int=int;', false, /expected type alias name/);
f('static array cannot have an initializer', 'module m; static int a[2]=0;', false, /cannot have an initializer/);
f('static const modifier combination is unsupported', 'module m; static const int x=1;', false,
  /expected primitive or qualified type/);
f('invalid let binding name', 'module m; let int=1;', false, /: error: \S/);
f('invalid type declaration name', 'module m; type int=int;', false, /expected type alias name/);
f('namespace nesting is bounded', 'module m; ' + 'namespace n{'.repeat(49) + '}'.repeat(49), false,
  /syntax nesting exceeds 48/);

const prefix = { header: /^header:\d+:\d+: error: \S/, function: /^function:\d+:\d+: error: \S/ };
let checkCount = 0;
for (const { driver, name, input, ok, diagnostic } of cases) {
  const result = spawnSync(compiler, ['run', binaries[driver]], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, input,
  });
  assert.ifError(result.error);
  assert.equal(result.stdout, '', `${name}: unexpected stdout`);
  if (ok) {
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(result.stderr, '', `${name}: unexpected diagnostic`);
  } else {
    assert.notEqual(result.status, 0, `${name}: expected rejection`);
    assert.match(result.stderr, prefix[driver], `${name}: missing or empty diagnostic`);
    if (diagnostic) assert.match(result.stderr, diagnostic, `${name}: wrong diagnostic`);
  }
  ++checkCount;
}
assert.equal(checkCount, cases.length);
