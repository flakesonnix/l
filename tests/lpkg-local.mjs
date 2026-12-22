import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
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

function libManifestWithVersion(pkgVersion) {
  return `{\n  version = 1;\n  name = "lib";\n  prefix = "lib";\n  pkg_version = "${pkgVersion}";\n  source = "src";\n  dependencies = [];\n}\n`;
}

function appManifestWithRangeDep(range) {
  return `{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n  dependencies = [{ range = "${range}"; path = "../lib"; }];\n}\n`;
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

  // Truncate: longer previous outputs must not leave a stale tail.
  {
    const cleanLock = readFileSync(localLockPath, 'utf8');
    const cleanManifest = readFileSync(localManifestPath, 'utf8');
    const garbage = 'X'.repeat(20000);
    writeFileSync(localLockPath, garbage);
    writeFileSync(localManifestPath, garbage);
    local(['install'], app, 0, 'local reinstall over long garbage outputs');
    assert.equal(readFileSync(localLockPath, 'utf8'), cleanLock, 'lpkg.lock kept a stale tail');
    checks++;
    assert.equal(readFileSync(localManifestPath, 'utf8'), cleanManifest,
      '.lpkg/manifest.json kept a stale tail');
    checks++;

    // Atomic: no tmp siblings remain after a successful install.
    const leftovers = [
      ...readdirSync(app).filter(name => name.startsWith('.lpkg-tmp') || name.startsWith('.tmp-')),
      ...readdirSync(join(app, '.lpkg')).filter(name => name.startsWith('.tmp-') || name.includes('.tmp-')),
    ];
    assert.deepEqual(leftovers, [], `tmp leftovers remain: ${leftovers.join(', ')}`);
    checks++;
  }

  // Canonical containment: a symlinked .l file escaping the source tree.
  {
    const escTree = join(work, 'esc');
    const escLib = join(escTree, 'lib');
    const escApp = join(escTree, 'app');
    write(escLib, 'lpkg.l', manifest('lib', 'lib', []));
    write(escApp, 'lpkg.l', manifest('app', 'app', ['../lib']));
    write(escApp, 'src/main.l', 'module app.main;\n');
    write(escTree, 'outside.l', 'module outside.outside;\n');
    mkdirSync(join(escLib, 'src'), { recursive: true });
    symlinkSync(join(escTree, 'outside.l'), join(escLib, 'src', 'evil.l'));
    const esc = local(['install'], escApp, 65, 'install with symlinked source file escaping package');
    assert.match(esc.stderr, /source file escapes package/);
    checks++;
    assert.match(esc.stderr, /escapes/);
    checks++;
  }

  // Canonical containment: the source field itself escapes the package.
  {
    const srcTree = join(work, 'srcesc');
    const srcLib = join(srcTree, 'lib');
    const srcApp = join(srcTree, 'app');
    write(srcLib, 'lpkg.l',
      '{\n  version = 1;\n  name = "lib";\n  prefix = "lib";\n  source = "../outside";\n  dependencies = [];\n}\n');
    write(srcTree, 'outside/outside.l', 'module outside.outside;\n');
    write(srcApp, 'lpkg.l', manifest('app', 'app', ['../lib']));
    write(srcApp, 'src/main.l', 'module app.main;\n');
    const srcEsc = local(['install'], srcApp, 65, 'install with escaping source field');
    assert.match(srcEsc.stderr, /source escapes package/);
    checks++;
  }

  // A missing dependency directory reports the canonical not-found error.
  {
    const missApp = join(work, 'miss', 'app');
    write(missApp, 'lpkg.l', manifest('app', 'app', ['../nope']));
    write(missApp, 'src/main.l', 'module app.main;\n');
    const miss = local(['install'], missApp, 65, 'install with missing dependency directory');
    assert.match(miss.stderr, /dependency directory not found:/);
    checks++;
  }

  // Symlink alias dedup: ../lib and ../liblink (symlink to lib) are one package.
  {
    const aliasTree = join(work, 'alias');
    const aliasLib = join(aliasTree, 'lib');
    const aliasApp = join(aliasTree, 'app');
    write(aliasLib, 'lpkg.l', manifest('lib', 'lib', []));
    write(aliasLib, 'src/lib.l', 'module lib.lib;\n\npub let answer = fn(): int => 42;\n');
    write(aliasApp, 'lpkg.l', manifest('app', 'app', ['../lib', '../liblink']));
    write(aliasApp, 'src/main.l', 'module app.main;\n');
    symlinkSync(aliasLib, join(aliasTree, 'liblink'));
    local(['install'], aliasApp, 0, 'local install with symlink alias dependency');
    const aliasLock = readFileSync(join(aliasApp, 'lpkg.lock'), 'utf8');
    assert.equal(aliasLock.split('name = "lib";').length - 1, 1,
      'lock must contain lib exactly once');
    checks++;
  }

  // Range deps: satisfied, violated, conflicting, and missing pkg_version.
  {
    const rangeTree = join(work, 'range');
    const rangeLib = join(rangeTree, 'lib');
    write(rangeLib, 'lpkg.l', libManifestWithVersion('1.2.0'));
    write(rangeLib, 'src/lib.l', 'module lib.lib;\n\npub let answer = fn(): int => 42;\n');

    const rangeApp = join(rangeTree, 'app');
    write(rangeApp, 'lpkg.l', appManifestWithRangeDep('^1.0.0'));
    write(rangeApp, 'src/main.l', 'module app.main;\n');
    local(['install'], rangeApp, 0, 'range dep satisfied by pkg_version');
    const rangeSha = lockSha256(readFileSync(join(rangeApp, 'lpkg.lock'), 'utf8'), 'range lock');

    // Node lpkg lock for a plain-path copy (pkg_version stripped: the Node
    // installer rejects that local-only field) pins the same sha256.
    const rangeCopyTree = join(work, 'range-copy');
    cpSync(rangeTree, rangeCopyTree, { recursive: true });
    const rangeCopyApp = join(rangeCopyTree, 'app');
    write(join(rangeCopyTree, 'lib'), 'lpkg.l', manifest('lib', 'lib', []));
    write(rangeCopyApp, 'lpkg.l', manifest('app', 'app', ['../lib']));
    rmSync(join(rangeCopyApp, 'lpkg.lock'), { force: true });
    rmSync(join(rangeCopyApp, '.lpkg'), { recursive: true, force: true });
    expect(spawn(process.execPath, [nodeLpkg, 'lock'], rangeCopyApp), 0, 'Node lpkg lock on range copy');
    const rangeNodeSha = lockSha256(readFileSync(join(rangeCopyApp, 'lpkg.lock'), 'utf8'), 'Node range lock');
    assert.equal(rangeSha, rangeNodeSha, 'range and Node lpkg.lock sha256 differ');
    checks++;

    // Violation: ^2.0.0 against pkg_version 1.2.0.
    const violApp = join(rangeTree, 'app-viol');
    write(violApp, 'lpkg.l', appManifestWithRangeDep('^2.0.0'));
    write(violApp, 'src/main.l', 'module app.main;\n');
    const viol = local(['install'], violApp, 65, 'range dep violated by pkg_version');
    assert.match(viol.stderr, /does not satisfy range \^2\.0\.0/);
    checks++;
    assert.match(viol.stderr, /1\.2\.0/);
    checks++;
    assert.match(viol.stderr, /lib/);
    checks++;

    // Conflict: bridge wants lib ^2.0.0, app directly wants lib ^1.0.0.
    const bridge = join(rangeTree, 'bridge');
    write(bridge, 'lpkg.l',
      '{\n  version = 1;\n  name = "bridge";\n  prefix = "bridge";\n  source = "src";\n' +
      '  dependencies = [{ path = "../lib"; range = "^2.0.0"; }];\n}\n');
    write(bridge, 'src/bridge.l', 'module bridge.bridge;\n');
    const conflictApp = join(rangeTree, 'app-conflict');
    write(conflictApp, 'lpkg.l',
      '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
      '  dependencies = [{ path = "../lib"; range = "^1.0.0"; }, "../bridge"];\n}\n');
    write(conflictApp, 'src/main.l', 'module app.main;\n');
    const conflict = local(['install'], conflictApp, 65, 'range conflict on lib');
    assert.match(conflict.stderr, /conflict|does not satisfy/i);
    checks++;
    assert.match(conflict.stderr, /\^1\.0\.0/);
    checks++;
    assert.match(conflict.stderr, /\^2\.0\.0/);
    checks++;
    assert.match(conflict.stderr, /lib/);
    checks++;

    // Conjuncts and partial versions: ">=1.0.0,<2.0.0" and bare "1.2".
    const multiApp = join(rangeTree, 'app-multi');
    write(multiApp, 'lpkg.l', appManifestWithRangeDep('>=1.0.0,<2.0.0'));
    write(multiApp, 'src/main.l', 'module app.main;\n');
    local(['install'], multiApp, 0, 'multi-conjunct range satisfied');
    const partialApp = join(rangeTree, 'app-partial');
    write(partialApp, 'lpkg.l', appManifestWithRangeDep('1.2'));
    write(partialApp, 'src/main.l', 'module app.main;\n');
    local(['install'], partialApp, 0, 'partial-version range satisfied');

    // Prerelease candidate is ineligible without a prerelease conjunct.
    write(rangeLib, 'lpkg.l', libManifestWithVersion('1.2.0-alpha'));
    const preApp = join(rangeTree, 'app-pre');
    write(preApp, 'lpkg.l', appManifestWithRangeDep('^1.0.0'));
    write(preApp, 'src/main.l', 'module app.main;\n');
    const pre = local(['install'], preApp, 65, 'prerelease candidate ineligible for ^1.0.0');
    assert.match(pre.stderr, /does not satisfy range/);
    checks++;
    write(rangeLib, 'lpkg.l', libManifestWithVersion('1.2.0'));

    // Missing pkg_version with a ranged dep.
    const noVerTree = join(work, 'range-nover');
    const noVerLib = join(noVerTree, 'lib');
    const noVerApp = join(noVerTree, 'app');
    write(noVerLib, 'lpkg.l', manifest('lib', 'lib', []));
    write(noVerLib, 'src/lib.l', 'module lib.lib;\n');
    write(noVerApp, 'lpkg.l', appManifestWithRangeDep('^1.0.0'));
    write(noVerApp, 'src/main.l', 'module app.main;\n');
    const noVer = local(['install'], noVerApp, 65, 'ranged dep without pkg_version');
    assert.match(noVer.stderr, /pkg_version/);
    checks++;
    assert.match(noVer.stderr, /\^1\.0\.0/);
    checks++;
  }

  console.log(`lpkg local: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
