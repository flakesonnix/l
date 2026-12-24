import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const vm = resolve(process.argv[2] ?? './build/l');
const root = resolve(import.meta.dirname, '..');
const artifact = join(root, 'build/semver-test.lbc');
let checks = 0;

const OP = { eq: 0, ne: 1, ge: 2, le: 3, gt: 4, lt: 5, caret: 6, tilde: 7 };

function u16(n) {
  return Buffer.from([n & 255, (n >> 8) & 255]);
}
function text(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([u16(bytes.length), bytes]);
}
function wire(candidates, conjuncts) {
  return Buffer.concat([
    u16(candidates.length),
    ...candidates.map(text),
    u16(conjuncts.length),
    ...conjuncts.flatMap(([op, version]) => [u16(op), text(version)]),
  ]);
}

function run(input) {
  const result = spawnSync(vm, ['run', artifact], { input, timeout: 30_000 });
  assert.ifError(result.error);
  return result;
}

function expectPick(name, candidates, conjuncts, expected) {
  const result = run(wire(candidates, conjuncts));
  assert.equal(result.status, 0, `${name}\n${result.stderr}`);
  assert.equal(result.stdout.length, 2, name);
  assert.equal(result.stdout.readUInt16LE(0), expected, name);
  checks++;
}

function expectError(name, input, pattern) {
  const result = run(input);
  assert.equal(result.status, 65, `${name}\n${result.stderr}`);
  assert.equal(result.stdout.length, 0, name);
  if (pattern) assert.match(result.stderr.toString(), pattern, name);
  checks++;
}

mkdirSync(join(root, 'build'), { recursive: true });
const compiled = spawnSync(vm, [
  'compile', join(root, 'bootstrap/lpkg/semver.l'),
  '--manifest', join(root, 'bootstrap/lpkg/package.json'),
  '-o', artifact,
], { timeout: 30_000 });
assert.ifError(compiled.error);
assert.equal(compiled.status, 0, compiled.stderr?.toString());
checks++;

// Numeric core precedence: 1.10.0 beats 1.9.0 (not lexicographic).
expectPick('precedence picks numeric max', ['1.9.0', '1.10.0', '1.2.0'], [], 1);
expectPick('precedence picks release max', ['1.0.0', '1.2.0', '2.0.0'], [], 2);

// Semver prerelease precedence chain (semver.org): each adjacent pair, both orders.
// The >=1.0.0-0 conjunct shares the 1.0.0 triple, so prereleases are eligible.
const chain = [
  '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta',
  '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0',
];
for (let i = 0; i + 1 < chain.length; i++) {
  expectPick(`precedence ${chain[i]} < ${chain[i + 1]}`, [chain[i], chain[i + 1]], [[OP.ge, '1.0.0-0']], 1);
  expectPick(`precedence reversed ${chain[i]} < ${chain[i + 1]}`, [chain[i + 1], chain[i]], [[OP.ge, '1.0.0-0']], 0);
}
expectPick('precedence chain max is release', chain, [[OP.ge, '1.0.0-0']], chain.length - 1);

// Caret ranges.
expectPick('^1.2.0 range', ['1.2.0', '1.9.9', '2.0.0', '1.1.9'], [[OP.caret, '1.2.0']], 1);
expectPick('^1.2 partial range', ['1.2.0', '1.99.0', '2.0.0'], [[OP.caret, '1.2']], 1);
expectPick('^0.2.3 range', ['0.2.3', '0.2.9', '0.3.0'], [[OP.caret, '0.2.3']], 1);
expectPick('^0.0.3 pin', ['0.0.2', '0.0.3', '0.0.4'], [[OP.caret, '0.0.3']], 1);
expectPick('^0 range', ['0.9.9', '1.0.0'], [[OP.caret, '0']], 0);
expectPick('output index above 255',
  Array.from({ length: 300 }, (_, i) => `1.0.${i}`), [], 299);

// Tilde ranges.
expectPick('~1.2 range', ['1.2.0', '1.2.9', '1.3.0'], [[OP.tilde, '1.2']], 1);
expectPick('~1 range', ['1.0.0', '1.9.9', '2.0.0'], [[OP.tilde, '1']], 1);
expectPick('~1.2.3 range', ['1.2.3', '1.2.9', '1.3.0'], [[OP.tilde, '1.2.3']], 1);

// Partial '=' is a wildcard range.
expectPick('partial =1.2', ['1.2.0', '1.2.9', '1.3.0'], [[OP.eq, '1.2']], 1);
expectPick('partial =1', ['1.0.0', '1.9.9', '2.0.0'], [[OP.eq, '1']], 1);
expectPick('exact =1.2.3', ['1.2.3', '1.2.4'], [[OP.eq, '1.2.3']], 0);

// '!=' exclusion, including a partial wildcard exclusion.
expectPick('!= exclusion', ['1.2.3', '1.2.4', '1.2.5'], [[OP.caret, '1.2.0'], [OP.ne, '1.2.5']], 1);
expectPick('partial !=1.2', ['1.2.3', '1.3.0'], [[OP.ne, '1.2']], 1);

// Prerelease gating.
expectPick('prerelease vs release under ^1.0.0', ['1.0.0-alpha', '1.0.0'], [[OP.caret, '1.0.0']], 1);
expectPick('prerelease in ^ range but gated out', ['1.5.0-alpha', '1.4.0'], [[OP.caret, '1.0.0']], 1);
expectPick(
  'prerelease included by >=1.0.0-alpha <1.0.0',
  ['1.0.0-alpha', '1.0.0-beta', '1.0.0'],
  [[OP.ge, '1.0.0-alpha'], [OP.lt, '1.0.0']],
  1,
);
expectPick('prerelease gated when triple differs', ['1.5.0-alpha', '1.0.0'], [[OP.ge, '1.0.0-alpha']], 1);
expectPick('exact = prerelease', ['1.0.0-alpha', '1.0.0-beta'], [[OP.eq, '1.0.0-alpha']], 0);

// Errors: all exit 65 with nothing on stdout.
expectError('tie', wire(['1.2.3', '1.2.3'], []), /ambiguous/);
expectError('no satisfying candidate', wire(['1.0.0'], [[OP.gt, '2.0.0']]), /no satisfying candidate/);
expectError('build metadata candidate', wire(['1.2.3+build'], []), /lpkg: invalid version/);
expectError('build metadata conjunct', wire(['1.2.3'], [[OP.eq, '1.2.3+build']]), /lpkg: invalid version/);
expectError('leading zero patch', wire(['1.2.03'], []), /lpkg: invalid version/);
expectError('leading zero prerelease numeric', wire(['1.0.0-01'], []), /lpkg: invalid version/);
expectError('component over cap', wire(['1000000.0.0'], []), /lpkg: invalid version/);
expectError('partial candidate', wire(['1.2'], []), /lpkg: invalid version/);
expectError('trailing byte', Buffer.concat([wire(['1.0.0'], []), Buffer.from([0])]), /trailing/);
expectError('empty candidates', wire([], []), /invalid candidate count/);
expectError('truncated input', wire(['1.0.0'], []).subarray(0, -1));

console.log(`lpkg semver: ${checks} checks passed`);
