import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const binary = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
const buildDir = resolve(root, 'build');
const lpkgDir = resolve(root, 'bootstrap/lpkg');
let checks = 0;

function run(exe, args, { cwd = root } = {}) {
  const result = spawnSync(exe, args, { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  return result;
}

function succeed(result, label) {
  assert.equal(result.status, 0, `${label}: expected exit 0, got ${result.status}\n${result.stderr}`);
  assert.equal(result.stderr.length, 0, `${label}: expected empty stderr\n${result.stderr}`);
  checks++;
  return result;
}

function expectStatus(result, status, label) {
  assert.equal(result.status, status, `${label}: expected exit ${status}, got ${result.status}\n${result.stderr}`);
  checks++;
  return result;
}

function copyExecutable(source, target) {
  copyFileSync(source, target);
  chmodSync(target, 0o755);
}

mkdirSync(buildDir, { recursive: true });
const work = mkdtempSync(resolve(buildDir, 'modes.'));

try {
  // DEV layout: `l` beside a symlink to the checkout's lpkg adapter.
  const stage = join(work, 'stage');
  mkdirSync(stage, { recursive: true });
  copyExecutable(binary, join(stage, 'l'));
  symlinkSync(join(lpkgDir, 'lpkg.mjs'), join(stage, 'lpkg'));

  let result = succeed(run(join(stage, 'l'), ['pkg', '--version'], { cwd: stage }), 'dev: pkg --version');
  assert.match(result.stdout.toString(), /^lpkg /, 'dev: pkg --version stdout');

  result = succeed(run(join(stage, 'l'), ['pkg', 'new', 'demo'], { cwd: stage }), 'dev: pkg new demo');
  assert.ok(existsSync(join(stage, 'demo', 'lpkg.l')), 'dev: pkg new demo: missing demo/lpkg.l');

  expectStatus(run(join(stage, 'l'), ['pkg'], { cwd: stage }), 64, 'dev: pkg (no args)');
  expectStatus(run(join(stage, 'l'), ['pkg', 'bogus'], { cwd: stage }), 64, 'dev: pkg bogus');

  // INSTALLED layout: `l` in bin/, a `node` wrapper for lpkg in bin/, and the
  // adapter sources plus VERSION under libexec/lpkg/.
  const stage2 = join(work, 'stage2');
  const stage2Bin = join(stage2, 'bin');
  const stage2Libexec = join(stage2, 'libexec', 'lpkg');
  mkdirSync(stage2Bin, { recursive: true });
  mkdirSync(stage2Libexec, { recursive: true });
  copyExecutable(binary, join(stage2Bin, 'l'));
  for (const name of readdirSync(lpkgDir).filter(name => name.endsWith('.mjs'))) {
    copyFileSync(join(lpkgDir, name), join(stage2Libexec, name));
  }
  copyFileSync(join(lpkgDir, 'VERSION'), join(stage2Libexec, 'VERSION'));
  const wrapper = join(stage2Bin, 'lpkg');
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${join(stage2Libexec, 'lpkg.mjs')}" "$@"\n`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);

  result = succeed(run(join(stage2Bin, 'l'), ['pkg', '--version'], { cwd: stage2 }), 'installed: pkg --version');
  assert.match(result.stdout.toString(), /^lpkg /, 'installed: pkg --version stdout');

  // MISSING layout: `l` alone, with no sibling lpkg to execute.
  const stage3 = join(work, 'stage3');
  mkdirSync(stage3, { recursive: true });
  copyExecutable(binary, join(stage3, 'l'));

  result = run(join(stage3, 'l'), ['pkg', 'new', 'x'], { cwd: stage3 });
  assert.equal(result.status, 74, `missing: pkg new x: expected exit 74, got ${result.status}\n${result.stderr}`);
  assert.ok(
    result.stderr.toString().includes('cannot execute'),
    `missing: pkg new x: expected "cannot execute" on stderr\n${result.stderr}`,
  );
  assert.ok(!existsSync(join(stage3, 'x')), 'missing: pkg new x: x should not be created');
  checks++;

  console.log(`modes: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
