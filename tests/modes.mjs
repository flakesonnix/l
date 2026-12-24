import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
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

function writeMinimalProject(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'lpkg.l'),
    '{\n  version = 1;\n  name = "demo";\n  prefix = "demo";\n  source = "src";\n  dependencies = [];\n}\n');
  writeFileSync(join(dir, 'src', 'main.l'),
    'module demo.main;\n\npub let main = fn(): int => 0;\n');
}

mkdirSync(buildDir, { recursive: true });
const work = mkdtempSync(resolve(buildDir, 'modes.'));

try {
  // lnix.lbc beside `l` (dev) and under libexec/lpkg/ (installed): build it
  // with the vm under test if `make lpkg` has not already produced it.
  const lnixLbc = join(buildDir, 'lnix.lbc');
  if (!existsSync(lnixLbc)) {
    succeed(run(binary, ['compile', join(lpkgDir, 'lnix.l'), '--manifest', join(lpkgDir, 'package.json'), '-o', lnixLbc]), 'build lnix.lbc');
  }

  // lpkg-native.lbc beside `l` (dev) and under libexec/lpkg/ (installed):
  // build it with the vm under test if `make lpkg` has not already produced it.
  const lpkgNativeLbc = join(buildDir, 'lpkg-native.lbc');
  if (!existsSync(lpkgNativeLbc)) {
    succeed(run(binary, ['compile', join(lpkgDir, 'local.l'), '--manifest', join(lpkgDir, 'local-package.json'), '-o', lpkgNativeLbc]), 'build lpkg-native.lbc');
  }

  // DEV layout: `l` beside a /bin/sh wrapper for the checkout's lpkg
  // adapter (a symlink to lpkg.mjs would need /usr/bin/env, absent in
  // the Nix sandbox).
  const stage = join(work, 'stage');
  mkdirSync(stage, { recursive: true });
  copyExecutable(binary, join(stage, 'l'));
  writeFileSync(join(stage, 'lpkg'), `#!/bin/sh\nexec node "${join(lpkgDir, 'lpkg.mjs')}" "$@"\n`, { mode: 0o755 });
  chmodSync(join(stage, 'lpkg'), 0o755);
  copyFileSync(lnixLbc, join(stage, 'lnix.lbc'));
  copyFileSync(lpkgNativeLbc, join(stage, 'lpkg-native.lbc'));

  let result = succeed(run(join(stage, 'l'), ['pkg', '--version'], { cwd: stage }), 'dev: pkg --version');
  assert.match(result.stdout.toString(), /^lpkg /, 'dev: pkg --version stdout');

  result = succeed(run(join(stage, 'l'), ['pkg', 'new', 'demo'], { cwd: stage }), 'dev: pkg new demo');
  assert.ok(existsSync(join(stage, 'demo', 'lpkg.l')), 'dev: pkg new demo: missing demo/lpkg.l');

  expectStatus(run(join(stage, 'l'), ['pkg'], { cwd: stage }), 64, 'dev: pkg (no args)');
  expectStatus(run(join(stage, 'l'), ['pkg', 'bogus'], { cwd: stage }), 64, 'dev: pkg bogus');

  writeFileSync(join(stage, 'demo.lnix'), '{ name = "demo"; n = -42; on = true; }\n');
  result = succeed(run(join(stage, 'l'), ['eval', join(stage, 'demo.lnix')], { cwd: stage }), 'dev: eval demo.lnix');
  assert.equal(result.stdout.toString(), '{"name":"demo","n":-42,"on":true}\n', 'dev: eval demo.lnix stdout');

  // Native routing: `install`/`tree` and name-form/`--git` `add` go to
  // lpkg-native.lbc beside `l`; path-form `add` falls through to Node.
  const devProject = join(work, 'dev-project');
  writeMinimalProject(devProject);
  result = succeed(run(join(stage, 'l'), ['pkg', 'install'], { cwd: devProject }), 'dev: pkg install (native)');
  assert.ok(existsSync(join(devProject, '.lpkg', 'manifest.json')), 'dev: pkg install (native): missing .lpkg/manifest.json');
  assert.ok(existsSync(join(devProject, 'lpkg.lock')), 'dev: pkg install (native): missing lpkg.lock');

  const devAddProject = join(work, 'dev-add-project');
  writeMinimalProject(devAddProject);
  result = run(join(stage, 'l'), ['pkg', 'add', '../lib'], { cwd: devAddProject });
  expectStatus(result, 65, 'dev: pkg add ../lib (Node)');
  assert.match(result.stderr.toString(), /lpkg:/, 'dev: pkg add ../lib (Node) stderr');
  assert.match(result.stderr.toString(), /ENOENT/, 'dev: pkg add ../lib (Node) stderr (Node fs error)');

  // `--git` add routes native: local.l writes the git record into lpkg.l
  // first, then installs; the real git fetch to example.com fails (65), so
  // no manifest is required -- the record in lpkg.l proves native routing.
  const devGitProject = join(work, 'dev-git-project');
  writeMinimalProject(devGitProject);
  result = run(join(stage, 'l'), ['pkg', 'add', '--git', 'https://example.com/x.git', '--rev', '0000000000000000000000000000000000000000'], { cwd: devGitProject });
  expectStatus(result, 65, 'dev: pkg add --git https://example.com/x.git (native)');
  assert.match(result.stderr.toString(), /lpkg:/, 'dev: pkg add --git https://example.com/x.git (native) stderr');
  const devGitManifest = readFileSync(join(devGitProject, 'lpkg.l'), 'utf8');
  assert.match(devGitManifest, /git = "https:\/\/example\.com\/x\.git"/, 'dev: pkg add --git (native): lpkg.l contains git record');
  checks++;
  assert.match(devGitManifest, /rev = "0000000000000000000000000000000000000000"/, 'dev: pkg add --git (native): lpkg.l contains rev record');
  checks++;

  // tree routes native: lock created by a native install, then `pkg tree`.
  const devTreeProject = join(work, 'dev-tree-project');
  writeMinimalProject(devTreeProject);
  result = succeed(run(join(stage, 'l'), ['pkg', 'install'], { cwd: devTreeProject }), 'dev: pkg install for tree (native)');
  result = succeed(run(join(stage, 'l'), ['pkg', 'tree'], { cwd: devTreeProject }), 'dev: pkg tree (native)');
  assert.match(result.stdout.toString(), /^demo(\n|$)/, 'dev: pkg tree (native) stdout contains root name');
  checks++;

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
  copyFileSync(lnixLbc, join(stage2Libexec, 'lnix.lbc'));
  copyFileSync(lpkgNativeLbc, join(stage2Libexec, 'lpkg-native.lbc'));
  const wrapper = join(stage2Bin, 'lpkg');
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${join(stage2Libexec, 'lpkg.mjs')}" "$@"\n`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);

  result = succeed(run(join(stage2Bin, 'l'), ['pkg', '--version'], { cwd: stage2 }), 'installed: pkg --version');
  assert.match(result.stdout.toString(), /^lpkg /, 'installed: pkg --version stdout');

  writeFileSync(join(stage2, 'demo.lnix'), '{ name = "demo"; n = -42; on = true; }\n');
  result = succeed(run(join(stage2Bin, 'l'), ['eval', join(stage2, 'demo.lnix')], { cwd: stage2 }), 'installed: eval demo.lnix');
  assert.equal(result.stdout.toString(), '{"name":"demo","n":-42,"on":true}\n', 'installed: eval demo.lnix stdout');

  const installedProject = join(work, 'installed-project');
  writeMinimalProject(installedProject);
  result = succeed(run(join(stage2Bin, 'l'), ['pkg', 'install'], { cwd: installedProject }), 'installed: pkg install (native libexec)');
  assert.ok(existsSync(join(installedProject, '.lpkg', 'manifest.json')), 'installed: pkg install (native libexec): missing .lpkg/manifest.json');
  assert.ok(existsSync(join(installedProject, 'lpkg.lock')), 'installed: pkg install (native libexec): missing lpkg.lock');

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

  writeFileSync(join(stage3, 'demo.lnix'), '{ name = "demo"; n = -42; on = true; }\n');
  result = run(join(stage3, 'l'), ['eval', join(stage3, 'demo.lnix')], { cwd: stage3 });
  assert.equal(result.status, 74, `missing: eval demo.lnix: expected exit 74, got ${result.status}\n${result.stderr}`);
  assert.match(result.stderr.toString(), /cannot find lnix\.lbc/, 'missing: eval demo.lnix stderr');
  checks++;

  const missingProject = join(work, 'missing-project');
  writeMinimalProject(missingProject);
  result = run(join(stage3, 'l'), ['pkg', 'install'], { cwd: missingProject });
  assert.equal(result.status, 74, `missing: pkg install: expected exit 74, got ${result.status}\n${result.stderr}`);
  assert.match(result.stderr.toString(), /cannot execute/, 'missing: pkg install stderr');
  assert.ok(!existsSync(join(missingProject, '.lpkg', 'manifest.json')), 'missing: pkg install: manifest should not be created');
  checks++;

  console.log(`modes: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
