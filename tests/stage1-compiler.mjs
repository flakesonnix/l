import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/stage1-compiler.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
  { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }, { from: 'tests', to: 'stdlib' }] }));

let commands = 0;
function command(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  assert.equal(result.stdout, '');
  ++commands;
  return result;
}
function emit(variant, source) {
  const result = spawnSync(compiler, [...variant], { input: source, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  ++commands;
  return result;
}

const driver = resolve(root, 'bootstrap/stage1/compiler_main.l');
const driverOutput = resolve(work, 'driver.lbc');
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
command(0, ['compile', driver, '--manifest', driverManifest, '-o', driverOutput]);
const variants = [
  ['run', driver, '--manifest', driverManifest],
  ['run', driverOutput],
];

const program = body => `module app.main;\npub let main = fn(): int => ${body};\n`;
const accepted = [
  ['arithmetic', '6 * 7', 42],
  ['operators', '(40 + 2) * 1 - 0 / 1 + 0', 42],
  ['remainder', '84 % 42', 0],
  ['unary', '-(-42)', 42],
  ['not', 'if !false then 42 else 0', 42],
  ['comparison', 'if 6 * 7 == 42 then 42 else 0', 42],
  ['literal condition', 'if true then 42 else 0', 42],
  ['literal else', 'if false then 0 else 42', 42],
  ['comparison condition', 'if 1 < 2 then 42 else 0', 42],
  ['let binding', 'let x = 40; in x + 2', 42],
  ['annotated let binding', 'let x: int = 42; in x', 42],
  ['nested let', 'let x = 20; in let y = 22; in x + y', 42],
  ['let assignment', 'let x = 40; in x = 42', 42],
  ['let shadowing', 'let x = 1; in let x = 42; in x', 42],
  ['bool binding', 'if let flag = 6 < 7; in flag then 42 else 0', 42],
];
const rejected = [
  ['parameter', 'fn(x: int): int => x', 'unsupported form'],
  ['bool result', 'fn(): bool => true', 'unsupported form'],
  ['record expression', 'fn(): int => {x=42;}.x', 'unsupported form'],
  ['list expression', 'fn(): int => [42][0]', 'unsupported form'],
  ['call', 'fn(): int => missing()', 'unsupported form'],
  ['unknown name', 'fn(): int => missing', 'unknown binding'],
  ['type mismatch', 'fn(): int => true + 1', 'type mismatch'],
  ['bool conditional result', 'fn(): int => if true then true else false', 'type mismatch'],
  ['conditional type mismatch', 'fn(): int => if true then 42 else false', 'type mismatch'],
  ['named annotation', 'fn(): int => let x: pkg::Item = 42; in x', 'unsupported form'],
  ['list annotation', 'fn(): int => let x: [int] = [42]; in 42', 'unsupported form'],
];

const emitted = new Map();
for (const [variant, index] of variants.map((value, i) => [value, i])) {
  emitted.set(index, new Map());
  for (const [name, body, result] of accepted) {
    const output = emit(variant, program(body));
    assert.equal(output.status, 0, `${variant.join(' ')} ${name}\n${output.stderr.toString()}`);
    assert.equal(output.stderr.toString(), '');
    emitted.get(index).set(name, output.stdout);
    const bytecode = resolve(work, `${index}-${name}.lbc`);
    writeFileSync(bytecode, output.stdout);
    const check = spawnSync(compiler, ['check', bytecode], { encoding: 'utf8' });
    assert.ifError(check.error);
    assert.equal(check.status, 0, `${name}: ${check.stderr}`);
    assert.equal(check.stdout, '');
    ++commands;
    const run = spawnSync(compiler, ['run', bytecode], { encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, result & 255, `${name}: ${run.stderr}`);
    assert.equal(run.stdout, '');
    ++commands;
  }
}
assert.deepEqual([...emitted.get(0).keys()], [...emitted.get(1).keys()]);
for (const [name] of accepted) assert.deepEqual(emitted.get(0).get(name), emitted.get(1).get(name), `${name} bytecode differs`);

for (const variant of variants) {
  const trapSource = program('2147483647 + 1');
  const trapEmit = emit(variant, trapSource);
  assert.equal(trapEmit.status, 0, trapEmit.stderr.toString());
  const trapOutput = resolve(work, `${variants.indexOf(variant)}-trap.lbc`);
  writeFileSync(trapOutput, trapEmit.stdout);
  const trapRun = spawnSync(compiler, ['run', trapOutput], { encoding: 'utf8' });
  assert.equal(trapRun.status, 70, trapRun.stderr);
  assert.match(trapRun.stderr, /integer overflow/);
  ++commands;

  for (const [name, body] of rejected) {
    const output = emit(variant, program(body));
    assert.equal(output.status, 65, `${variant.join(' ')} ${name}: unexpected acceptance`);
    assert.match(output.stderr.toString(), /^compiler:\d+:\d+: error: .+\n$/);
  }
  for (const [name, source, error] of [
    ['wrong name', 'module app.main;\npub let other = fn(): int => 42;\n', 'unsupported form'],
    ['legacy function', 'module app.main;\nint main(){return 42;}\n', 'unsupported form'],
    ['extra declaration', 'module app.main;\npub let main = fn(): int => 42;\npub let extra = fn(): int => 0;\n', 'unsupported form'],
    ['invalid source', 'module app.main;\npub let main = fn(): int => ;\n', ''],
    ['no header', 'pub let main = fn(): int => 42;\n', ''],
  ]) {
    const output = emit(variant, source);
    assert.equal(output.status, 65, `${variant.join(' ')} ${name}: unexpected acceptance`);
    if (error) assert.match(output.stderr.toString(), new RegExp(error));
  }
}

const example = emit(variants[1], readFileSync(resolve(root, 'examples/new_syntax_answer.l')));
assert.equal(example.status, 0, example.stderr.toString());
const exampleOutput = resolve(work, 'example.lbc');
writeFileSync(exampleOutput, example.stdout);
const exampleRun = spawnSync(compiler, ['run', exampleOutput], { encoding: 'utf8' });
assert.equal(exampleRun.status, 42, exampleRun.stderr);
++commands;

const inspected = spawnSync(compiler, ['inspect', resolve(work, '0-arithmetic.lbc')], { encoding: 'utf8' });
assert.ifError(inspected.error);
assert.equal(inspected.status, 0);
assert.match(inspected.stdout, /^LIR 1\.9; bytecode 1\.9; entry f0\n/);
assert.match(inspected.stdout, /^f0 main -> int \(0 parameters, 0 slots, 3 registers, 0 switch cases\)\n/m);
assert.match(inspected.stdout, /mul\.checked/);
++commands;

console.log(`stage1 compiler: ${accepted.length + rejected.length + 5} programs, ${variants.length} drivers, ${commands} commands passed`);
