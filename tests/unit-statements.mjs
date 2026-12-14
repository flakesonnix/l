// Standalone unit tests for the Stage-1 statement/declaration parser.
// Each case feeds one source string to bootstrap/stage1/statement_main.l,
// both interpreted from source and compiled to bytecode. The driver prints
// nothing and exits 0 on a successful parse; on failure it exits 65 with a
// "statement:LINE:COL: error: MESSAGE" diagnosis on stderr.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-statements.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'l_compiler', module_roots: [
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
  { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
], dependencies: [
  { from: 'l_compiler', to: 'stdlib' },
] }));

const driver = resolve(root, 'bootstrap/stage1/statement_main.l');
const output = resolve(work, 'statements.lbc');
const driverArgs = [
  ['run', driver, '--manifest', manifest],
  ['run', output],
];
let commands = 0;
function spawn(args, input) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', input, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  ++commands;
  return result;
}

// Compile the driver once so every case is exercised through both entry points.
{
  const compiled = spawn(['compile', driver, '--manifest', manifest, '-o', output], '');
  assert.equal(compiled.status, 0, `driver compile failed: ${compiled.stderr}`);
  assert.equal(compiled.stdout, '', 'driver compile must be silent');
  assert.equal(compiled.stderr, '', 'driver compile must be silent');
}

let cases = 0;
function good(name, input) {
  ++cases;
  for (const args of driverArgs) {
    const result = spawn(args, input);
    const context = `${name} [${args[1]}]`;
    assert.equal(result.status, 0, `${context}: expected success, got ${result.status}\n${result.stderr}`);
    assert.equal(result.stdout, '', `${context}: successful parse must be silent on stdout`);
    assert.equal(result.stderr, '', `${context}: successful parse must be silent on stderr`);
  }
}
function bad(name, input, message) {
  ++cases;
  for (const args of driverArgs) {
    const result = spawn(args, input);
    const context = `${name} [${args[1]}]`;
    assert.notEqual(result.status, 0, `${context}: expected a parse failure`);
    assert.equal(result.status, 65, `${context}: expected exit 65, got ${result.status}`);
    assert.equal(result.stdout, '', `${context}: failures must not write to stdout`);
    assert.ok(result.stderr.length > 0, `${context}: expected a non-empty diagnosis`);
    assert.match(result.stderr, /^statement:\d+:\d+: error: .+\n$/,
      `${context}: malformed diagnosis ${JSON.stringify(result.stderr)}`);
    assert.ok(result.stderr.includes(message),
      `${context}: expected diagnosis containing ${JSON.stringify(message)}, got ${JSON.stringify(result.stderr)}`);
  }
}

// --- Individual statements and declarations -------------------------------
good('scalar int declaration', 'int count=1;');
good('const scalar declaration', 'const int limit=10;');
good('mixed primitive declarations in a block', '{ bool ready=true; byte mask=255; string name="hi"; }');
good('void scalar declaration is syntax only', 'void ignored=1;');
good('auto declaration', 'auto value=1;');
good('qualified named type declaration', 'ns::Counter count=1;');
good('array declaration', 'int items[3];');
good('const array declaration', 'const byte buffer[4];');
good('qualified struct initializer declaration', 'ns::Pair pair=ns::Pair{1,2};');
good('contextual words as declaration and expression names', 'type fn=do;');

// --- Expression statements, assignment and empty statements ---------------
good('assignment expression statement', 'total=total+1;');
good('postfix increment statement', 'index++;');
good('call expression statement', 'ns::run(1,2);');
good('integer literal expression statement', '42;');
good('empty statement', ';');

// --- Blocks ----------------------------------------------------------------
good('empty block', '{ }');
good('block with mixed declarations and assignment', '{ int a=1; bool b=true; a=2; }');

// --- Control flow ----------------------------------------------------------
good('if with else branches', 'if(ready)return 1;else return 2;');
good('nested if with nearest dangling else', 'if(a)if(b);else;');
good('while with break and continue', 'while(ready){if(a)continue;else break;}');
good('for with declaration init and full header', 'for(int i=0;i<3;i++){ }');
good('for with init and step but no condition', 'for(i=0;;i++){ }');
good('return with value', 'return answer+1;');
good('bare return', 'return;');
good('break outside loop is syntax only', 'break;');
good('switch with case and default', 'switch(state){case 1: break; default: return 0;}');
good('nested mixed program', '{ int i=0; while(i<3){ i=i+1; if(i==2)continue; else break; } return i; }');

// --- Negative tests --------------------------------------------------------
bad('scalar declaration without initializer', 'int x;', 'local scalar declarations require an initializer');
bad('missing semicolon after return', 'return 1', "expected ';' after statement");
bad('unterminated block', '{', 'expected closing delimiter');
bad('if without opening delimiter', 'if true;', 'expected opening delimiter');
bad('const without declaration type', 'const;', 'expected local declaration type');
bad('declaration with numeric name', 'int 1=2;', 'expected variable name');
bad('declaration with empty initializer', 'int x=;', 'expected expression');
bad('array with initializer', 'int xs[2]=0;', 'arrays initialize to zero');
bad('trailing second statement', ';;', 'unexpected token after statement');
// The standalone checker maps var to a legacy name. It does not enable the
// name-first declaration or range-loop grammar from the replacement do body.
good('var can name a type in the legacy grammar', 'var x=1;');
bad('name-first var declaration needs a do body', 'var x:int=1;', 'local scalar declarations require an initializer');
bad('range for is unsupported in statements', 'for(i in 0..3){}', 'local scalar declarations require an initializer');
bad('case label outside switch', 'case 1:;', 'case/default requires an enclosing switch body');
bad('invalid switch label', 'switch(1){;}', 'expected case or default label');
