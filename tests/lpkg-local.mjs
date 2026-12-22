import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const vm = resolve(process.argv[2] ?? 'build/l');
const root = resolve(import.meta.dirname, '..');
mkdirSync(join(root, 'build'), { recursive: true });
const work = mkdtempSync(join(root, 'build', 'lpkg-local-test.'));
let checks = 0;

function spawn(exe, args, cwd, options = {}) {
  const result = spawnSync(exe, args, { cwd, encoding: 'utf8', timeout: 30_000, ...options });
  assert.ifError(result.error);
  return result;
}

function expect(result, expected, label) {
  assert.equal(result.status, expected,
    `${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  checks++;
  return result;
}

function write(base, rel, content) {
  const target = join(base, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

function manifest(name, prefix, dependencies) {
  const deps = dependencies.length
    ? `[\n${dependencies.map(dep => `    "${dep}",\n`).join('')}  ]`
    : '[]';
  return `{\n  version = 1;\n  name = "${name}";\n  prefix = "${prefix}";\n  source = "src";\n  dependencies = ${deps};\n}\n`;
}

function lockSha256(text, label) {
  const match = text.match(/sha256 = "([0-9a-f]{64})"/);
  assert.ok(match, `${label}: no sha256 field in lock:\n${text}`);
  checks++;
  return match[1];
}

try {
  // Compile the pure-L installer with the Stage0 compiler.
  const localLbc = join(work, 'local.lbc');
  expect(spawn(vm, [
    'compile', join(root, 'bootstrap/lpkg/local.l'),
    '--manifest', join(root, 'bootstrap/lpkg/local-package.json'),
    '-o', localLbc,
  ], root), 0, 'compile local.l');

  const local = (args, cwd, expected, label) =>
    expect(spawn(vm, ['run', localLbc, '--', ...args], cwd), expected, label);

  // Fixtures: app depends on ../lib. Sources start in Stage1 (lpkg) syntax.
  const tree = join(work, 'tree');
  const lib = join(tree, 'lib');
  const app = join(tree, 'app');
  write(lib, 'lpkg.l', manifest('lib', 'lib', []));
  write(lib, 'src/lib.l', 'module lib.lib;\n\npub let answer = fn(): int => 42;\n');
  write(app, 'lpkg.l', manifest('app', 'app', ['../lib']));
  write(app, 'src/main.l',
    'module app.main;\nimport lib.lib as lib;\npub let main = fn(): int => lib::answer();\n');

  local(['install'], app, 0, 'local install (Stage1 sources)');
  const localManifestPath = join(app, '.lpkg', 'manifest.json');
  assert.ok(existsSync(localManifestPath), '.lpkg/manifest.json was not written');
  checks++;
  const localManifest = JSON.parse(readFileSync(localManifestPath, 'utf8'));
  assert.equal(localManifest.package, 'app');
  assert.deepEqual(localManifest.module_roots.map(entry => entry.package), ['app', 'lib']);
  assert.deepEqual(localManifest.dependencies, [{ from: 'app', to: 'lib' }]);
  checks++;

  const localLockPath = join(app, 'lpkg.lock');
  assert.ok(existsSync(localLockPath), 'lpkg.lock was not written');
  checks++;
  const localSha = lockSha256(readFileSync(localLockPath, 'utf8'), 'local lock');

  // The Node installer's lock for a copy of the same fixture must pin the
  // same lib source hash.
  const copyTree = join(work, 'copy');
  cpSync(tree, copyTree, { recursive: true });
  const copyApp = join(copyTree, 'app');
  rmSync(join(copyApp, 'lpkg.lock'), { force: true });
  rmSync(join(copyApp, '.lpkg'), { recursive: true, force: true });
  const resolverLbc = join(root, 'build', 'lpkg.lbc');
  if (!existsSync(resolverLbc)) {
    expect(spawn(vm, [
      'compile', join(root, 'bootstrap/lpkg/resolver.l'),
      '--manifest', join(root, 'bootstrap/lpkg/package.json'),
      '-o', resolverLbc,
    ], root), 0, 'compile Node lpkg resolver (was missing)');
  }
  const nodeLpkg = existsSync(join(root, 'build', 'lpkg'))
    ? join(root, 'build', 'lpkg')
    : join(root, 'bootstrap', 'lpkg', 'lpkg.mjs');
  expect(spawn(process.execPath, [nodeLpkg, 'lock'], copyApp), 0, 'Node lpkg lock on fixture copy');
  const nodeSha = lockSha256(readFileSync(join(copyApp, 'lpkg.lock'), 'utf8'), 'Node lock');
  assert.equal(localSha, nodeSha, 'local and Node lpkg.lock sha256 differ');
  checks++;

  // Rewrite both packages in Stage0 syntax and prove the generated
  // manifest resolves the Stage0 import at check and run time.
  write(lib, 'src/lib.l', 'module lib.lib;\npub int answer() { return 42; }\n');
  write(app, 'src/main.l',
    'module app.main;\nimport lib.lib as lib;\nint main() { return lib::answer(); }\n');
  local(['install'], app, 0, 'local install (Stage0 sources)');
  expect(spawn(vm, ['check', 'src/main.l', '--manifest', '.lpkg/manifest.json'], app),
    0, 'Stage0 check with .lpkg/manifest.json');
  expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], app),
    42, 'Stage0 run with .lpkg/manifest.json');

  // check: same resolution and hashing, no writes, exit 0 iff ok.
  local(['check'], app, 0, 'local check');
  const hidden = join(lib, 'lpkg.l.bak');
  renameSync(join(lib, 'lpkg.l'), hidden);
  const broken = local(['check'], app, 65, 'local check with missing dep manifest');
  assert.match(broken.stderr, /lpkg:/);
  checks++;
  renameSync(hidden, join(lib, 'lpkg.l'));
  local(['check'], app, 0, 'local check after restoring dep manifest');

  // Git dependency records are rejected by the local installer.
  const gitApp = join(work, 'git-app');
  write(gitApp, 'lpkg.l',
    '{ version = 1; name = "app"; prefix = "app"; source = "src"; ' +
    'dependencies = [{ git = "https://example.com/lib.git"; ' +
    'rev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; }]; }\n');
  write(gitApp, 'src/main.l', 'module app.main;\n');
  const git = local(['install'], gitApp, 65, 'local install with git dependency');
  assert.match(git.stderr, /git dependencies are not supported by the local installer yet/);
  checks++;

  // No command is a usage error.
  const usage = local([], app, 64, 'local with no command');
  assert.match(usage.stderr, /lpkg: usage/);
  checks++;

  // init in the current directory, and init with an explicit directory.
  const fresh = join(work, 'fresh');
  mkdirSync(fresh);
  local(['init'], fresh, 0, 'local init in current directory');
  assert.match(readFileSync(join(fresh, 'lpkg.l'), 'utf8'), /name = "hello";/);
  assert.match(readFileSync(join(fresh, 'src', 'main.l'), 'utf8'), /module hello\.main;/);
  checks++;
  local(['init', 'newproj'], work, 0, 'local init with directory argument');
  assert.ok(existsSync(join(work, 'newproj', 'lpkg.l')), 'init <dir> did not write lpkg.l');
  assert.ok(existsSync(join(work, 'newproj', 'src', 'main.l')), 'init <dir> did not write src/main.l');
  checks++;

  console.log(`lpkg local: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
