// Standalone unit-style checks for the Stage 1 expression parser.
//
// The driver bootstrap/stage1/expression_main.l reads one expression from
// stdin, parses it with expressions::parse() (which requires EOF), stays silent
// on success and prints a diagnostic to stderr on failure. These tests drive
// that contract directly instead of inspecting AST nodes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-expressions.'));

// Manifest exposing the Stage 1 modules (and the standard library they need).
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({
  version: 1,
  package: 'l_compiler',
  module_roots: [
    { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
    { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
  ],
  dependencies: [{ from: 'l_compiler', to: 'stdlib' }],
}));

function invoke(args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  return result;
}

// Compile the driver once; every case runs the same compiled artifact.
const driver = resolve(root, 'bootstrap/stage1/expression_main.l');
const output = resolve(work, 'expression_main.lbc');
assert.equal(invoke(['compile', driver, '--manifest', manifest, '-o', output]).status, 0);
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
    assert.notEqual(result.status, 0, `${name}: expected a parse failure`);
    assert.equal(result.stdout, '', name);
    assert.ok(result.stderr.length > 0, `${name}: diagnostic is empty`);
    assert.match(result.stderr, /error:/, `${name}: diagnostic lacks an error message`);
  }
}
