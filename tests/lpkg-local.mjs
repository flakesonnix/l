import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnChild, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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

function spawnAsync(exe, args, cwd, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnChild(exe, args, { cwd, timeout: 30_000, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', status => resolvePromise({ status, stdout, stderr }));
  });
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

  // tree: root alone, then the path dep indented with its origin path.
  const localTree = local(['tree'], app, 0, 'local tree (path dep)');
  assert.equal(localTree.stdout, 'app\n  lib (../lib)\n', 'local tree stdout');
  checks++;

  // tree without a lockfile is 65 with the install-first message.
  const noLockDir = join(work, 'tree-nolock');
  mkdirSync(noLockDir, { recursive: true });
  const noLock = local(['tree'], noLockDir, 65, 'local tree without lockfile');
  assert.match(noLock.stderr, /lpkg: no lockfile; run install first/);
  checks++;

  // tree on a hand-written cyclic lock: cycle marker, no descent, exit 0.
  const cycleDir = join(work, 'tree-cycle');
  mkdirSync(cycleDir, { recursive: true });
  writeFileSync(join(cycleDir, 'lpkg.lock'),
    '{\n  version = 1;\n  root = "a";\n  packages = [\n' +
    '    {\n      name = "a";\n      prefix = "a";\n      source = "src";\n' +
    '      origin = { path = "."; };\n' +
    '      dependencies = [{ path = "../b"; package = "b"; }];\n    },\n' +
    '    {\n      name = "b";\n      prefix = "b";\n      source = "src";\n' +
    '      origin = { path = "../b"; };\n' +
    '      dependencies = [{ path = "../a"; package = "a"; }];\n' +
    `      sha256 = "${'0'.repeat(64)}";\n    },\n` +
    '  ];\n}\n');
  const cycleTree = local(['tree'], cycleDir, 0, 'local tree (cyclic lock)');
  assert.equal(cycleTree.stdout, 'a\n  b (../b)\n    a (cycle)\n', 'local tree (cyclic lock) stdout');
  checks++;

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
  // Node lpkg locates its VM at build/l in a checkout; coverage builds
  // only produce build/coverage/l, so provide it when missing.
  const buildVm = join(root, 'build', 'l');
  if (!existsSync(buildVm)) {
    copyFileSync(vm, buildVm);
    chmodSync(buildVm, 0o755);
  }
  const nodeLpkg = existsSync(join(root, 'build', 'lpkg'))
    ? join(root, 'build', 'lpkg')
    : join(root, 'bootstrap', 'lpkg', 'lpkg.mjs');
  // build/lpkg is a /bin/sh wrapper (exec it directly); the .mjs fallback
  // is not executable and must go through node.
  const nodeLpkgExe = nodeLpkg.endsWith('.mjs') ? process.execPath : nodeLpkg;
  const nodeLpkgPrefix = nodeLpkg.endsWith('.mjs') ? [nodeLpkg] : [];
  expect(spawn(nodeLpkgExe, [...nodeLpkgPrefix, 'lock'], copyApp), 0, 'Node lpkg lock on fixture copy');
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

  // Git dependency records are exercised by the fake-git suite below.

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
    expect(spawn(nodeLpkgExe, [...nodeLpkgPrefix, 'lock'], rangeCopyApp), 0, 'Node lpkg lock on range copy');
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

  // Registry dependencies (Phase 3.3): in-process HTTP server serving
  // metadata literals and framed bundles. Installer runs for these
  // cases use async spawn so the event loop can answer requests while
  // the child runs. All invocations pass only the command/flags as
  // tail args (e.g. `-- install`): local.l turns parsed slices into
  // host strings via std.strings str_slice over fs_read_at content,
  // so no intern-pool argv strings are needed.
  {
    const frameBundle = entries => {
      const parts = [];
      for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name);
        const contentBuf = Buffer.from(entry.content);
        const nameLen = Buffer.alloc(2);
        nameLen.writeUInt16LE(nameBuf.length);
        const contentLen = Buffer.alloc(4);
        contentLen.writeUInt32LE(contentBuf.length);
        parts.push(nameLen, nameBuf, contentLen, contentBuf);
      }
      parts.push(Buffer.alloc(2));
      return Buffer.concat(parts);
    };
    const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');
    const pkgBundle = version => frameBundle([
      {
        name: 'lpkg.l',
        content: `{\n  version = 1;\n  name = "json";\n  prefix = "json";\n  pkg_version = "${version}";\n  source = "src";\n  dependencies = [];\n}\n`,
      },
      { name: 'src/json.l', content: 'module json.json;\npub int answer() { return 42; }\n' },
    ]);
    const bundle100 = pkgBundle('1.0.0');
    const bundle110 = pkgBundle('1.1.0');
    const bundle999 = pkgBundle('9.9.9');
    const sha100 = sha256Hex(bundle100);
    const sha110 = sha256Hex(bundle110);
    const sha999 = sha256Hex(bundle999);
    const metadataFor = records => `[\n${records.map(
      record => `  { version = "${record.version}"; sha256 = "${record.sha256}"; file = "${record.file}"; },\n`,
    ).join('')}]\n`;
    const metaJson = metadataFor([
      { version: '1.0.0', sha256: sha100, file: 'json-1.0.0.lpkgx' },
      { version: '1.1.0', sha256: sha110, file: 'json-1.1.0.lpkgx' },
    ]);
    const metaWrong = metadataFor([
      { version: '9.9.9', sha256: sha999, file: 'wrongsha-9.9.9.lpkgx' },
    ]);
    const jsonManifest = version =>
      `{\n  version = 1;\n  name = "json";\n  prefix = "json";\n  pkg_version = "${version}";\n  source = "src";\n  dependencies = [];\n}\n`;
    const dupBundle = frameBundle([
      { name: 'lpkg.l', content: jsonManifest('1.0.0') },
      { name: 'src/lib.l', content: 'module lib.lib;\n' },
      { name: 'src/lib.l', content: 'module lib.lib;\n// duplicate\n' },
    ]);
    const dupSha = sha256Hex(dupBundle);
    const metaDup = metadataFor([
      { version: '1.0.0', sha256: dupSha, file: 'dup-1.0.0.lpkgx' },
    ]);
    const trailBundle = Buffer.concat([pkgBundle('1.0.0'), Buffer.from('junk')]);
    const trailSha = sha256Hex(trailBundle);
    const metaTrail = metadataFor([
      { version: '1.0.0', sha256: trailSha, file: 'trail-1.0.0.lpkgx' },
    ]);
    const evilBundle = frameBundle([
      { name: 'lpkg.l', content: jsonManifest('1.0.0') },
      { name: 'evil/pwned.l', content: 'module evil.pwned;\n' },
    ]);
    const evilSha = sha256Hex(evilBundle);
    const metaEvil = metadataFor([
      { version: '1.0.0', sha256: evilSha, file: 'evil-1.0.0.lpkgx' },
    ]);
    function sendBuf(res, code, body) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      res.writeHead(code, { 'Content-Length': buf.length });
      res.end(buf);
    }
    function handler(req, res) {
      req.socket.on('error', () => {});
      const path = req.url.split('?')[0];
      if (path === '/hello') {
        sendBuf(res, 200, 'hello-http');
        return;
      }
      if (path === '/raw/garbage') {
        req.socket.write('GARBAGE\r\n\r\n', () => req.socket.destroy());
        return;
      }
      if (path === '/raw/truncated') {
        req.socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc',
          () => req.socket.destroy());
        return;
      }
      if (path === '/raw/bighdr') {
        req.socket.write(
          `HTTP/1.1 200 OK\r\nX-Big: ${'x'.repeat(9000)}\r\nContent-Length: 2\r\n\r\nok`,
          () => req.socket.destroy());
        return;
      }
      if (path === '/raw/bigcl') {
        req.socket.write('HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\n\r\nx',
          () => req.socket.destroy());
        return;
      }
      if (path === '/json') {
        sendBuf(res, 200, metaJson);
        return;
      }
      if (path === '/json/json-1.0.0.lpkgx') {
        sendBuf(res, 200, bundle100);
        return;
      }
      if (path === '/json/json-1.1.0.lpkgx') {
        sendBuf(res, 200, bundle110);
        return;
      }
      if (path === '/wrongsha') {
        sendBuf(res, 200, metaWrong);
        return;
      }
      if (path === '/wrongsha/wrongsha-9.9.9.lpkgx') {
        sendBuf(res, 200, bundle100);
        return;
      }
      if (path === '/dupjson') {
        sendBuf(res, 200, metaDup);
        return;
      }
      if (path === '/dupjson/dup-1.0.0.lpkgx') {
        sendBuf(res, 200, dupBundle);
        return;
      }
      if (path === '/trailjson') {
        sendBuf(res, 200, metaTrail);
        return;
      }
      if (path === '/trailjson/trail-1.0.0.lpkgx') {
        sendBuf(res, 200, trailBundle);
        return;
      }
      if (path === '/eviljson') {
        sendBuf(res, 200, metaEvil);
        return;
      }
      if (path === '/eviljson/evil-1.0.0.lpkgx') {
        sendBuf(res, 200, evilBundle);
        return;
      }
      sendBuf(res, 404, 'not found');
    }
    let server = null;
    let base = '';
    let port = 0;
    async function startServer() {
      if (server) return;
      server = http.createServer(handler);
      server.on('clientError', (err, socket) => socket.destroy());
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolvePromise);
      });
      port = server.address().port;
      base = `http://127.0.0.1:${port}`;
    }
    async function stopServer() {
      if (!server) return;
      const closing = server;
      server = null;
      await new Promise(resolvePromise => closing.close(() => resolvePromise()));
    }
    const globalCache = join(work, 'global-cache');
    mkdirSync(globalCache, { recursive: true });
    const envCache = { ...process.env, L_CACHE_DIR: globalCache };
    async function localA(args, cwd, expected, label, envObj) {
      const result = await spawnAsync(vm, ['run', localLbc, '--', ...args], cwd,
        { env: envObj ?? envCache });
      assert.equal(result.status, expected,
        `${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      checks++;
      return result;
    }
    const stage0Main = 'module app.main;\nimport json.json as json;\nint main() { return json::answer(); }\n';

    try {
      await startServer();

      // (a) Registry install: metadata selection (max satisfying
      // ^1.0.0 is 1.1.0), download/verify/extract, lock origin and
      // Node-compatible source hash.
      const regApp = join(work, 'registry', 'app');
      write(regApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "json"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(regApp, 'src/main.l', stage0Main);
      await localA(['install'], regApp, 0, 'registry install');
      expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], regApp),
        42, 'registry app run');
      assert.ok(existsSync(join(regApp, '.lpkg', 'cache', sha110, 'src', 'json.l')),
        'extracted src/json.l missing');
      checks++;
      assert.ok(existsSync(join(globalCache, sha110)),
        'global cache entry missing after tmp-extract rename');
      checks++;
      assert.equal(existsSync(join(globalCache, '.tmp-extract')), false,
        '.tmp-extract must be renamed away on successful install');
      checks++;
      const regLockText = readFileSync(join(regApp, 'lpkg.lock'), 'utf8');
      assert.match(regLockText,
        new RegExp(`path = "\\.lpkg/cache/${sha110}";`), 'lock origin path for registry package');
      checks++;
      const regSha = lockSha256(regLockText, 'registry lock');
      {
        const nodeCopy = join(work, 'registry-nodecopy');
        cpSync(join(regApp, '.lpkg', 'cache', sha110), join(nodeCopy, 'jsonpkg'),
          { recursive: true });
        const extractedManifest = join(nodeCopy, 'jsonpkg', 'lpkg.l');
        writeFileSync(extractedManifest,
          readFileSync(extractedManifest, 'utf8').replace(/pkg_version = "[^"]*";\n/, ''));
        const nodeApp = join(nodeCopy, 'app');
        write(nodeApp, 'lpkg.l', manifest('app', 'app', ['../jsonpkg']));
        write(nodeApp, 'src/main.l',
          'module app.main;\nimport json.json as json;\n\npub let main = fn(): int => json::answer();\n');
        expect(spawn(nodeLpkgExe, [...nodeLpkgPrefix, 'lock'], nodeApp), 0,
          'Node lpkg lock on extracted registry copy');
        const nodeRegSha = lockSha256(readFileSync(join(nodeApp, 'lpkg.lock'), 'utf8'),
          'Node registry lock');
        assert.equal(regSha, nodeRegSha, 'registry and Node lpkg.lock sha256 differ');
        checks++;
      }

      // (a2) Regression proof: `install` invoked with ONLY `-- install`
      // (no extra tail args) in a fresh project with a cold global
      // cache succeeds the full registry happy path (metadata slice,
      // download/verify/extract) via str_slice/fs_read_at.
      const plainApp = join(work, 'registry-plain', 'app');
      write(plainApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "json"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(plainApp, 'src/main.l', stage0Main);
      const plainCache = join(work, 'registry-plain-cache');
      mkdirSync(plainCache, { recursive: true });
      await localA(['install'], plainApp, 0, 'plain `-- install` registry install (fresh project)',
        { ...process.env, L_CACHE_DIR: plainCache });
      expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], plainApp),
        42, 'plain `-- install` app run');
      assert.ok(existsSync(join(plainApp, '.lpkg', 'cache', sha110, 'src', 'json.l')),
        'plain `-- install` extracted src/json.l missing');
      checks++;
      assert.match(readFileSync(join(plainApp, 'lpkg.lock'), 'utf8'),
        new RegExp(`path = "\\.lpkg/cache/${sha110}";`), 'plain `-- install` lock origin path');
      checks++;
      assert.ok(existsSync(join(plainCache, sha110)),
        'plain global cache entry missing after tmp-extract rename');
      checks++;
      assert.equal(existsSync(join(plainCache, '.tmp-extract')), false,
        'plain .tmp-extract must be renamed away on successful install');
      checks++;

      // (b) add command: rewrites lpkg.l, then installs.
      const addApp = join(work, 'registry-add', 'app');
      write(addApp, 'lpkg.l', manifest('app', 'app', []));
      write(addApp, 'src/main.l', stage0Main);
      await localA(['add', 'json', '--range', '^1.0.0', '--registry', base],
        addApp, 0, 'add registry dependency');
      const addedText = readFileSync(join(addApp, 'lpkg.l'), 'utf8');
      assert.ok(addedText.includes(`{ name = "json"; range = "^1.0.0"; registry = "${base}"; }`),
        `added lpkg.l lacks registry record:\n${addedText}`);
      checks++;
      expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], addApp),
        42, 'add app run');
      const bogusFlag = await localA(['add', 'json', '--bogus', 'x'], addApp, 64,
        'add with unknown flag');
      assert.match(bogusFlag.stderr, /usage/);
      checks++;

      // (c) registry.lnix supplies the default registry.
      const lnixApp = join(work, 'registry-lnix', 'app');
      write(lnixApp, 'registry.lnix', `{ url = "${base}"; }\n`);
      write(lnixApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        '  dependencies = [{ name = "json"; range = "^1.0.0"; }];\n}\n');
      write(lnixApp, 'src/main.l', stage0Main);
      await localA(['install'], lnixApp, 0, 'registry.lnix install');
      expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], lnixApp),
        42, 'registry.lnix app run');

      // (d) Tampered bundle: metadata pins sha999, server sends other bytes.
      const tamperApp = join(work, 'registry-tamper', 'app');
      write(tamperApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "wrongsha"; range = "^9.0.0"; registry = "${base}"; }];\n}\n`);
      write(tamperApp, 'src/main.l', 'module app.main;\n');
      const tamper = await localA(['install'], tamperApp, 65, 'tampered bundle rejected');
      assert.match(tamper.stderr, /sha256 mismatch/);
      checks++;
      assert.equal(existsSync(join(tamperApp, '.lpkg', 'cache', sha999)), false,
        'tampered bundle cache dir must not exist');
      checks++;

      // (d2) Duplicate bundle entries: two "src/lib.l" entries, correct
      // overall sha in metadata; extraction is via tmp+rename only on
      // success, so the global cache dir for the sha must not appear.
      const dupApp = join(work, 'registry-dup', 'app');
      write(dupApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "dupjson"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(dupApp, 'src/main.l', 'module app.main;\n');
      const dupRes = await localA(['install'], dupApp, 65, 'duplicate bundle entry rejected');
      assert.match(dupRes.stderr, /duplicate archive entry/);
      checks++;
      assert.match(dupRes.stderr, /src\/lib\.l/);
      checks++;
      assert.equal(existsSync(join(globalCache, dupSha)), false,
        'duplicate-entry bundle cache dir must not exist');
      checks++;

      // (d3) Trailing garbage after the archive terminator (sha
      // matches the garbage bundle, so only the framing check fires).
      const trailApp = join(work, 'registry-trail', 'app');
      write(trailApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "trailjson"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(trailApp, 'src/main.l', 'module app.main;\n');
      const trailRes = await localA(['install'], trailApp, 65, 'trailing bundle data rejected');
      assert.match(trailRes.stderr, /trailing data/);
      checks++;
      assert.equal(existsSync(join(globalCache, trailSha)), false,
        'trailing-data bundle cache dir must not exist');
      checks++;

      // (d4) Pre-planted symlink in the temp extraction dir: entry
      // "evil/pwned.l" must be rejected by parent containment and
      // nothing may be written through the symlink.
      const outside = join(work, 'outside');
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(globalCache, '.tmp-extract'), { recursive: true });
      symlinkSync(outside, join(globalCache, '.tmp-extract', 'evil'));
      const evilApp = join(work, 'registry-evil', 'app');
      write(evilApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "eviljson"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(evilApp, 'src/main.l', 'module app.main;\n');
      const evilRes = await localA(['install'], evilApp, 65, 'symlink-escaping bundle entry rejected');
      assert.match(evilRes.stderr, /archive entry escapes destination/);
      checks++;
      assert.equal(existsSync(join(outside, 'pwned.l')), false,
        'symlink attack must not write outside the extraction dir');
      checks++;
      assert.equal(existsSync(join(globalCache, evilSha)), false,
        'escaping bundle cache dir must not exist');
      checks++;

      // (e) Unknown package name: metadata 404.
      const nopeApp = join(work, 'registry-nope', 'app');
      write(nopeApp, 'lpkg.l',
        '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
        `  dependencies = [{ name = "nope"; range = "^1.0.0"; registry = "${base}"; }];\n}\n`);
      write(nopeApp, 'src/main.l', 'module app.main;\n');
      const notFound = await localA(['install'], nopeApp, 65, 'unknown registry package');
      assert.match(notFound.stderr, /registry metadata fetch failed for nope/);
      checks++;

      // (f) Offline: server stopped; lock + global cache suffice, and
      // an empty global cache fails as not cached.
      await stopServer();
      rmSync(join(regApp, '.lpkg'), { recursive: true, force: true });
      await localA(['install', '--offline'], regApp, 0, 'offline install from global cache');
      expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], regApp),
        42, 'offline app run');
      rmSync(join(regApp, '.lpkg'), { recursive: true, force: true });
      const emptyCache = join(work, 'empty-cache');
      mkdirSync(emptyCache, { recursive: true });
      const coldOffline = await localA(['install', '--offline'], regApp, 65,
        'offline install with empty cache',
        { ...process.env, L_CACHE_DIR: emptyCache });
      assert.match(coldOffline.stderr, /not cached/);
      checks++;

      // (g) httpcheck: std.http result codes mapped to 50 + code.
      await startServer();
      const httpcheckLbc = join(root, 'build', 'httpcheck.lbc');
      expect(spawn(vm, [
        'compile', join(root, 'tests', 'httpcheck.l'),
        '--manifest', join(root, 'tests', 'hostcall-package.json'),
        '-o', httpcheckLbc,
      ], root), 0, 'compile httpcheck.l');
      async function httpcheck(url, dest, envObj, expected, label) {
        const result = await spawnAsync(vm, ['run', httpcheckLbc, '--', url, dest], work,
          { env: envObj ?? process.env });
        assert.equal(result.status, expected,
          `${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        checks++;
        return result;
      }
      const httpOut = join(work, 'httpcheck-out.txt');
      await httpcheck(`${base}/hello`, httpOut, undefined, 50, 'httpcheck 200');
      assert.equal(readFileSync(httpOut, 'utf8'), 'hello-http');
      checks++;
      const closedPort = await (async () => {
        const probe = http.createServer();
        await new Promise(resolvePromise => probe.listen(0, '127.0.0.1', resolvePromise));
        const probePort = probe.address().port;
        await new Promise(resolvePromise => probe.close(resolvePromise));
        return probePort;
      })();
      await httpcheck(`http://127.0.0.1:${closedPort}/hello`, httpOut, undefined, 49,
        'httpcheck closed port');
      await httpcheck(`ftp://127.0.0.1:${port}/hello`, httpOut, undefined, 48,
        'httpcheck ftp scheme');
      await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
        { ...process.env, L_TLS_LIB: '/nonexistent' }, 46, 'httpcheck tls unavailable');
      await httpcheck(`${base}/raw/bigcl`, httpOut, undefined, 47, 'httpcheck big content-length');
      await httpcheck(`${base}/raw/garbage`, httpOut, undefined, 48, 'httpcheck garbage response');
      await httpcheck(`${base}/raw/truncated`, httpOut, undefined, 49,
        'httpcheck truncated body');
      await httpcheck(`${base}/raw/bighdr`, httpOut, undefined, 48, 'httpcheck oversized headers');
      await httpcheck(`${base}/${'a'.repeat(5000)}`, httpOut, undefined, 48,
        'httpcheck long url');

      // (h) Raw-socket responses: HTTP parse arms the node:http handler
      // cannot emit (status digits, duplicate/bad/missing/oversized
      // Content-Length, Transfer-Encoding alongside Content-Length).
      {
        const rawResponses = {
          '/bigstatus': 'HTTP/1.1 9999999999\r\nContent-Length: 0\r\n\r\n',
          '/nodigits': 'HTTP/1.1 \r\nContent-Length: 0\r\n\r\n',
          '/dupcl': 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello',
          '/badcl': 'HTTP/1.1 200 OK\r\nContent-Length: 5x\r\n\r\nhello',
          '/te': 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\nhello',
          '/bigcl11': 'HTTP/1.1 200 OK\r\nContent-Length: 99999999999\r\n\r\nx',
          '/nocl': 'HTTP/1.1 200 OK\r\nX-A: 1\r\n\r\nhello',
          '/nospace': 'HTTP/1.1\r\n\r\n',
          '/cltab2': 'HTTP/1.1 200 OK\r\nContent-Length:\t5\r\n\r\nhello',
          '/clempty': 'HTTP/1.1 200 OK\r\nContent-Length:\r\n\r\nhello',
          '/letterstatus': 'HTTP/1.1 X\r\nContent-Length: 0\r\n\r\n',
          '/cltab': 'HTTP/1.1 200 OK\r\nContent-Length: 5\t\r\n\r\nhello',
          '/clabc': 'HTTP/1.1 200 OK\r\nContent-Length: abc\r\n\r\nhello',
          '/bigbody': `HTTP/1.1 200 OK\r\nContent-Length: 20000\r\n\r\n${'x'.repeat(20000)}`,
          '/noreason': 'HTTP/1.1 200\r\nContent-Length: 5\r\n\r\nhello',
          '/statusx': 'HTTP/1.1 200X\r\nContent-Length: 5\r\n\r\nhello',
          '/clspace': 'HTTP/1.1 200 OK\r\nContent-Length: 5 \r\n\r\nhello',
        };
        const rawExpected = [
          ['/bigstatus', 48],
          ['/nodigits', 48],
          ['/dupcl', 48],
          ['/badcl', 48],
          ['/te', 48],
          ['/bigcl11', 47],
          ['/nocl', 48],
          ['/nospace', 48],
          ['/letterstatus', 48],
          ['/cltab', 50],
          ['/clabc', 48],
          ['/bigbody', 50],
          ['/cltab2', 50],
          ['/noreason', 50],
          ['/statusx', 50],
          ['/clspace', 50],
          ['/clempty', 48],
          ['/drop', 49],
        ];
        const rawServer = net.createServer(socket => {
          socket.on('error', () => {});
          socket.once('data', data => {
            const path = (data.toString('utf8').split(' ')[1] ?? '').split('?')[0];
            if (path === '/drop') { socket.destroy(); return; }
            socket.end(rawResponses[path]
              ?? 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
          });
        });
        try {
          await new Promise((resolvePromise, reject) => {
            rawServer.once('error', reject);
            rawServer.listen(0, '127.0.0.1', resolvePromise);
          });
          const rawBase = `http://127.0.0.1:${rawServer.address().port}`;
          for (const [path, expected] of rawExpected) {
            await httpcheck(`${rawBase}${path}`, httpOut, undefined, expected,
              `httpcheck raw ${path}`);
          }
          await httpcheck(`${rawBase}/bigbody`, '/dev/full', undefined, 49,
            'httpcheck bigbody to /dev/full');
        } finally {
          await new Promise(resolvePromise => rawServer.close(() => resolvePromise()));
        }
      }

      // (i) URL parse arms (no server): port/host/path limits.
      await httpcheck('http://127.0.0.1:99999/x', httpOut, undefined, 48,
        'httpcheck port >65535');
      await httpcheck('http://127.0.0.1:99999999/x', httpOut, undefined, 48,
        'httpcheck port 8 digits');
      await httpcheck('http://127.0.0.1:53?x/hello', httpOut, undefined, 48,
        'httpcheck port query char');
      await httpcheck('http://127.0.0.1:/x', httpOut, undefined, 48,
        'httpcheck empty port digits');
      await httpcheck('http://127.0.0.1:abc/x', httpOut, undefined, 48,
        'httpcheck non-numeric port');
      await httpcheck('http://127.0.0.1:0/x', httpOut, undefined, 48,
        'httpcheck port 0');
      await httpcheck(`http://127.0.0.1/${'x'.repeat(2100)}`, httpOut, undefined, 48,
        'httpcheck path too long');
      await httpcheck(`http://${'a'.repeat(300)}/x`, httpOut, undefined, 48,
        'httpcheck host too long');
      await httpcheck('http://127.0.0.1:99999999/x', httpOut, undefined, 48,
        'httpcheck port 8 digits');
      await httpcheck('http://127.0.0.1:/x', httpOut, undefined, 48,
        'httpcheck empty port');
      await httpcheck('http://127.0.0.1/hello', httpOut, undefined, 49,
        'httpcheck default port 80 closed');
      await httpcheck('http://127.0.0.1:5.3/x', httpOut, undefined, 48,
        'httpcheck port dot');
      await httpcheck('http://localhost:9/x', httpOut, undefined, 49,
        'httpcheck localhost closed port');
      await httpcheck('http://10.0.0.1:9/x', httpOut, undefined, 49,
        'httpcheck RFC1918 10/8 closed');
      await httpcheck('http://192.168.0.1:9/x', httpOut, undefined, 49,
        'httpcheck RFC1918 192.168 closed');
      await httpcheck('http://172.16.0.1:9/x', httpOut, undefined, 49,
        'httpcheck RFC1918 172.16 closed');
      await httpcheck('http://172.15.0.1:9/x', httpOut, undefined, 48,
        'httpcheck 172.15 policy reject');
      await httpcheck('http://172.1a.0.1:9/x', httpOut, undefined, 48,
        'httpcheck 172 nondigit octet');
      await httpcheck(`http://[${'a'.repeat(300)}]/x`, httpOut, undefined, 48,
        'httpcheck bracket host too long');
      await httpcheck('http://[::1]:9', httpOut, undefined, 49,
        'httpcheck bracket port no path');
      await httpcheck('http://[::1]:abc/x', httpOut, undefined, 48,
        'httpcheck bracket bad port');
      await httpcheck('http://[::1]/x', httpOut, undefined, 49,
        'httpcheck bracket default port');
      await httpcheck(`http://127.0.0.1:${port}`, httpOut, undefined, 48,
        'httpcheck no path');
      // *.localhost passes the plain-HTTP host policy, so this reaches
      // resolution/connect and fails as transport (-1 -> 49); a public
      // name such as nonexistent.invalid is now policy-rejected (48).
      await httpcheck('http://nonexistent.localhost/x', httpOut, undefined, 49,
        'httpcheck dns failure');
      await httpcheck('http://127.0.0.1/a b', httpOut, undefined, 48,
        'httpcheck space in url');
      await httpcheck('http://127.0.0.1/a\x7fb', httpOut, undefined, 48,
        'httpcheck DEL in url');
      await httpcheck(`${base}/hello`, 'x'.repeat(2000), undefined, 48,
        'httpcheck dest path too long');
      await httpcheck(`${base}/hello`, join(work, 'nope', 'out.txt'), undefined, 49,
        'httpcheck dest missing dir');
      await httpcheck(`${base}/hello`, '/dev/full', undefined, 49,
        'httpcheck dest /dev/full');

      // (i2) Plain-HTTP host policy: reject (-2 -> 48) for non-local hosts,
      // transport failure (-1 -> 49) for allowed local ones. Live RFC1918
      // probes for 10./192.168 are skipped (unroutable connect may hang);
      // 127.0.0.1:9 below proves loopback policy-pass. A live
      // 172.16.0.1:9 probe was also dropped: on the dev host it returned
      // 49 only after 10.3s (>5s budget), slowing the suite.
      await httpcheck('http://8.8.8.8/x', httpOut, undefined, 48,
        'httpcheck policy public ip blocked');
      await httpcheck('http://example.com/x', httpOut, undefined, 48,
        'httpcheck policy public name blocked');
      await httpcheck('http://127.0.0.1:9/x', httpOut, undefined, 49,
        'httpcheck policy loopback allowed closed');
      await httpcheck('http://foo.localhost:9/x', httpOut, undefined, 49,
        'httpcheck policy *.localhost allowed');
      await httpcheck('http://foo.local:9/x', httpOut, undefined, 49,
        'httpcheck policy *.local allowed');
      await httpcheck('http://172.32.0.1:9/x', httpOut, undefined, 48,
        'httpcheck policy 172.32 outside 172.16/12 blocked');
      await httpcheck('http://172.16/x', httpOut, undefined, 48,
        'httpcheck policy 172.16 no second dot blocked');

      // (i3) IPv6 bracket hosts.
      await httpcheck('http://[::1]:9/x', httpOut, undefined, 49,
        'httpcheck ipv6 ::1 closed port');
      await httpcheck('http://[::1/hello', httpOut, undefined, 48,
        'httpcheck ipv6 no closing bracket');
      await httpcheck('http://[]/x', httpOut, undefined, 48,
        'httpcheck ipv6 empty brackets');
      await httpcheck('http://[::1]x/hello', httpOut, undefined, 48,
        'httpcheck ipv6 garbage after bracket');
      await httpcheck('http://[::1]', httpOut, undefined, 49,
        'httpcheck ipv6 no path no port default 80 closed');

      // (j) HTTPS: verified success, handshake failure, verify failure.
      {
        let storeEntries = [];
        try {
          storeEntries = readdirSync('/nix/store').sort();
        } catch {
          storeEntries = [];
        }
        const storePath = (entry, ...parts) => join('/nix/store', entry, ...parts);
        // openssl CLI: `openssl` in PATH, else first nix-store bin/openssl
        // that runs (this host's interactive PATH has neither).
        let opensslBin = null;
        const opensslCandidates = [
          'openssl',
          ...storeEntries.filter(entry => entry.includes('openssl'))
            .map(entry => storePath(entry, 'bin', 'openssl'))
            .filter(candidate => existsSync(candidate)),
        ];
        for (const candidate of opensslCandidates) {
          if (spawnSync(candidate, ['version'], { encoding: 'utf8' }).status === 0) {
            opensslBin = candidate;
            break;
          }
        }
        // libssl candidates in spec order: libressl libssl.so.60 dirs
        // sorted, else openssl libssl.so.3 dirs sorted, else system
        // libssl.so.3 paths (non-Nix CI hosts, e.g. GitHub ubuntu, have
        // no /nix/store), else the bare soname (dlopen search). Stale
        // store entries may not dlopen under this glibc (and LibreSSL's
        // default-verify-paths stub ignores SSL_CERT_FILE), so probe
        // each candidate with a real verified handshake (and a /dev/null
        // CA rejection) and keep the first that behaves correctly.
        const libCandidates = [
          ...storeEntries.filter(entry => entry.includes('libressl'))
            .map(entry => storePath(entry, 'lib', 'libssl.so.60'))
            .filter(candidate => existsSync(candidate)),
          ...storeEntries.filter(entry => entry.includes('openssl'))
            .map(entry => storePath(entry, 'lib', 'libssl.so.3'))
            .filter(candidate => existsSync(candidate)),
          ...[
            '/usr/lib/x86_64-linux-gnu/libssl.so.3',
            '/usr/lib/libssl.so.3',
            '/lib/x86_64-linux-gnu/libssl.so.3',
            '/usr/lib/aarch64-linux-gnu/libssl.so.3',
          ].filter(candidate => existsSync(candidate)),
          'libssl.so.3',
        ];
        if (!opensslBin || !libCandidates.length) {
          console.log('lpkg-local: skipping TLS cases (no openssl CLI or libssl candidate)');
        } else {
          const tlsDir = join(work, 'tls');
          mkdirSync(tlsDir, { recursive: true });
          const caCrt = join(tlsDir, 'ca.crt');
          const openssl = args =>
            execFileSync(opensslBin, args, { cwd: tlsDir, stdio: 'ignore' });
          openssl(['req', '-x509', '-newkey', 'rsa:2048', '-keyout', 'ca.key', '-out', 'ca.crt',
            '-days', '365', '-nodes', '-subj', '/CN=lpkg-test-ca', '-batch']);
          openssl(['req', '-newkey', 'rsa:2048', '-keyout', 'srv.key', '-out', 'srv.csr',
            '-nodes', '-subj', '/CN=127.0.0.1', '-batch']);
          writeFileSync(join(tlsDir, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
          openssl(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
            '-CAcreateserial', '-out', 'srv.crt', '-days', '365', '-extfile', 'ext.cnf']);
          let capturedSniServername = null;
          const tlsServer = https.createServer(
            {
              key: readFileSync(join(tlsDir, 'srv.key')),
              cert: readFileSync(join(tlsDir, 'srv.crt')),
              SNICallback: (servername, cb) => {
                capturedSniServername = servername;
                cb(null);
              },
            },
            (req, res) => {
              req.socket.on('error', () => {});
              if (req.url.split('?')[0] === '/hello') {
                sendBuf(res, 200, 'hello');
                return;
              }
              sendBuf(res, 404, 'not found');
            });
          tlsServer.on('clientError', (err, socket) => socket.destroy());
          try {
            await new Promise((resolvePromise, reject) => {
              tlsServer.once('error', reject);
              tlsServer.listen(0, resolvePromise); // dual-stack: `localhost` may resolve ::1 first
            });
            const tlsBase = `https://127.0.0.1:${tlsServer.address().port}`;
            let tlsLib = null;
            rmSync(httpOut, { force: true });
            for (const candidate of libCandidates) {
              const probe = await spawnAsync(vm, ['run', httpcheckLbc, '--', `${tlsBase}/hello`, httpOut],
                work, { env: { ...process.env, L_TLS_LIB: candidate, SSL_CERT_FILE: caCrt } });
              if (probe.status !== 50 || !existsSync(httpOut)
                  || readFileSync(httpOut, 'utf8') !== 'hello') {
                console.log(`lpkg-local: TLS probe ${candidate}: status=${probe.status} err=${probe.stderr}`);
                continue;
              }
              const rejectProbe = await spawnAsync(vm,
                ['run', httpcheckLbc, '--', `${tlsBase}/hello`, httpOut], work,
                { env: { ...process.env, L_TLS_LIB: candidate, SSL_CERT_FILE: '/dev/null' } });
              if (rejectProbe.status === 49) {
                tlsLib = candidate;
                break;
              }
              console.log(`lpkg-local: TLS reject-probe ${candidate}: status=${rejectProbe.status}`);
            }
            if (!tlsLib) {
              console.log('lpkg-local: skipping TLS cases (no libssl candidate completed a verified handshake)');
            } else {
              console.log(`lpkg-local: TLS libssl: ${tlsLib}`);
              await httpcheck(`${tlsBase}/hello`, httpOut,
                { ...process.env, L_TLS_LIB: tlsLib, SSL_CERT_FILE: caCrt }, 50,
                'httpcheck https 200');
              assert.equal(readFileSync(httpOut, 'utf8'), 'hello');
              checks++;
              capturedSniServername = null;
              await httpcheck(`https://localhost:${tlsServer.address().port}/hello`, httpOut,
                { ...process.env, L_TLS_LIB: tlsLib, SSL_CERT_FILE: caCrt }, 50,
                'httpcheck https localhost 200');
              assert.equal(readFileSync(httpOut, 'utf8'), 'hello');
              checks++;
              assert.equal(capturedSniServername, 'localhost',
                'TLS SNI servername captured by server callback');
              checks++;
              await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
                { ...process.env, L_TLS_LIB: tlsLib, SSL_CERT_FILE: caCrt }, 49,
                'httpcheck tls handshake failure (plain http server)');
              await httpcheck(`${tlsBase}/hello`, httpOut,
                { ...process.env, L_TLS_LIB: tlsLib, SSL_CERT_FILE: '/dev/null' }, 49,
                'httpcheck tls verify failure');
              await httpcheck('https://[::1]/x', httpOut,
                { ...process.env, L_TLS_LIB: tlsLib }, 49,
                'httpcheck bracket https default port');
              await httpcheck('https://[::1]', httpOut,
                { ...process.env, L_TLS_LIB: tlsLib }, 49,
                'httpcheck bracket https bare');
              await httpcheck('https://127.0.0.1/hello', httpOut,
                { ...process.env, L_TLS_LIB: tlsLib, SSL_CERT_FILE: caCrt }, 49,
                'httpcheck https default port closed');
              {
                const fallbackEnv = { ...process.env, SSL_CERT_FILE: caCrt };
                delete fallbackEnv.L_TLS_LIB;
                fallbackEnv.LD_LIBRARY_PATH = dirname(tlsLib);
                await httpcheck(`${tlsBase}/hello`, httpOut, fallbackEnv, 50,
                  'httpcheck https via fallback libssl search');
              }
            }
          } finally {
            await new Promise(resolvePromise => tlsServer.close(() => resolvePromise()));
          }
        }
      }

      // (k) Stub libssl: NULL-session and read-failure arms, TLS cache.
      {
        const stubSrc = join(work, 'stubssl.c');
        const stubSo = join(work, 'stubssl.so');
        writeFileSync(stubSrc, `
#include <stdlib.h>
#include <string.h>
static int stub_mode(void) { const char *m = getenv("STUBSSL_MODE"); return m ? m[0] : 'x'; }
void *TLS_client_method(void) { static int x; return &x; }
void *SSL_CTX_new(void *m) { (void)m; return (void *)1; }
void *SSL_new(void *c) { (void)c; return stub_mode() == 'n' ? NULL : (void *)2; }
int SSL_set_fd(void *s, int fd) { (void)s; (void)fd; return 1; }
int SSL_set1_host(void *s, const char *h) { (void)s; (void)h; return 1; }
long SSL_ctrl(void *s, int cmd, long larg, void *parg) { (void)s; (void)cmd; (void)larg; (void)parg; return 1; }
void SSL_set_verify(void *c, int v, void *cb) { (void)c; (void)v; (void)cb; }
int SSL_CTX_set_default_verify_paths(void *c) { (void)c; return 1; }
int SSL_CTX_load_verify_locations(void *c, const char *f, const char *d) { (void)c; (void)f; (void)d; return 1; }
int SSL_connect(void *s) { return s ? 1 : 0; }
int SSL_read(void *s, void *b, int n) { (void)s; (void)b; (void)n; return -1; }
int SSL_write(void *s, const void *b, int n) { (void)s; (void)b; int mode = stub_mode(); if (mode == 'w') return -1; if (mode == 'p') return 1; return n; }
void SSL_free(void *s) { (void)s; }
void SSL_CTX_free(void *c) { (void)c; }
`);
        execFileSync('cc', ['-shared', '-fPIC', '-o', stubSo, stubSrc]);
        await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
          { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'n' }, 49,
          'httpcheck tls ssl_new failure (stub)');
        await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
          { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'x' }, 49,
          'httpcheck tls read failure (stub)');
        await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
          { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'w' }, 49,
          'httpcheck tls write failure (stub)');
        // One byte per SSL_write: the write loop iterates (sent<len) and
        // then the always-failing stub read ends the request with 49.
        await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
          { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'p' }, 49,
          'httpcheck tls partial write (stub)');
        // stdenv exports SSL_CERT_FILE in Nix sandboxes; delete it here so
        // the no-cert-file arm is taken in every environment.
        const stubNoCertEnv = { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'x' };
        delete stubNoCertEnv.SSL_CERT_FILE;
        await httpcheck(`https://127.0.0.1:${port}/hello`, httpOut,
          stubNoCertEnv, 49, 'httpcheck tls stub without SSL_CERT_FILE');
        const httpcheck2Lbc = join(root, 'build', 'httpcheck2.lbc');
        expect(spawnSync(vm, [
          'compile', join(root, 'tests', 'httpcheck2.l'),
          '--manifest', join(root, 'tests', 'hostcall-package.json'),
          '-o', httpcheck2Lbc,
        ], { cwd: root, encoding: 'utf8' }), 0, 'compile httpcheck2.l');
        const twice = await spawnAsync(vm,
          ['run', httpcheck2Lbc, '--', `https://127.0.0.1:${port}/hello`, httpOut], work,
          { env: { ...process.env, L_TLS_LIB: stubSo, STUBSSL_MODE: 'x' } });
        assert.equal(twice.status, 49, `httpcheck2 tls cached load\n${twice.stderr}`);
        checks++;
      }
    } finally {
      await stopServer();
    }
  }

  // Git dependencies (std.git hosts): a fake `git` on PATH stands in
  // for the transport. The C host keeps FAKEGIT_* env vars, so the
  // harness controls fetch failures, wrong pins, sleeps and the
  // ls-tree listing; checkout-index copies the fixture tree.
  {
    const gitUrl = 'https://example.com/glib.git';
    const gitRev = 'a'.repeat(40);
    const glibManifest =
      '{\n  version = 1;\n  name = "glib";\n  prefix = "glib";\n' +
      '  pkg_version = "1.2.0";\n  source = "src";\n  dependencies = [];\n}\n';
    const glibLib = 'module glib.lib;\npub int answer() { return 42; }\n';
    const fixtureRepo = join(work, 'glib-fixture');
    write(fixtureRepo, 'lpkg.l', glibManifest);
    write(fixtureRepo, 'src/lib.l', glibLib);
    const lsTreeEntry = (path, content) => Buffer.from(
      `100644 blob ${'0'.repeat(40)} ${Buffer.byteLength(content)}\t${path}\0`);
    const lstreePath = join(work, 'glib-lstree');
    writeFileSync(lstreePath, Buffer.concat([
      lsTreeEntry('lpkg.l', glibManifest),
      lsTreeEntry('src/lib.l', glibLib),
    ]));
    const fakebin = join(work, 'fakebin');
    mkdirSync(fakebin, { recursive: true });
    const fakeGit = join(fakebin, 'git');
    writeFileSync(fakeGit, `#!/bin/sh
dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    *) break ;;
  esac
done
cmd="$1"; shift
case "$cmd" in
  init)
    if [ "$FAKEGIT_FAIL_INIT" = "1" ]; then exit 3; fi
    has_bare=0
    for a in "$@"; do if [ "$a" = "--bare" ]; then has_bare=1; fi; done
    if [ "$has_bare" = "0" ] && [ "$FAKEGIT_FAIL_MAT_INIT" = "1" ]; then exit 3; fi
    last=""
    for a in "$@"; do last="$a"; done
    mkdir -p "$last"
    ;;
  fetch)
    if [ -n "$FAKEGIT_SLEEP" ]; then sleep "$FAKEGIT_SLEEP"; fi
    if [ "$FAKEGIT_FAIL_FETCH" = "1" ]; then exit 128; fi
    if [ "$FAKEGIT_KILL" = "1" ]; then kill -SEGV $$; fi
    if [ "$GIT_ALLOW_PROTOCOL" = "file" ] && [ "$FAKEGIT_FAIL_MAT_FETCH" = "1" ]; then exit 3; fi
    last=""
    for a in "$@"; do last="$a"; done
    rev="\${last%%:*}"
    printf %s "$rev" > "$dir/.fake-rev"
    ;;
  rev-parse)
    if [ "$FAKEGIT_REVPARSE_FAIL" = "1" ]; then
      exit 3
    elif [ "$FAKEGIT_REVPARSE_NONL" = "1" ]; then
      cat "$dir/.fake-rev"; printf 'x'
    elif [ "$FAKEGIT_REVPARSE_SHORT" = "1" ]; then
      printf 'abc\n'
    elif [ "$FAKEGIT_WRONGREV" = "1" ]; then
      printf '0000000000000000000000000000000000000000\\n'
    else
      cat "$dir/.fake-rev"; printf '\\n'
    fi
    ;;
  ls-tree)
    cat "$FAKEGIT_LSTREE"
    ;;
  read-tree)
    if [ "$FAKEGIT_FAIL_READTREE" = "1" ]; then exit 3; fi
    exit 0
    ;;
  checkout-index)
    if [ "$FAKEGIT_FAIL_CHECKOUT" = "1" ]; then exit 3; fi
    (cd "$dir" && cp -r "$FAKEGIT_SRC/." ./)
    ;;
  *)
    echo "fake git: unknown command" >&2; exit 129 ;;
esac
exit 0
`);
    chmodSync(fakeGit, 0o755);
    const gitGlobalCache = join(work, 'git-global-cache');
    mkdirSync(gitGlobalCache, { recursive: true });
    const gitEnvBase = {
      ...process.env,
      PATH: `${fakebin}:${process.env.PATH}`,
      FAKEGIT_SRC: fixtureRepo,
      FAKEGIT_LSTREE: lstreePath,
      L_CACHE_DIR: gitGlobalCache,
    };
    function localGit(args, cwd, expected, label, envObj) {
      const started = Date.now();
      const result = spawn(vm, ['run', localLbc, '--', ...args], cwd, { env: envObj });
      result.elapsedMs = Date.now() - started;
      expect(result, expected, label);
      return result;
    }
    const gitKey = crypto.createHash('sha256').update(gitUrl).update('\0')
      .update(gitRev).digest('hex');
    const gitDepManifest = (depExtra = '') =>
      '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
      `  dependencies = [{ git = "${gitUrl}"; rev = "${gitRev}";${depExtra} }];\n}\n`;
    const gitMain = 'module app.main;\nimport glib.lib as glib;\nint main() { return glib::answer(); }\n';
    const expectedSourceHash = files => {
      const hash = crypto.createHash('sha256');
      hash.update(Buffer.from('lpkg-source-hash-v1\0', 'utf8'));
      for (const file of files.slice().sort((a, b) => (a.path < b.path ? -1 : 1))) {
        const rel = Buffer.from(file.path, 'utf8');
        const content = Buffer.from(file.content, 'utf8');
        const relLen = Buffer.alloc(4); relLen.writeUInt32BE(rel.length);
        const contentLen = Buffer.alloc(4); contentLen.writeUInt32BE(content.length);
        hash.update(relLen); hash.update(contentLen); hash.update(rel); hash.update(content);
      }
      return hash.digest('hex');
    };

    // (a) Git dep happy path: fetch/materialize via fake git, run,
    // lock origin git/rev/path and the harness-computed source hash.
    const gitHappyApp = join(work, 'git-happy', 'app');
    write(gitHappyApp, 'lpkg.l', gitDepManifest());
    write(gitHappyApp, 'src/main.l', gitMain);
    localGit(['install'], gitHappyApp, 0, 'git dep install', gitEnvBase);
    expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], gitHappyApp),
      42, 'git app run');
    assert.ok(existsSync(join(gitGlobalCache, gitKey, 'lpkg.l')),
      'global git cache entry missing');
    checks++;
    assert.ok(existsSync(join(gitHappyApp, '.lpkg', 'cache', gitKey, 'src', 'lib.l')),
      'local git cache entry missing');
    checks++;
    const gitLockText = readFileSync(join(gitHappyApp, 'lpkg.lock'), 'utf8');
    assert.match(gitLockText, new RegExp(`git = "${gitUrl.replaceAll('/', '\\/')}";`),
      'lock git origin url');
    checks++;
    assert.match(gitLockText, new RegExp(`rev = "${gitRev}";`), 'lock git origin rev');
    checks++;
    assert.match(gitLockText, /path = "\.";/, 'lock git origin path');
    checks++;
    const gitSha = lockSha256(gitLockText, 'git lock');
    assert.equal(gitSha, expectedSourceHash([{ path: 'lib.l', content: glibLib }]),
      'git lock sha256 differs from harness-computed source hash');
    checks++;
    const gitTree = localGit(['tree'], gitHappyApp, 0, 'local tree (git dep)', gitEnvBase);
    assert.equal(gitTree.stdout, `app\n  glib (git ${gitRev.slice(0, 7)})\n`, 'local tree (git dep) stdout');
    checks++;

    // (a2) Optional range on a git dep is checked against pkg_version.
    const gitRangeApp = join(work, 'git-range', 'app');
    write(gitRangeApp, 'lpkg.l', gitDepManifest(' range = "^2.0.0";'));
    write(gitRangeApp, 'src/main.l', gitMain);
    const rangeRes = localGit(['install'], gitRangeApp, 65, 'git dep range violated', gitEnvBase);
    assert.match(rangeRes.stderr, /does not satisfy range \^2\.0\.0/);
    checks++;

    // Parser guards: git dep without rev, and with a subdir path.
    const noRevApp = join(work, 'git-norev', 'app');
    write(noRevApp, 'lpkg.l',
      '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
      `  dependencies = [{ git = "${gitUrl}"; }];\n}\n`);
    write(noRevApp, 'src/main.l', 'module app.main;\n');
    const noRev = localGit(['install'], noRevApp, 65, 'git dep without rev', gitEnvBase);
    assert.match(noRev.stderr, /git dependency requires rev/);
    checks++;
    const subdirApp = join(work, 'git-subdir', 'app');
    write(subdirApp, 'lpkg.l', gitDepManifest(' path = "sub";'));
    write(subdirApp, 'src/main.l', 'module app.main;\n');
    const subdir = localGit(['install'], subdirApp, 65, 'git dep with subdir path', gitEnvBase);
    assert.match(subdir.stderr, /git subdir not supported/);
    checks++;

    // (b) Pin mismatch: rev-parse reports a different commit.
    const pinApp = join(work, 'git-pin', 'app');
    write(pinApp, 'lpkg.l', gitDepManifest());
    write(pinApp, 'src/main.l', gitMain);
    const pinCache = join(work, 'git-cache-pin');
    mkdirSync(pinCache, { recursive: true });
    const pinRes = localGit(['install'], pinApp, 65, 'git pin mismatch',
      { ...gitEnvBase, L_CACHE_DIR: pinCache, FAKEGIT_WRONGREV: '1' });
    assert.match(pinRes.stderr, /git fetch failed/);
    checks++;

    // (b2) Short rev-parse output: pin compare length arm.
    const shortCache = join(work, 'git-cache-short');
    mkdirSync(shortCache, { recursive: true });
    const shortRes = localGit(['install'], pinApp, 65, 'git short rev-parse',
      { ...gitEnvBase, L_CACHE_DIR: shortCache, FAKEGIT_REVPARSE_SHORT: '1' });
    assert.match(shortRes.stderr, /git fetch failed/);
    checks++;

    // (b2a) rev-parse exits nonzero: fetch fails.
    const revparseFailCache = join(work, 'git-cache-revparse-fail');
    mkdirSync(revparseFailCache, { recursive: true });
    const revparseFailRes = localGit(['install'], pinApp, 65, 'git rev-parse exits nonzero',
      { ...gitEnvBase, L_CACHE_DIR: revparseFailCache, FAKEGIT_REVPARSE_FAIL: '1' });
    assert.match(revparseFailRes.stderr, /git fetch failed/);
    checks++;

    // (b2b) rev-parse prints rev + 'x' (41 bytes, no trailing newline).
    const revparseNonlCache = join(work, 'git-cache-revparse-nonl');
    mkdirSync(revparseNonlCache, { recursive: true });
    const revparseNonlRes = localGit(['install'], pinApp, 65, 'git rev-parse without newline',
      { ...gitEnvBase, L_CACHE_DIR: revparseNonlCache, FAKEGIT_REVPARSE_NONL: '1' });
    assert.match(revparseNonlRes.stderr, /git fetch failed/);
    checks++;

    // (b3) Git URL without a path still fetches (fake transport).
    const noPathApp = join(work, 'git-nopath', 'app');
    write(noPathApp, 'lpkg.l',
      '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
      `  dependencies = [{ git = "https://example.com"; rev = "${gitRev}"; }];\n}\n`);
    write(noPathApp, 'src/main.l', gitMain);
    const noPathCache = join(work, 'git-cache-nopath');
    mkdirSync(noPathCache, { recursive: true });
    localGit(['install'], noPathApp, 0, 'git url without path',
      { ...gitEnvBase, L_CACHE_DIR: noPathCache });

    // (b4) Executable (100755) tree entry materializes fine.
    const execLstreePath = join(work, 'glib-lstree-exec');
    writeFileSync(execLstreePath, Buffer.concat([
      lsTreeEntry('lpkg.l', glibManifest),
      Buffer.from(`100755 blob ${'0'.repeat(40)} ${Buffer.byteLength(glibLib)}\tsrc/lib.l\0`),
    ]));
    const execApp = join(work, 'git-exec', 'app');
    write(execApp, 'lpkg.l', gitDepManifest());
    write(execApp, 'src/main.l', gitMain);
    const execCache = join(work, 'git-cache-exec');
    mkdirSync(execCache, { recursive: true });
    localGit(['install'], execApp, 0, 'git 100755 entry',
      { ...gitEnvBase, L_CACHE_DIR: execCache, FAKEGIT_LSTREE: execLstreePath });

    // (c) Malformed rev: rejected before any fetch (no bare dir).
    const badRevApp = join(work, 'git-badrev', 'app');
    write(badRevApp, 'lpkg.l',
      '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
      `  dependencies = [{ git = "${gitUrl}"; rev = "xyz"; }];\n}\n`);
    write(badRevApp, 'src/main.l', 'module app.main;\n');
    const badRevCache = join(work, 'git-cache-badrev');
    mkdirSync(badRevCache, { recursive: true });
    const badRev = localGit(['install'], badRevApp, 65, 'git dep with bad rev',
      { ...gitEnvBase, L_CACHE_DIR: badRevCache });
    assert.match(badRev.stderr, /rev/);
    checks++;
    assert.equal(existsSync(join(badRevCache, '.bare-tmp')), false,
      'bad rev must be rejected before fetch creates the bare dir');
    checks++;

    // (d) add --git URL --rev REV appends the record and installs.
    const addGitApp = join(work, 'git-add', 'app');
    write(addGitApp, 'lpkg.l', manifest('app', 'app', []));
    write(addGitApp, 'src/main.l', gitMain);
    const addCache = join(work, 'git-cache-add');
    mkdirSync(addCache, { recursive: true });
    const addEnv = { ...gitEnvBase, L_CACHE_DIR: addCache };
    const mixed = localGit(['add', 'glib', '--git', gitUrl, '--rev', gitRev],
      addGitApp, 64, 'add --git mixed with positional name', addEnv);
    assert.match(mixed.stderr, /usage/);
    checks++;
    localGit(['add', '--git', gitUrl, '--rev', gitRev], addGitApp, 0, 'add --git', addEnv);
    const addedGitText = readFileSync(join(addGitApp, 'lpkg.l'), 'utf8');
    assert.ok(addedGitText.includes(`git = "${gitUrl}"`),
      `add --git lpkg.l lacks git record:\n${addedGitText}`);
    checks++;
    assert.ok(addedGitText.includes(`rev = "${gitRev}"`),
      `add --git lpkg.l lacks rev record:\n${addedGitText}`);
    checks++;
    assert.ok(existsSync(join(addGitApp, '.lpkg', 'manifest.json')),
      'add --git manifest missing');
    checks++;
    assert.ok(existsSync(join(addGitApp, 'lpkg.lock')), 'add --git lock missing');
    checks++;
    expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], addGitApp),
      42, 'add --git app run');

    // (e) Offline git: warm global cache serves without fakebin on
    // PATH; a cold cache fails as not cached.
    rmSync(join(gitHappyApp, '.lpkg', 'cache'), { recursive: true, force: true });
    const offlineEnv = { ...process.env, L_CACHE_DIR: gitGlobalCache };
    localGit(['install', '--offline'], gitHappyApp, 0, 'offline git install (warm cache)',
      offlineEnv);
    expect(spawn(vm, ['run', 'src/main.l', '--manifest', '.lpkg/manifest.json'], gitHappyApp),
      42, 'offline git app run');
    rmSync(join(gitHappyApp, '.lpkg', 'cache'), { recursive: true, force: true });
    const coldGitCache = join(work, 'git-cache-cold');
    mkdirSync(coldGitCache, { recursive: true });
    const coldGit = localGit(['install', '--offline'], gitHappyApp, 65,
      'offline git install (cold cache)',
      { ...process.env, L_CACHE_DIR: coldGitCache });
    assert.match(coldGit.stderr, /not cached \(offline\)/);
    checks++;

    // (f) Fetch timeout: fake fetch sleeps past L_GIT_TIMEOUT_SEC.
    const timeoutApp = join(work, 'git-timeout', 'app');
    write(timeoutApp, 'lpkg.l', gitDepManifest());
    write(timeoutApp, 'src/main.l', gitMain);
    const timeoutCache = join(work, 'git-cache-timeout');
    mkdirSync(timeoutCache, { recursive: true });
    const timeoutRes = localGit(['install'], timeoutApp, 65, 'git fetch timeout',
      { ...gitEnvBase, L_CACHE_DIR: timeoutCache, FAKEGIT_SLEEP: '3', L_GIT_TIMEOUT_SEC: '1' });
    assert.match(timeoutRes.stderr, /git fetch failed/);
    checks++;
    assert.ok(timeoutRes.elapsedMs < 20_000,
      `git fetch timeout took ${timeoutRes.elapsedMs}ms`);
    checks++;

    // (g) Materialize validation: malformed ls-tree listings (each a
    // fresh app + fresh global cache, so the warm happy-path cache
    // cannot shortcut the fetch/materialize) must fail in
    // git_materialize with /git materialize failed/.
    const scrubFakeEnv = envObj => {
      delete envObj.FAKEGIT_KILL;
      delete envObj.FAKEGIT_SLEEP;
      delete envObj.FAKEGIT_FAIL_FETCH;
      delete envObj.FAKEGIT_FAIL_INIT;
      delete envObj.FAKEGIT_FAIL_READTREE;
      delete envObj.FAKEGIT_FAIL_CHECKOUT;
      delete envObj.FAKEGIT_WRONGREV;
      delete envObj.FAKEGIT_REVPARSE_FAIL;
      delete envObj.FAKEGIT_REVPARSE_NONL;
      delete envObj.FAKEGIT_FAIL_MAT_INIT;
      delete envObj.FAKEGIT_FAIL_MAT_FETCH;
      delete envObj.L_GIT_TIMEOUT_SEC;
      return envObj;
    };
    const makeExtraGitApp = (slug, manifestText = gitDepManifest()) => {
      const appDir = join(work, slug, 'app');
      write(appDir, 'lpkg.l', manifestText);
      write(appDir, 'src/main.l', gitMain);
      const cacheDir = join(work, `${slug}-cache`);
      mkdirSync(cacheDir, { recursive: true });
      return { appDir, cacheDir };
    };
    {
      const sha40 = '0'.repeat(40);
      const validLpkg = lsTreeEntry('lpkg.l', glibManifest);
      const validLib = lsTreeEntry('src/lib.l', glibLib);
      const rawEntry = (mode, type, sha, size, path) =>
        Buffer.from(`${mode} ${type} ${sha} ${size}\t${path}\0`);
      const totalTooBig = Buffer.concat(Array.from({ length: 70 }, (_, i) =>
        rawEntry('100644', 'blob', sha40, '60000', `f${i}.l`)));
      const tooMany = Buffer.concat([
        validLpkg,
        ...Array.from({ length: 1024 }, (_, i) =>
          rawEntry('100644', 'blob', sha40, '1', `f${i}.l`)),
      ]);
      const missingFinalNul = Buffer.concat([
        validLpkg,
        Buffer.from(`100644 blob ${sha40} ${Buffer.byteLength(glibLib)}\tsrc/lib.l`),
      ]);
      const lstreeVariants = [
        ['symlink', Buffer.concat([validLpkg, rawEntry('120000', 'blob', sha40, '4', 'lib.l')])],
        ['gitlink', Buffer.concat([validLpkg, rawEntry('160000', 'commit', sha40, '-', 'sub')])],
        ['tree-type', Buffer.concat([validLpkg, rawEntry('040000', 'tree', sha40, '-', 'src')])],
        ['size-dash', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '-', 'x.l')])],
        ['size-junk-suffix', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '12a', 'x.l')])],
        ['size-too-big', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '70000', 'x.l')])],
        ['total-too-big', totalTooBig],
        ['count-too-many', tooMany],
        ['no-lpkg', validLib],
        ['leading-slash', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', '/abs.l')])],
        ['dotdot', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', '../evil.l')])],
        ['empty-component', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', 'a//b.l')])],
        ['dot-component', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', 'a/./b.l')])],
        ['dotgit-component', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', '.git/config')])],
        ['backslash-path', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', 'a\\b.l')])],
        ['empty-path', Buffer.concat([validLpkg, rawEntry('100644', 'blob', sha40, '1', '')])],
        ['garbage-no-tab', Buffer.from('garbage\0')],
        ['sp3-missing', Buffer.from('100644 blob abc\tlpkg.l\0')],
        ['sp1-missing', Buffer.from('100644\tlpkg.l\0')],
        ['missing-final-nul', missingFinalNul],
        ['empty-tree', Buffer.alloc(0)],
      ];
      for (const [name, buf] of lstreeVariants) {
        const { appDir, cacheDir } = makeExtraGitApp(`git-mat-${name}`);
        const lstreeVariantPath = join(work, `glib-lstree-${name}`);
        writeFileSync(lstreeVariantPath, buf);
        const envObj = scrubFakeEnv({
          ...gitEnvBase, FAKEGIT_LSTREE: lstreeVariantPath, L_CACHE_DIR: cacheDir,
        });
        const res = localGit(['install'], appDir, 65, `git materialize ${name}`, envObj);
        assert.match(res.stderr, /git materialize failed/);
        checks++;
      }
    }

    // (h) URL/rev rejection arms (fresh app + fresh cache each).
    {
      const urlRevCases = [
        ['http-url', 'http://example.com/glib.git', gitRev, /git fetch failed/],
        ['credential-url', 'https://user@example.com/glib.git', gitRev, /git fetch failed/],
        ['localhost-url', 'https://localhost/glib.git', gitRev, /git fetch failed/],
        ['uppercase-rev', gitUrl, 'ABCDEF0123456789ABCDEF0123456789ABCDEF01',
          /invalid git rev/],
      ];
      for (const [name, url, rev, pattern] of urlRevCases) {
        const manifestText =
          '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
          `  dependencies = [{ git = "${url}"; rev = "${rev}"; }];\n}\n`;
        const { appDir, cacheDir } = makeExtraGitApp(`git-urlrev-${name}`, manifestText);
        const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
        const res = localGit(['install'], appDir, 65, `git url/rev ${name}`, envObj);
        assert.match(res.stderr, pattern);
        checks++;
      }
    }

    // (i) L_GIT_TIMEOUT_SEC parse fallbacks: junk, zero, and over-max
    // values all fall back to the default timeout, so the fast fake
    // fetch still succeeds (fresh cache forces a real fetch).
    for (const [name, value] of [
      ['abc', 'abc'], ['zero', '0'], ['huge', '99999'],
    ]) {
      const { appDir, cacheDir } = makeExtraGitApp(`git-timeout-env-${name}`);
      const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
      envObj.L_GIT_TIMEOUT_SEC = value;
      localGit(['install'], appDir, 0, `git timeout env ${value}`, envObj);
    }

    // (j) Killed git child: fake fetch segfaults itself before
    // writing the pin; the installer must fail fast with 65.
    {
      const { appDir, cacheDir } = makeExtraGitApp('git-kill');
      const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
      envObj.FAKEGIT_KILL = '1';
      const killRes = localGit(['install'], appDir, 65, 'git fetch killed child', envObj);
      assert.match(killRes.stderr, /git fetch failed/);
      checks++;
      assert.ok(killRes.elapsedMs < 20_000,
        `git fetch killed child took ${killRes.elapsedMs}ms`);
      checks++;
    }

    // (k) Child-env scrub arms.
    {
      // PATH unset: no PATH key at all in the spawn env. The child
      // env falls back to the default PATH, so the fakebin git is
      // unreachable and the (fast-failing) real git fetch also
      // fails; assert 65 only. L_GIT_TIMEOUT_SEC bounds that
      // real fetch so the case can never hang the suite.
      const noPath = makeExtraGitApp('git-nopath');
      const noPathEnv = scrubFakeEnv({
        FAKEGIT_SRC: fixtureRepo,
        FAKEGIT_LSTREE: lstreePath,
        L_CACHE_DIR: noPath.cacheDir,
      });
      noPathEnv.L_GIT_TIMEOUT_SEC = '5';
      localGit(['install'], noPath.appDir, 65, 'git dep with PATH unset', noPathEnv);

      // HOME unset: PATH still reaches fakebin, install succeeds.
      const noHome = makeExtraGitApp('git-nohome');
      const noHomeEnv = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: noHome.cacheDir });
      delete noHomeEnv.HOME;
      localGit(['install'], noHome.appDir, 0, 'git dep with HOME unset', noHomeEnv);

      // Overlong FAKEGIT_* name (>=64 chars total): skipped by the
      // child env scrub (name buffer), the rest of the install
      // succeeds.
      const longName = `FAKEGIT_${'x'.repeat(70)}`;
      const longVar = makeExtraGitApp('git-longvar');
      const longEnv = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: longVar.cacheDir });
      longEnv[longName] = '1';
      localGit(['install'], longVar.appDir, 0, 'git dep with overlong FAKEGIT_ var', longEnv);
    }

    // (l) Extra ls-tree parser/capture arms: malformed headers,
    // len-2 non-dotdot and plain-dir components (happy), the
    // >1024 count arm, and the >1MiB capture-overflow arm.
    {
      const sha40x = '0'.repeat(40);
      const validLpkgX = lsTreeEntry('lpkg.l', glibManifest);
      const rawX = (mode, type, sha, size, path) =>
        Buffer.from(`${mode} ${type} ${sha} ${size}\t${path}\0`);
      function lstreeInstall(name, buf, expected) {
        const { appDir, cacheDir } = makeExtraGitApp(`git-mat2-${name}`);
        const lstreePathX = join(work, `glib-lstree2-${name}`);
        writeFileSync(lstreePathX, buf);
        const envObj = scrubFakeEnv({
          ...gitEnvBase, FAKEGIT_LSTREE: lstreePathX, L_CACHE_DIR: cacheDir,
        });
        const res = localGit(['install'], appDir, expected, `git materialize2 ${name}`, envObj);
        if (expected === 65) {
          assert.match(res.stderr, /git materialize failed/);
          checks++;
        }
        return res;
      }
      // 1. sp2 missing: malformed first, then a valid lpkg.l line.
      lstreeInstall('sp2-missing', Buffer.concat([
        Buffer.from('100644 blob\tlpkg.l\0'),
        validLpkgX,
      ]), 65);
      // 2. Mode field is 3 chars, not 6.
      lstreeInstall('mode-length', Buffer.from(`644 blob ${sha40x} 10\tx.l\0`), 65);
      // 3. Type field is "blobx" (5 chars), not "blob".
      lstreeInstall('type-length', Buffer.from(`100644 blobx ${sha40x} 10\tx.l\0`), 65);
      // 4. Size starts with a letter.
      lstreeInstall('size-letter-start', Buffer.from(`100644 blob ${sha40x} x12\tx.l\0`), 65);
      // 5. Empty size: space then tab.
      lstreeInstall('empty-size', Buffer.from(`100644 blob ${sha40x} \tx.l\0`), 65);
      // 6. ".x" is a len-2 component that is not "..": happy (the
      // fake checkout only copies the fixture tree, extra listing
      // entries are ignored).
      lstreeInstall('dotfile-component', Buffer.concat([
        validLpkgX,
        rawX('100644', 'blob', sha40x, '1', '.x/y.l'),
      ]), 0);
      // 7. Plain "abcd" directory component: happy.
      lstreeInstall('abcd-dir', Buffer.concat([
        validLpkgX,
        rawX('100644', 'blob', sha40x, '1', 'abcd/y.l'),
      ]), 0);
      // 8. 2000 entries: count > 1024 arm (listing stays < 1MiB).
      lstreeInstall('count-2000', Buffer.concat([
        validLpkgX,
        ...Array.from({ length: 1999 }, (_, i) =>
          rawX('100644', 'blob', sha40x, '1', `f${String(i).padStart(4, '0')}.l`)),
      ]), 65);
      // 9. 20000 tiny entries (~1.3MiB): capture overflows at 1MiB
      // before the parser (and its count check) ever runs.
      lstreeInstall('capture-overflow', Buffer.concat(
        Array.from({ length: 20000 }, (_, i) =>
          rawX('100644', 'blob', sha40x, '1', `f${i}.l`)),
      ), 65);
      // 10. Type field length 4 but not "blob" ("tree"), entry first.
      lstreeInstall('type-not-blob', Buffer.concat([
        rawX('100644', 'tree', sha40x, '10', 'x.l'),
        validLpkgX,
      ]), 65);
      // 11. Size field "1 2": digit, space, digit.
      lstreeInstall('size-space', Buffer.concat([
        validLpkgX,
        rawX('100644', 'blob', sha40x, '1 2', 'x.l'),
      ]), 65);
      // 12. "ab" is a len-2 component that is not "..": happy.
      lstreeInstall('ab-dir', Buffer.concat([
        validLpkgX,
        rawX('100644', 'blob', sha40x, '1', 'ab/c.l'),
      ]), 0);
      // 13. ".x" is a len-2 component that is not "..": happy.
      lstreeInstall('dot-x-dir', Buffer.concat([
        validLpkgX,
        rawX('100644', 'blob', sha40x, '1', '.x/y.l'),
      ]), 0);
    }

    // (m) Extra git URL rejection arms (fresh manifest each).
    {
      for (const [name, url] of [
        ['port-too-big', 'https://example.com:99999/x.git'],
        ['credential', 'https://user@example.com/x.git'],
        ['localhost', 'https://localhost/x.git'],
      ]) {
        const manifestText =
          '{\n  version = 1;\n  name = "app";\n  prefix = "app";\n  source = "src";\n' +
          `  dependencies = [{ git = "${url}"; rev = "${gitRev}"; }];\n}\n`;
        const { appDir, cacheDir } = makeExtraGitApp(`git-url2-${name}`, manifestText);
        const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
        const res = localGit(['install'], appDir, 65, `git url2 ${name}`, envObj);
        assert.match(res.stderr, /git fetch failed/);
        checks++;
      }
    }

    // (n) L_GIT_TIMEOUT_SEC parse fallbacks (happy fake fetch):
    // junk, zero, and over-max all fall back to the default.
    for (const [name, value] of [
      ['abc', 'abc'], ['zero', '0'], ['huge', '99999'],
    ]) {
      const { appDir, cacheDir } = makeExtraGitApp(`git-timeout2-${name}`);
      const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
      envObj.L_GIT_TIMEOUT_SEC = value;
      localGit(['install'], appDir, 0, `git timeout2 env ${value}`, envObj);
    }

    // (o) Child-env kept-count cap: 70 extra FAKEGIT_* vars beyond
    // the base SRC/LSTREE pair; the scrub keeps at most 64 and the
    // install still succeeds.
    {
      const { appDir, cacheDir } = makeExtraGitApp('git-manyenv');
      const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
      for (let i = 0; i < 70; i++) envObj[`FAKEGIT_X${i}`] = '1';
      localGit(['install'], appDir, 0, 'git dep with 70 FAKEGIT_X vars', envObj);
    }

    // (p) Subcommand failure arms: init fails inside git_fetch,
    // read-tree/checkout-index fail inside git_materialize.
    {
      for (const [name, varName, patternText] of [
        ['init', 'FAKEGIT_FAIL_INIT', 'git fetch failed'],
        ['read-tree', 'FAKEGIT_FAIL_READTREE', 'git materialize failed'],
        ['checkout-index', 'FAKEGIT_FAIL_CHECKOUT', 'git materialize failed'],
        ['mat-init', 'FAKEGIT_FAIL_MAT_INIT', 'git materialize failed'],
        ['mat-fetch', 'FAKEGIT_FAIL_MAT_FETCH', 'git materialize failed'],
      ]) {
        const { appDir, cacheDir } = makeExtraGitApp(`git-fail2-${name}`);
        const envObj = scrubFakeEnv({ ...gitEnvBase, L_CACHE_DIR: cacheDir });
        envObj[varName] = '1';
        const res = localGit(['install'], appDir, 65, `git fail ${name}`, envObj);
        assert.match(res.stderr, new RegExp(patternText));
        checks++;
      }
    }
  }

  console.log(`lpkg local: ${checks} checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
