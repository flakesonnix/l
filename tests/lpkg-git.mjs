import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { formatData, parseData } from '../bootstrap/lpkg/data.mjs';

const lpkg = resolve(process.argv[2]);
const work = mkdtempSync(resolve(dirname(lpkg), 'lpkg-git.'));
const origin = 'https://packages.example.org';
const repositories = {};
const log = join(work, 'fetch.log');
let checks = 0;

function run(bin, args, cwd, status, env = process.env) {
  const result = spawnSync(bin, args, { cwd, env, timeout: 30_000, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}`);
  return result;
}
function git(cwd, ...args) {
  return run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], cwd, 0).stdout.trim();
}
function write(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
function commit(dir) {
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture');
  return git(dir, 'rev-parse', 'HEAD');
}
function packageData(name, dependencies = []) {
  return formatData({ version: 1, name, prefix: name, source: 'src', dependencies });
}
function repository(name, files) {
  const dir = join(work, name);
  mkdirSync(dir);
  git(dir, 'init', '--quiet', '--template=', '--object-format=sha1');
  for (const [path, content] of Object.entries(files)) write(dir, path, content);
  repositories[`/${name}.git`] = dir;
  return { git: `${origin}/${name}.git`, rev: commit(dir) };
}
function fetches() {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

try {
  const leaf = repository('leaf', {
    'lpkg.l': packageData('leaf'),
    'src/lib.l': 'module leaf.lib; pub let value = fn(): int => 42;\n',
  });
  // The public repository has moved on. A full revision pin still selects the old code.
  const leafDirectory = repositories['/leaf.git'];
  write(leafDirectory, 'src/lib.l', 'module leaf.lib; pub let value = fn(): int => 99;\n');
  assert.notEqual(commit(leafDirectory), leaf.rev);

  const bridge = repository('bridge', {
    'lpkg.l': packageData('bridge', [leaf, './helper']),
    'src/lib.l': 'module bridge.lib; import leaf.lib as leaf; import helper.lib as h; pub let value = fn(): int => leaf::value() + h::value();\n',
    'helper/lpkg.l': packageData('helper'),
    'helper/src/lib.l': 'module helper.lib; pub let value = fn(): int => 1;\n',
    'unrelated.txt': 'Not a source file\n',
  });
  const escape = repository('escape', {
    'lpkg.l': packageData('escape', ['..']),
    'src/lib.l': 'module escape.lib;\n',
  });
  let link = repository('link', {
    'lpkg.l': packageData('link'),
    'src/real.l': 'module link.real;\n',
  });
  symlinkSync('real.l', join(repositories['/link.git'], 'src/lib.l'));
  link = { ...link, rev: commit(repositories['/link.git']) };

  const bin = join(work, 'bin');
  mkdirSync(bin);
  // Test without Internet or a Git service: assert the HTTPS-only invocation,
  // then substitute the local transport for that command, keeping Git's real
  // fetch, object verification and extraction in the loop.
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const args = process.argv.slice(2);
const env = { ...process.env, PATH: process.env.LPKG_TEST_PATH };
assert.equal(env.GIT_ALLOW_PROTOCOL, 'https');
assert.equal(env.GIT_TERMINAL_PROMPT, '0');
const fetch = args.indexOf('fetch');
if (fetch !== -1) {
  const at = args.indexOf('--', fetch) + 1;
  assert.ok(at > fetch);
  const url = new URL(args[at]);
  assert.equal(url.origin, ${JSON.stringify(origin)});
  assert.match(args[at + 1], /^[0-9a-f]{40}:refs\\/lpkg\\/pinned$/);
  const repo = ${JSON.stringify(repositories)}[url.pathname];
  assert.ok(repo, url.pathname);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify([args[at], args[at + 1].split(':')[0]]) + '\\n');
  assert.notEqual(env.LPKG_TEST_NO_FETCH, '1', 'unexpected Git fetch');
  args[at] = pathToFileURL(repo).href;
  env.GIT_ALLOW_PROTOCOL = 'file';
}
const call = spawnSync('git', args, { env, stdio: 'inherit' });
if (call.error) throw call.error;
process.exitCode = call.status ?? 1;
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LPKG_TEST_PATH: process.env.PATH };
  function cli(args, status = 0, cwd = app) {
    const result = run(process.execPath, [lpkg, ...args], cwd, status, env);
    checks++;
    return result;
  }

  const app = join(work, 'app');
  const clean = join(work, 'clean');
  cli(['new', 'app'], 0, work);
  const config = join(app, 'lpkg.l');
  const before = readFileSync(config);
  const add = dep => ['add', '--git', dep.git, '--rev', dep.rev];
  assert.match(cli(add({ ...bridge, git: 'http://example.org/repo' }), 65).stderr, /public HTTPS/);
  assert.match(cli(add({ ...bridge, git: 'https://user@example.org/repo' }), 65).stderr, /credentials/);
  const nonPublicHosts = [
    'https://localhost/repo.git',
    'https://sub.localhost/repo.git',
    'https://host.local/repo.git',
    'https://127.0.0.1/repo.git',
    'https://10.0.0.1/repo.git',
    'https://172.16.0.1/repo.git',
    'https://192.168.0.1/repo.git',
    'https://169.254.169.254/repo.git',
    'https://0.0.0.0/repo.git',
    'https://100.64.0.1/repo.git',
    'https://[::1]/repo.git',
    'https://[::]/repo.git',
    'https://[::ffff:7f00:1]/repo.git',
    'https://[fe80::1]/repo.git',
    'https://[fd00::1]/repo.git',
    'https://[2001:db8::1]/repo.git',
  ];
  for (const gitUrl of nonPublicHosts) {
    assert.match(cli(add({ ...bridge, git: gitUrl }), 65).stderr, /public HTTPS/);
  }
  assert.match(cli(add({ ...bridge, rev: 'main' }), 65).stderr, /full 40-digit/);
  assert.match(cli([...add(bridge), '--offline'], 65).stderr, /not cached/);
  assert.deepEqual(fetches(), []);
  assert.deepEqual(readFileSync(config), before);
  cli(add(bridge));
  assert.deepEqual(parseData(readFileSync(config)).dependencies, [bridge]);
  assert.deepEqual(fetches(), [[bridge.git, bridge.rev], [leaf.git, leaf.rev]]);

  write(app, 'src/main.l', 'module app.main; import bridge.lib as b; pub let main = fn(): int => b::value();\n');
  cli(['run', '--offline'], 43);
  cli(['fetch', '--offline']);
  assert.equal(fetches().length, 2);

  cli(['new', 'clean'], 0, work);
  write(clean, 'lpkg.l', readFileSync(config));
  write(clean, 'src/main.l', readFileSync(join(app, 'src/main.l')));
  assert.match(cli(['build', '--offline'], 65, clean).stderr, /not cached/);
  assert.equal(fetches().length, 2);
  cli(['run'], 43, clean);
  assert.deepEqual(fetches().slice(2), [[bridge.git, bridge.rev], [leaf.git, leaf.rev]]);
  cli(['fetch'], 0, clean);
  assert.equal(fetches().length, 4);

  const saved = readFileSync(config);
  assert.match(cli(add(escape), 65).stderr, /path dependency escapes its Git repository/);
  assert.match(cli(add(link), 65).stderr, /ordinary file: src\/lib\.l/);
  cli(add({ ...leaf, rev: 'f'.repeat(40) }), 65);
  assert.deepEqual(readFileSync(config), saved);

  // Commit a locked app, then reproduce its bytecode with the same toolchain
  // in a fresh checkout. Bridge brings in both a Git pin and an in-repo path.
  const repro = join(work, 'repro');
  const checkout = join(work, 'repro-checkout');
  cli(['new', 'repro'], 0, work);
  git(repro, 'init', '--quiet', '--template=', '--object-format=sha1');
  write(repro, 'lpkg.l', packageData('repro', [bridge]));
  write(repro, 'src/main.l', 'module repro.main; import bridge.lib as b; pub let main = fn(): int => b::value();\n');
  const pins = [[bridge.git, bridge.rev], [leaf.git, leaf.rev]];
  const beforeLock = fetches().length;
  cli(['lock'], 0, repro);
  assert.deepEqual(fetches().slice(beforeLock), pins);
  const lock = readFileSync(join(repro, 'lpkg.lock'));
  commit(repro);
  git(work, 'clone', '--quiet', '--no-local', repro, checkout);
  const checkoutLock = join(checkout, 'lpkg.lock');
  assert.deepEqual(readFileSync(checkoutLock), lock);
  assert.equal(existsSync(join(checkout, 'target')), false);

  const artifact = dir => join(dir, 'target/repro.lbc');
  const lockedOffline = ['--locked', '--offline'];
  assert.match(cli(['build', ...lockedOffline], 65, checkout).stderr, /not cached/);
  assert.deepEqual(fetches().slice(beforeLock), pins);
  cli(['fetch', '--locked'], 0, checkout);
  const prepared = fetches();
  assert.deepEqual(prepared.slice(beforeLock), [...pins, ...pins]);
  assert.equal(existsSync(artifact(checkout)), false);

  env.LPKG_TEST_NO_FETCH = '1';
  cli(['build', ...lockedOffline], 0, repro);
  cli(['build', ...lockedOffline], 0, checkout);
  assert.deepEqual(readFileSync(artifact(checkout)), readFileSync(artifact(repro)));
  cli(['run', ...lockedOffline], 43, checkout);
  assert.deepEqual(fetches(), prepared);

  // Matching Git pins are not enough if locked source verification fails.
  const graph = parseData(lock);
  const helper = graph.packages.find(pkg => pkg.name === 'helper');
  assert.match(helper?.sha256 ?? '', /^[0-9a-f]{64}$/);
  helper.sha256 = helper.sha256.replace(/^./, digit => digit === '0' ? '1' : '0');
  writeFileSync(checkoutLock, formatData(graph));
  assert.match(cli(['build', ...lockedOffline], 65, checkout).stderr, /lpkg\.lock is out of date/);
  writeFileSync(checkoutLock, lock);

  // An existing lock is enforced even without --locked or --offline.
  const bridgeDirectory = repositories['/bridge.git'];
  write(bridgeDirectory, 'unrelated.txt', 'A new revision\n');
  const movedBridge = { ...bridge, rev: commit(bridgeDirectory) };
  write(checkout, 'lpkg.l', packageData('repro', [movedBridge]));
  assert.match(cli(['build'], 65, checkout).stderr, /lpkg\.lock is out of date/);
  assert.deepEqual(fetches(), prepared);
  assert.deepEqual(readFileSync(checkoutLock), lock);
  console.log(`lpkg Git: ${checks} CLI checks passed (local transport, no Internet required)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
