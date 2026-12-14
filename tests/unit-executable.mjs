// Unit tests for the Stage 1 executable slice: source -> bytecode -> VM run.
// The only compiler input is process.argv[2]; the Stage 1 driver is compiled
// once by Stage 0 and then fed source programs on stdin. Multi-module and
// stream-I/O cases use the project adapter with the compiled project driver.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
const bootstrap = resolve(root, 'bootstrap/stage1');
const adapter = resolve(bootstrap, 'compile_project.mjs');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-executable.'));

const driverSource = resolve(bootstrap, 'compiler_main.l');
const projectDriverSource = resolve(bootstrap, 'project_main.l');
const driverManifest = resolve(bootstrap, 'package.json');
const driver = resolve(work, 'compiler_main.lbc');
const projectDriver = resolve(work, 'project_main.lbc');

let commands = 0;
let cases = 0;

function invoke(args, options = {}) {
  const result = spawnSync(compiler, args, { maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  ++commands;
  return result;
}

function emit(source) {
  return invoke(['run', driver], { input: source });
}

const moduleSource = (...declarations) => `module app.main;\n${declarations.join('\n')}\n`;
const main = body => `pub let main = fn(): int => ${body};`;

const compiledDriver = invoke(['compile', driverSource, '--manifest', driverManifest, '-o', driver]);
assert.equal(compiledDriver.status, 0, compiledDriver.stderr.toString());
assert.equal(compiledDriver.stderr.length, 0, 'unexpected driver compilation diagnostic');
const compiledProjectDriver = invoke(['compile', projectDriverSource, '--manifest', driverManifest, '-o', projectDriver]);
assert.equal(compiledProjectDriver.status, 0, compiledProjectDriver.stderr.toString());
assert.equal(compiledProjectDriver.stderr.length, 0, 'unexpected project driver compilation diagnostic');
assert.ok(existsSync(driver) && statSync(driver).size > 0, 'stdin driver bytecode is missing');
assert.ok(existsSync(projectDriver) && statSync(projectDriver).size > 0, 'project driver bytecode is missing');

function expectExit(slug, source, status) {
  ++cases;
  const built = emit(source);
  assert.equal(built.status, 0, `${slug}: ${built.stderr.toString()}`);
  assert.equal(built.stderr.length, 0, slug);
  assert.ok(built.stdout.length > 8, `${slug}: missing bytecode`);
  const artifact = resolve(work, `${slug}.lbc`);
  writeFileSync(artifact, built.stdout);
  const run = invoke(['run', artifact]);
  assert.equal(run.status, status, `${slug}: ${run.stderr.toString()}`);
  assert.equal(run.stderr.length, 0, slug);
}

function expectTrap(slug, source, diagnostic) {
  ++cases;
  const built = emit(source);
  assert.equal(built.status, 0, `${slug}: ${built.stderr.toString()}`);
  const artifact = resolve(work, `${slug}.lbc`);
  writeFileSync(artifact, built.stdout);
  const run = invoke(['run', artifact]);
  assert.equal(run.status, 70, `${slug}: ${run.stderr.toString()}`);
  assert.match(run.stderr.toString(), diagnostic, slug);
}

function expectDiagnostic(slug, source, diagnostic) {
  ++cases;
  const built = emit(source);
  assert.equal(built.status, 65, `${slug}: ${built.stderr.toString()}`);
  assert.equal(built.stdout.length, 0, slug);
  assert.notEqual(built.stderr.length, 0, `${slug}: empty diagnostic`);
  assert.match(built.stderr.toString(), diagnostic, slug);
}

// ---------------------------------------------------------------------------
// Expression entry points: int, bool, byte and string values and signatures.
// ---------------------------------------------------------------------------
for (const [slug, source, status] of [
  ['int-literal-entry', moduleSource(main('42')), 42],
  ['int-arithmetic-and-precedence', moduleSource(main('6 * 7 + 84 / 42 - 2')), 42],
  ['bool-nested-if-and-not', moduleSource(main('if 6 < 7 then (if !(3 > 4) then 42 else 0) else 0')), 42],
  ['bool-returning-helper', moduleSource(
    'let ready = fn(): bool => 6 * 7 == 42;',
    main('if ready() then 42 else 0'),
  ), 42],
  ['byte-narrow-and-widen', moduleSource(main('int(byte(42))')), 42],
  ['byte-equality-and-boundary', moduleSource(main(
    'if byte(42) == byte(6 * 7) then int(byte(255)) - 213 else 0',
  )), 42],
  ['string-index-length-and-escapes', moduleSource(
    String.raw`let text = "\x2a\0Z";`,
    main('if text.length == 3 then (if text[0] == byte(42) then 42 else 0) else 0'),
  ), 42],
  ['string-passed-as-parameter', moduleSource(
    'let pick = fn(flag: bool, yes: string, no: string): string => if flag then yes else no;',
    main('let s: string = pick(true, "forty-two", "no"); in if s == "forty-two" then 42 else 0'),
  ), 42],
]) {
  expectExit(slug, source, status);
}

// ---------------------------------------------------------------------------
// Local calls, recursion, argument order and shadowing.
// ---------------------------------------------------------------------------
for (const [slug, source, status] of [
  ['local-forward-call-and-recursion', moduleSource(
    'let sum = fn(n: int): int => if n == 0 then 0 else n + sum(n - 1);',
    main('sum(9) - 3'),
  ), 42],
  ['mutual-recursion-parity', moduleSource(
    'let even = fn(n: int): bool => if n == 0 then true else odd(n - 1);',
    'let odd = fn(n: int): bool => if n == 0 then false else even(n - 1);',
    main('if odd(7) then 42 else 0'),
  ), 42],
  ['left-to-right-argument-assignment', moduleSource(
    'let combine = fn(a: int, b: int): int => a * 10 + b;',
    main('let n = 1; in combine(n = n + 3, n = n + 1)'),
  ), 45],
  ['parameter-shadows-module-function', moduleSource(
    'let apply = fn(value: int): int => value = value * 2;',
    'let value = fn(): int => 21;',
    main('apply(value())'),
  ), 42],
]) {
  expectExit(slug, source, status);
}

// ---------------------------------------------------------------------------
// Module-level constant values.
// ---------------------------------------------------------------------------
for (const [slug, source, status] of [
  ['module-values-forward-references', moduleSource(
    'let high = low + 2;',
    'let low = 40;',
    main('high'),
  ), 42],
  ['module-values-short-circuit', moduleSource(
    'let ready: bool = true || ready;',
    'let skipped: bool = false && (1 / 0 == 0);',
    main('if ready then (if !skipped then 42 else 0) else 0'),
  ), 42],
  ['module-value-skips-unselected-branch', moduleSource(
    'let answer = if true then 42 else 1 / 0;',
    main('answer'),
  ), 42],
  ['module-value-byte-folded', moduleSource(
    'let seed: byte = byte(41);',
    'let next: byte = byte(int(seed) + 1);',
    main('int(next)'),
  ), 42],
]) {
  expectExit(slug, source, status);
}

// ---------------------------------------------------------------------------
// Imperative bodies: mutable bindings, while/for, break/continue, void calls.
// ---------------------------------------------------------------------------
for (const [slug, source, status] of [
  ['while-break-and-continue', moduleSource(`pub let main = fn(): int => do {
    var n = 0; var total = 0;
    while n < 8: do {
        n = n + 1;
        if (n == 2) continue;
        if (n == 6) break;
        total = total + n;
    }
    return total;
};`), 13],
  ['for-range-accumulation', moduleSource(`pub let main = fn(): int => do {
    var total = 0;
    for i in 1..10: do { total = total + i; }
    return total;
};`), 45],
  ['for-break-continue-and-nested-blocks', moduleSource(`pub let main = fn(): int => do {
    var total = 0;
    for i in 0..10: do {
        if (i == 6) break;
        if (i == 0) continue;
        { var chunk = i; total = total + chunk; }
    }
    while total < 42: do { total = total + 1; }
    return total;
};`), 42],
  ['nested-loops-and-shadowed-loop-variable', moduleSource(`pub let main = fn(): int => do {
    var total = 0;
    for i in 0..3: do {
        for j in 0..3: do {
            if (j == 1) continue;
            total = total + i + j;
        }
    }
    return total;
};`), 12],
  ['void-helper-and-discard', moduleSource(
    'let bump = fn(n: int): void => do { n = n + 1; };',
    `pub let main = fn(): int => do {
    var n = 1;
    bump(n);
    return n;
};`,
  ), 1],
]) {
  expectExit(slug, source, status);
}

expectTrap('int-checked-overflow-trap', moduleSource(main('2147483647 + 1')), /integer overflow/);

// ---------------------------------------------------------------------------
// Nominal records, field writes and type shadowing.
// ---------------------------------------------------------------------------
for (const [slug, source, status] of [
  ['record-construction-and-field-read', moduleSource(
    'type Pair = { a: int; b: int; };',
    main('Pair { b = 22; a = 20; }.a + Pair { a = 20; b = 2; }.b'),
  ), 22],
  ['record-copy-mutation-isolation', moduleSource(
    'type Slot = { value: int; };',
    `pub let main = fn(): int => do {
    var original = Slot { value = 20; };
    var copy: Slot = original;
    copy.value = 42;
    if (original.value == 20) {
        if (copy.value == 42) { return copy.value; }
    }
    return 0;
};`,
  ), 42],
  ['record-type-shadowed-by-local-in-inner-block', moduleSource(
    'type P = { x: int; };',
    `pub let main = fn(): int => do {
    var total = 0;
    { var P = 2; total = P; }
    return let p: P = P { x = 40; }; in p.x + total;
};`,
  ), 42],
]) {
  expectExit(slug, source, status);
}

// ---------------------------------------------------------------------------
// Negative stdin-driver cases: all must fail with a non-empty diagnostic.
// ---------------------------------------------------------------------------
const entryError = /expected pub let main with no parameters and int result/;
const unsupported = /unsupported form in the executable slice/;
for (const [slug, source, diagnostic] of [
  ['missing-main', moduleSource('pub let other = fn(): int => 42;'), entryError],
  ['main-with-parameter', moduleSource('pub let main = fn(x: int): int => x;'), entryError],
  ['main-with-bool-result', moduleSource('pub let main = fn(): bool => true;'), entryError],
  ['driver-rejects-import', moduleSource('import app.math;', main('42')), unsupported],
  ['unknown-binding', moduleSource(main('missing')), /unknown binding/],
  ['bool-plus-int-type-mismatch', moduleSource(main('true + 1')), /type mismatch/],
  ['break-outside-loop', moduleSource('pub let main = fn(): int => do {break; return 42;};'), /outside a loop/],
  ['do-body-falls-through', moduleSource('pub let main = fn(): int => do {if (true) return 42;};'), /fall through/],
  ['readonly-record-field-write', moduleSource(
    'type P = {x:int;};',
    main('let p = P {x=0;}; in p.x = 42'),
  ), /cannot assign to a read-only record binding/],
]) {
  expectDiagnostic(slug, source, diagnostic);
}

// ---------------------------------------------------------------------------
// Project adapter: imported calls, values, records, stdio intrinsics.
// ---------------------------------------------------------------------------
const ownRoots = [{ package: 'app', prefix: 'app', path: 'src' }];
const stdRoots = [...ownRoots, { package: 'stdlib', prefix: 'std', path: resolve(root, 'stdlib') }];
const stdDependencies = [{ from: 'app', to: 'stdlib' }];

function writeProject(tree, sources, roots, dependencies) {
  mkdirSync(tree, { recursive: true });
  const manifest = resolve(tree, 'package.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, package: 'app', module_roots: roots, dependencies }));
  for (const registration of roots) mkdirSync(resolve(tree, registration.path), { recursive: true });
  for (const [file, text] of Object.entries(sources)) {
    const path = resolve(tree, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${text}\n`);
  }
  return manifest;
}

function expectProject(slug, sources, {
  roots = ownRoots, dependencies = [], input, status = 42,
  stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), diagnostic,
} = {}) {
  ++cases;
  const tree = resolve(work, `project-${slug}`);
  const manifest = writeProject(tree, sources, roots, dependencies);
  const built = spawnSync(process.execPath,
    [adapter, '--vm', compiler, '--driver', projectDriver, '--manifest', manifest, 'app.main'],
    { maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(built.error);
  ++commands;
  if (diagnostic) {
    assert.equal(built.status, 65, `${slug}: ${built.stderr.toString()}`);
    assert.notEqual(built.stderr.length, 0, `${slug}: empty diagnostic`);
    assert.match(built.stderr.toString(), diagnostic, slug);
    assert.equal(built.stdout.length, 0, slug);
    return;
  }
  assert.equal(built.status, 0, `${slug}: ${built.stderr.toString()}`);
  assert.equal(built.stderr.length, 0, slug);
  const artifact = resolve(tree, 'program.lbc');
  writeFileSync(artifact, built.stdout);
  const checked = invoke(['check', artifact], { encoding: 'utf8' });
  assert.equal(checked.status, 0, `${slug}: ${checked.stderr}`);
  assert.equal(checked.stderr, '', slug);
  const run = invoke(['run', artifact], { input });
  assert.equal(run.status, status, `${slug}: ${run.stderr.toString()}`);
  assert.deepEqual(run.stdout, stdout, `${slug}: stdout`);
  assert.deepEqual(run.stderr, stderr, `${slug}: stderr`);
}

expectProject('two-module-values-and-functions', {
  'src/main.l': `module app.main;
import app.math as math;
pub let main = fn(): int => math::scale(math::factor);`,
  'src/math.l': `module app.math;
pub let factor: int = 40;
pub let scale = fn(x: int): int => x + 2;`,
});

expectProject('two-module-selective-record-import', {
  'src/main.l': `module app.main;
import app.point::{Point, make, total};
pub let main = fn(): int => total(make(20));`,
  'src/point.l': `module app.point;
pub type Point = { x: int; y: int; };
pub let make = fn(x: int): Point => Point { x = x; y = 22; };
pub let total = fn(p: Point): int => p.x + p.y;`,
});

expectProject('io-write-string-and-byte', {
  'src/main.l': `module app.main;
import std.io as io;
pub let main = fn(): int =>
    let _ = io::write_string("hi"); _ = io::write_byte(byte(42)); in 0;`,
}, { roots: stdRoots, dependencies: stdDependencies, status: 0, stdout: Buffer.from('hi*') });

expectProject('io-read-echo-until-eof', {
  'src/main.l': `module app.main;
import std.io as io;
pub let main = fn(): int => do {
    var next = io::read_byte();
    while next != -1: do {
        io::write_byte(byte(next));
        next = io::read_byte();
    }
    return 0;
};`,
}, { roots: stdRoots, dependencies: stdDependencies, status: 0, input: Buffer.from('abc\n'), stdout: Buffer.from('abc\n') });

expectProject('io-write-error-and-eof', {
  'src/main.l': `module app.main;
import std.io as io;
pub let main = fn(): int => do {
    io::write_error("warn");
    if (io::read_byte() == -1) { return 42; }
    return 0;
};`,
}, { roots: stdRoots, dependencies: stdDependencies, stderr: Buffer.from('warn') });

expectProject('project-entry-missing-main', {
  'src/main.l': `module app.main;
pub let helper = fn(): int => 42;`,
}, { diagnostic: /expected pub let main with no parameters and int result/ });

assert.ok(cases >= 25 && cases <= 40, `unexpected case count: ${cases}`);
