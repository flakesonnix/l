import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const compiler = resolve(process.argv[2] ?? './build/l');
const build = join(root, 'build');
const artifact = join(build, 'lnix-test.lbc');

let checks = 0;

function run(args, input) {
  const result = spawnSync(compiler, args, { timeout: 30_000, input });
  assert.ifError(result.error);
  return result;
}

function expectOk(input, expected) {
  const result = run(['run', artifact], input);
  assert.equal(result.status, 0, `${input}\n${result.stderr}`);
  assert.equal(result.stdout.toString(), `${expected}\n`, input);
  assert.equal(result.stderr.length, 0, input);
  checks++;
}

function expectErr(input) {
  const result = run(['run', artifact], input);
  assert.equal(result.status, 65, `${input}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.length, 0, input);
  assert.ok(result.stderr.toString().startsWith('lpkg:'), input);
  checks++;
}

mkdirSync(build, { recursive: true });
const compiled = run([
  'compile', join(root, 'bootstrap/lpkg/lnix.l'),
  '--manifest', join(root, 'bootstrap/lpkg/package.json'),
  '-o', artifact,
]);
assert.equal(compiled.status, 0, compiled.stderr.toString());
checks++;

// Simple manifest record -> exact JSON.
expectOk(
  '{ version = 1; name = "demo"; prefix = "demo"; source = "src"; dependencies = []; }',
  '{"version":1,"name":"demo","prefix":"demo","source":"src","dependencies":[]}',
);

// Nested lists and records.
expectOk(
  '{ packages = [ { name = "a"; deps = [1, 2]; }, { name = "b"; deps = []; } ];'
    + ' meta = { count = 2; owner = { name = "x"; }; }; }',
  '{"packages":[{"name":"a","deps":[1,2]},{"name":"b","deps":[]}],'
    + '"meta":{"count":2,"owner":{"name":"x"}}}',
);

// Same field name in sibling records is not a duplicate.
expectOk(
  '{ a = { x = 1; }; b = { x = 2; }; }',
  '{"a":{"x":1},"b":{"x":2}}',
);

// String escapes: \n, \x41, quote, backslash.
expectOk(
  String.raw`{ text = "a\nb\x41\"c\\d"; }`,
  String.raw`{"text":"a\u000abA\"c\\d"}`,
);
expectOk(
  String.raw`{ t = "x\t\r\0y"; }`,
  String.raw`{"t":"x\u0009\u000d\u0000y"}`,
);

// Line and block comments.
expectOk(
  '// leading comment\n{ /* inline */ a = 1; // after field\n'
    + ' b = [1, /* between */ 2]; } /* trailing */',
  '{"a":1,"b":[1,2]}',
);

// Empty record and list.
expectOk('{}', '{}');
expectOk('[]', '[]');
expectOk('{ items = []; empty = {}; }', '{"items":[],"empty":{}}');

// Trailing comma in a list, and leading zeros normalized in JSON integers.
expectOk('{ a = [1, 2,]; b = 007; }', '{"a":[1,2],"b":7}');

// Booleans and signed integers, including INT32_MIN and leading zeros.
expectOk('{ on = true; off = false; n = -42; min = -2147483648; z = -007; }',
  '{"on":true,"off":false,"n":-42,"min":-2147483648,"z":-7}');

// Depth boundary: 16 levels accepted, 17 rejected below.
expectOk('['.repeat(16) + '42' + ']'.repeat(16), '['.repeat(16) + '42' + ']'.repeat(16));

// Rejections: exit 65, no stdout, stderr starts with "lpkg:".
expectErr('{} junk'); // trailing junk
expectErr('{ a = "unterminated; }'); // unterminated string
expectErr('{ a = 1; a = 2; }'); // duplicate field
expectErr('{ a = -2147483649; }'); // negative overflow
expectErr('{ a = truex; }'); // keyword prefix is not a value
expectErr('{ a = tru; }'); // truncated keyword
expectErr('{ a = something; }'); // name expression
expectErr('{ a = compute(1); }'); // call expression
expectErr('['.repeat(17) + '42' + ']'.repeat(17)); // depth > 16

console.log(`lnix: ${checks} checks passed`);
