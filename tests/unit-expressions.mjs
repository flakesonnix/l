// The provisional parser owns fn expressions, list/record values and compound
// annotations. The landed checker has its own exact models in stage1-*.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lexerChecks } from './lexer-fixtures.mjs';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-expressions.'));

// Manifest exposing the Stage 1 modules (and the standard library they need).
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({
  version: 1,
  package: 'tests',
  module_roots: [
    { package: 'tests', prefix: 'tests', path: work },
    { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
    { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
  ],
  dependencies: [{ from: 'tests', to: 'l_compiler' }, { from: 'l_compiler', to: 'stdlib' }],
}));

function invoke(args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  return result;
}

const driver = resolve(root, 'bootstrap/stage1/provisional/expression_main.l');
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
const output = resolve(work, 'expression_main.lbc');
const compiled = invoke(['compile', driver, '--manifest', driverManifest, '-o', output]);
assert.equal(compiled.status, 0, compiled.stderr);
assert.equal(invoke(['check', output]).status, 0);

const cases = [];
const accepts = (name, input) => cases.push({ name, input, succeeds: true });
const rejects = (name, input) => cases.push({ name, input, succeeds: false });

// --- literals, names, operators and associativity -------------------------
accepts('integer literal is a complete expression', '0');
accepts('qualified name is a complete expression', 'app::ns::item');
accepts('binary precedence binds multiplication tighter than addition', '1+2*3');
accepts('parentheses override operator precedence', '(1+2)*3');
accepts('subtraction is left associative', '10-3-2');
accepts('assignment is right associative', 'a=b=1');

// --- let/in bindings ------------------------------------------------------
accepts('let with one binding', 'let x=1; in x+2');
accepts('let with several ordered bindings', 'let a=1; b=2; in a+b');
accepts('let nested in both an initializer and a body', 'let a=let b=1; in b; in let c=a; in c');
accepts('let binding with a primitive type annotation', 'let x:int=42; in x');
accepts('let binding with a qualified named type', 'let x:pkg::Item=unknown; in x');

// --- record expressions and field access ---------------------------------
accepts('empty record expression', '{}');
accepts('record field access with an annotated field', '{answer:int=42;}.answer');
accepts('duplicate record fields stay syntax only', '{x=1;x=2;}.x');

// --- list expressions -----------------------------------------------------
accepts('empty list expression', '[]');
accepts('list with trailing comma followed by indexing', '[1,2,3,][0]');

// --- conditional expressions ---------------------------------------------
accepts('conditional with both branches', 'if ready then 1 else 2');
accepts('nested conditional consumes the nearest else', 'if a then if b then 1 else 2 else 3');
accepts('conditional as operand keeps the full alternative', '1+if a then 2 else 3+4');

// --- function expressions -------------------------------------------------
accepts('typed function with no parameters', 'fn():int=>42');
accepts('function with typed parameters and typed result', 'fn(x:int,y:int):int=>x+y');
accepts('higher-order function parameter and body', 'fn(f:fn(int):int,x:int):int=>f(x)');
accepts('parenthesized function value can be called', '(fn(x:int):int=>x+1)(41)');
accepts('nested function expression in the body', 'fn(x:int):int=>fn(y:int):int=>x+y');

// --- function, record and list type annotations ---------------------------
accepts('function type annotation on a let binding',
  'let inc:fn(int):int=fn(x:int):int=>x+1; in inc(41)');
accepts('record type annotation on a let binding',
  'let v:{answer:int;}={answer=42;}; in v.answer');
accepts('list type annotation on a let binding',
  'let xs:[int]=[1,2]; in xs[0]');
accepts('nested record and list types in a function signature',
  'fn(xs:[{value:int;}]):[[int]]=>[[1]]');
accepts('unknown type name remains syntax only', 'let x:Unknown=0; in x');

// --- negative cases: malformed expressions --------------------------------
rejects('missing in after bindings', 'let x=1');
rejects('missing then after condition', 'if a 1 else 2');
rejects('missing else after conditional branch', 'if a then 1');
rejects('unbalanced opening parenthesis', '(1');
rejects('unbalanced record brace', '{x=1;');
rejects('unbalanced list bracket', '[1,2');
rejects('unsupported character as an expression', '@');
rejects('unsupported character in a let binding', 'let @');
rejects('function expression missing its parameter list', 'fn');
rejects('record type field missing its semicolon', 'let x:{a:int}=0; in x');
rejects('malformed qualified type name', 'let x:ns::=1; in x');

for (const { name, input, succeeds } of cases) {
  const result = invoke(['run', output], { input });
  if (succeeds) {
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, '', name);
    assert.equal(result.stderr, '', name);
  } else {
    assert.equal(result.status, 65, `${name}: expected a parse failure: ${result.stderr}`);
    assert.equal(result.stdout, '', name);
    assert.match(result.stderr, /^expression:\d+:\d+: error: .+\n$/, `${name}: malformed diagnostic`);
  }
}

// Keep exact checks for contracts that differ from the landed models: reversed
// Binding links, the span of Branches, and the separate provisional do arena.
const probe = resolve(work, 'provisional_tree.l');
writeFileSync(probe, `module tests.provisional_tree;
import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.expressions as parser;
${lexerChecks}
int main() {
    if (!load("let x:int=1; in if x then x else 0")) return 1;
    for (int pass = 0; pass < 2; pass++) {
        int root = parser::parse();
        if (root == -1 || parser::node_count() != 9) return 2;
        parser::Node tree = parser::node(root);
        parser::Node binding = parser::node(tree.left);
        if (tree.kind != parser::kind::Let || binding.kind != parser::kind::Binding ||
            binding.start != 4 || binding.length != 1 || binding.value != 0 || binding.next != -1) return 3;
        parser::Node initializer = parser::node(binding.left);
        parser::Node annotation = parser::node(binding.right);
        if (initializer.kind != parser::kind::Integer || initializer.value != -1 || initializer.start != 10 ||
            annotation.kind != parser::kind::Type || annotation.value != parser::type_kind::Int ||
            annotation.start != 6 || annotation.length != 3) return 4;
        parser::Node conditional = parser::node(tree.right);
        parser::Node branches = parser::node(conditional.right);
        if (conditional.kind != parser::kind::If || branches.kind != parser::kind::Branches ||
            branches.start != 21 || branches.length != 4 || branches.line != 1 || branches.column != 22 ||
            parser::node(branches.left).kind != parser::kind::Name ||
            parser::node(branches.right).kind != parser::kind::Integer) return 5;
    }
    if (!load("fn():int=>do {var x=1; return x;}")) return 6;
    parser::Node function = parser::node(parser::parse());
    parser::Node signature = parser::node(function.right);
    parser::Node block = parser::node(signature.right);
    parser::Node variable = parser::node(block.left);
    if (function.kind != parser::kind::Function || signature.kind != parser::kind::Signature ||
        block.kind != parser::kind::Block || variable.kind != parser::kind::Variable ||
        parser::node(variable.left).kind != parser::kind::Binding ||
        parser::node(variable.next).kind != parser::kind::Return) return 7;
    if (!load("let x=1; in @") || parser::parse() != -1 || parser::node_count() != 0) return 8;
    return 0;
}
`);
const tree = invoke(['run', probe, '--manifest', manifest]);
assert.equal(tree.status, 0, `provisional AST probe failed at assertion ${tree.status}: ${tree.stderr}`);
assert.equal(tree.stdout, '');
assert.equal(tree.stderr, '');
