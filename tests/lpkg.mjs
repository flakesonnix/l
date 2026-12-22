import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { formatData, parseData } from '../bootstrap/lpkg/data.mjs';

const lpkg = resolve(process.argv[2]);
const vm = resolve(process.argv[3]);
const root = resolve(import.meta.dirname, '..');
const resolver = resolve(root, 'build/lpkg.lbc');
const work = mkdtempSync(resolve(root, 'build/lpkg-test.'));
const projects = join(work, 'quoted "path" with café\n');
let commands = 0;

function command(exe, args, expected, options = {}) {
  const result = spawnSync(exe, args, { cwd: projects, timeout: 30_000, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${args.join(' ')}\n${result.stderr}`);
  commands++;
  return result;
}

function cli(args, expected = 0, cwd = projects, input) {
  return command(process.execPath, [lpkg, ...args], expected, { cwd, input });
}

function source(packagePath, module, body) {
  writeFileSync(join(packagePath, 'src', `${module}.l`), body);
}
function config(packagePath) { return join(packagePath, 'lpkg.l'); }

function snapshot(packages) {
  const u16 = n => Buffer.from([n & 255, n >> 8]);
  return Buffer.concat([u16(packages.length), ...packages.flatMap(({ name, prefix, path, edges }) => [
    ...[name, prefix, path].flatMap(value => [u16(Buffer.byteLength(value)), Buffer.from(value)]),
    u16(edges.length), ...edges.map(u16),
  ])]);
}
function graph(packages, status = 0) {
  return command(vm, ['run', resolver], status, {
    input: Buffer.isBuffer(packages) ? packages : snapshot(packages),
  });
}

function checkLManifest() {
  const tree = join(projects, 'l-manifest');
  mkdirSync(tree);
  cli(['new', 'app'], 0, tree);
  cli(['new', 'helper', '--lib'], 0, tree);
  const app = join(tree, 'app');
  const local = 'café "helper"\n';
  const helper = join(tree, local);
  renameSync(join(tree, 'helper'), helper);
  renameSync(join(helper, 'src/lib.l'), join(helper, 'lib.l'));
  const helperData = formatData({ ...parseData(readFileSync(config(helper))), source: '.' });
  writeFileSync(config(helper), helperData);
  source(app, 'main', 'module app.main; import helper.lib as h; pub let main = fn(): int => h::answer();\n');
  const configPath = config(app);
  const scaffold = readFileSync(configPath);
  assert.match(scaffold.toString(), /\n  name = "app";\n/);
  assert.equal(existsSync(join(app, 'lpkg.json')), false);
  writeFileSync(configPath, String.raw`{
    dependencies = [ "../caf\xc3\xa9 \"helper\"\n", ]; // L escapes and trailing comma
    /* fields may be reordered */
    source = "src"; prefix = "app"; name = "app"; version = 1;
  }`);
  cli(['lock'], 0, app);
  const lock = join(app, 'lpkg.lock');
  assert.equal(parseData(readFileSync(lock)).packages[1].origin.path, `../${local}`);
  cli(['run', '--locked'], 42, app);
  writeFileSync(config(helper), `// The manifest is data, not a module.\n${helperData}`);
  cli(['check', '--locked'], 0, app);

  for (const [invalid, diagnostic] of [
    ['{"version":1}', /expected a record field name/],
    ['{ version = 1; version = 1; }', /duplicate field 'version'/],
    ['{ version = 1 + 0; }', /expected ';'/],
    ['{ name = "\\xff"; }', /not valid UTF-8/],
    ['let value = {}; in value', /expected an L record/],
  ]) {
    writeFileSync(configPath, invalid);
    assert.match(cli(['check'], 65, app).stderr.toString(), diagnostic);
    assert.equal(readFileSync(configPath, 'utf8'), invalid);
  }
  renameSync(configPath, join(app, 'lpkg.json'));
  assert.match(cli(['check'], 65, app).stderr.toString(), /convert the legacy lpkg\.json/);

  cli(['new', 'evilpkg'], 0, tree);
  const evil = join(tree, 'evilpkg');
  writeFileSync(config(evil), '{ version = 1; name = "../evil"; prefix = "evilpkg"; source = "src"; dependencies = []; }');
  assert.match(cli(['build'], 65, evil).stderr.toString(), /invalid package name in [\s\S]*lpkg\.l: \.\.\/evil/);
  assert.equal(existsSync(join(work, 'evil.lbc')), false);
  assert.equal(existsSync(join(evil, 'evil.lbc')), false);
}

function checkLock() {
  const tree = join(projects, 'lock-tree');
  const app = join(tree, 'app');
  const bridge = join(tree, 'packages/z-bridge');
  const unused = join(tree, 'a-unused');
  const leaf = join(tree, 'leaf');
  const lock = join(app, 'lpkg.lock');
  const artifact = join(app, 'target/app.lbc');
  const manifest = (dir, data) => writeFileSync(config(dir), formatData(data));
  const verbs = ['fetch', 'check', 'build', 'run'];
  const lockFailure = args => {
    const result = cli(args, 65, app);
    const diagnostic = result.stderr.toString();
    assert.match(diagnostic, /lpkg\.lock/);
    assert.doesNotMatch(diagnostic, /module not found/);
    assert.equal(result.stdout.length, 0);
    return diagnostic;
  };
  const main = n => source(app, 'main', `module app.main;
import z_bridge.lib as bridge;
pub let main = fn(): int => bridge::answer() + ${n};
`);

  mkdirSync(join(tree, 'packages'), { recursive: true });
  cli(['new', 'app'], 0, tree);
  for (const dir of ['packages/z-bridge', 'a-unused', 'leaf']) cli(['new', dir, '--lib'], 0, tree);
  symlinkSync('packages/z-bridge', join(tree, 'bridge-alias'));
  const appConfig = parseData(readFileSync(config(app)));
  appConfig.dependencies = ['../bridge-alias', '.././a-unused'];
  manifest(app, appConfig);
  cli(['add', '../../leaf'], 0, bridge);
  source(bridge, 'lib', `module z_bridge.lib;
import leaf.lib as leaf;
pub let answer = fn(): int => leaf::answer();
`);

  // With the entry absent, a compiler invocation would fail for a different reason.
  rmSync(join(app, 'src/main.l'));
  for (const verb of verbs) lockFailure([verb, '--locked']);
  assert.equal(existsSync(join(app, 'target')), false);
  main(0);
  cli(['fetch'], 0, app);
  cli(['build'], 0, app);
  assert.equal(existsSync(lock), false);
  const initialArtifact = readFileSync(artifact);

  cli(['lock', '--offline'], 0, join(app, 'src'));
  const original = readFileSync(lock);
  const { packages, ...header } = parseData(original);
  assert.deepEqual(header, { version: 1, root: 'app' });
  assert.equal(Object.hasOwn(packages[0], 'sha256'), false);
  assert.deepEqual(packages.map(({ sha256, ...pkg }, index) => {
    if (index) assert.match(sha256, /^[0-9a-f]{64}$/);
    return pkg;
  }), [
    { name: 'app', prefix: 'app', source: 'src', origin: { path: '.' },
      dependencies: [{ path: '../bridge-alias', package: 'z-bridge' }, { path: '.././a-unused', package: 'a-unused' }] },
    { name: 'z-bridge', prefix: 'z_bridge', source: 'src', origin: { path: '../packages/z-bridge' },
      dependencies: [{ path: '../../leaf', package: 'leaf' }] },
    { name: 'a-unused', prefix: 'a_unused', source: 'src', origin: { path: '../a-unused' }, dependencies: [] },
    { name: 'leaf', prefix: 'leaf', source: 'src', origin: { path: '../leaf' }, dependencies: [] },
  ]);
  writeFileSync(join(unused, 'src/notes.txt'), 'not a module\n');
  writeFileSync(join(unused, 'src/not-a-module.l'), 'not an addressable module\n');
  cli(['lock'], 0, app);
  assert.deepEqual(readFileSync(lock), original);
  const treeText = cli(['tree'], 0, app).stdout.toString();
  assert.equal(treeText,
    'app\n  z-bridge (../packages/z-bridge)\n    leaf (../leaf)\n  a-unused (../a-unused)\n');
  assert.equal(cli(['tree', '--offline'], 0, app).stdout.toString(), treeText);
  assert.match(cli(['tree', '--bogus'], 64, app).stderr.toString(), /Usage:/);
  assert.deepEqual(readFileSync(lock), original);

  for (const verb of verbs) cli([verb, '--locked'], verb === 'run' ? 42 : 0, app);
  main(1);
  cli(['build'], 0, app); // Root sources are not pinned.
  command(vm, ['run', artifact], 43);
  const published = readFileSync(artifact);
  assert.notDeepEqual(published, initialArtifact);
  assert.deepEqual(readFileSync(lock), original);
  main(2); // Without lock verification, build/run would replace the published artifact.

  const stale = (verb = 'build') => {
    const diagnostic = lockFailure([verb]);
    assert.match(diagnostic, /lpkg\.lock is out of date/);
    assert.match(diagnostic, /\blpkg lock\b/);
    assert.deepEqual(readFileSync(lock), original);
    assert.deepEqual(readFileSync(artifact), published);
  };
  const leafSource = readFileSync(join(leaf, 'src/lib.l'));
  source(leaf, 'lib', 'module leaf.lib; pub let answer = fn(): int => 40;\n');
  for (const verb of verbs) stale(verb);
  rmSync(join(app, 'src/main.l'));
  stale();
  main(2);
  source(leaf, 'lib', leafSource);

  mkdirSync(join(unused, 'src/nested'));
  source(unused, 'nested/extra', 'module a_unused.nested.extra;\n');
  stale();
  rmSync(join(unused, 'src/nested/extra.l'));
  const unusedModule = join(unused, 'src/lib.l');
  const movedModule = join(unused, 'src/nested/lib.l');
  renameSync(unusedModule, movedModule); // Identical bytes at a different module path.
  stale();
  renameSync(movedModule, unusedModule);

  const unusedConfig = parseData(readFileSync(config(unused)));
  manifest(unused, { ...unusedConfig, name: 'renamed-unused' });
  stale();
  manifest(unused, unusedConfig);
  manifest(app, { ...appConfig, dependencies: appConfig.dependencies.toReversed() });
  stale();
  manifest(app, appConfig);

  cli(['add', '../leaf'], 0, app); // Adds a direct edge, not a new package.
  assert.deepEqual(parseData(readFileSync(config(app))).dependencies, [...appConfig.dependencies, '../leaf']);
  stale();
  cli(['lock'], 0, app);
  const updated = readFileSync(lock);
  assert.deepEqual(parseData(updated), {
    ...header,
    packages: [
      { ...packages[0], dependencies: [...packages[0].dependencies, { path: '../leaf', package: 'leaf' }] },
      ...packages.slice(1),
    ],
  });
  cli(['run', '--locked'], 44, app);
  assert.deepEqual(readFileSync(lock), updated);
  // Diamond: leaf appears under z-bridge and again as a direct dependency.
  assert.equal(cli(['tree', '--offline'], 0, app).stdout.toString(),
    'app\n  z-bridge (../packages/z-bridge)\n    leaf (../leaf)\n  a-unused (../a-unused)\n  leaf (../leaf)\n');
  assert.deepEqual(readFileSync(lock), updated);
  const recoveredArtifact = readFileSync(artifact);

  // These are also provisional expressions, but lpkg treats them as data.
  const expression = join(work, 'data-expression.lbc');
  command(vm, ['compile', join(root, 'bootstrap/stage1/provisional/expression_main.l'),
    '--manifest', join(root, 'bootstrap/stage1/package.json'), '-o', expression], 0);
  command(vm, ['run', expression], 0, { input: readFileSync(config(app)) });
  command(vm, ['run', expression], 0, { input: updated });
  const graph = parseData(updated);
  writeFileSync(lock, `// Field order does not change graph identity.\n${formatData({
    root: graph.root, packages: graph.packages, version: graph.version,
  })}`);
  cli(['check', '--locked'], 0, app);

  rmSync(join(app, 'src/main.l'));
  const malformed = Buffer.from(JSON.stringify(graph)); // No legacy JSON lock fallback.
  writeFileSync(lock, malformed);
  lockFailure(['build']);
  assert.deepEqual(readFileSync(lock), malformed);
  assert.deepEqual(readFileSync(artifact), recoveredArtifact);
  cli(['lock'], 0, app);
  assert.deepEqual(readFileSync(lock), updated);
  rmSync(lock);
  const backingLock = join(tree, 'lpkg.lock');
  writeFileSync(backingLock, updated);
  symlinkSync(backingLock, lock);
  lockFailure(['build', '--locked']);
  assert.equal(lstatSync(lock).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(backingLock), updated);
  assert.deepEqual(readFileSync(artifact), recoveredArtifact);
}

try {
  mkdirSync(projects);
  const app = join(projects, 'demo');
  const bridge = join(projects, 'bridge');
  const utility = join(projects, 'util-name');
  cli(['new', 'demo']);
  cli(['new', 'bridge', '--lib']);
  cli(['new', 'util-name', '--lib']);
  cli(['new', 'if']);
  cli(['check'], 0, join(projects, 'if'));
  const fresh = readFileSync(config(app));
  assert.match(cli(['new', 'demo'], 65).stderr.toString(), /EEXIST/);
  assert.deepEqual(readFileSync(config(app)), fresh);
  assert.match(cli(['check'], 65).stderr.toString(), /no lpkg\.l\b/);
  assert.match(cli(['check', '--lib'], 64).stderr.toString(), /Usage:/);
  cli(['check'], 0, join(app, 'src'));
  assert.equal(existsSync(join(app, 'target')), false);

  cli(['add', '../util-name'], 0, bridge);
  cli(['add', '../../bridge'], 0, join(app, 'src'));
  assert.deepEqual(parseData(readFileSync(config(app))).dependencies, ['../bridge']);
  cli(['add', join(root, 'stdlib/stage1')], 0, app);
  assert.equal(parseData(readFileSync(config(app))).dependencies[1], relative(app, join(root, 'stdlib/stage1')));
  source(bridge, 'lib', `module bridge.lib;
import util_name.lib as util;
pub let answer = fn(): int => util::answer();
`);
  source(app, 'main', `module demo.main;
import bridge.lib as bridge;
import std.io as io;
pub let main = fn(): int => do {
    var octet = io::read_byte();
    if (octet >= 0) io::write_byte(byte(octet));
    return bridge::answer();
};
`);
  cli(['check'], 0, app);
  assert.equal(existsSync(join(app, 'target')), false);
  const artifact = join(app, 'target/demo.lbc');
  assert.equal(cli(['build'], 0, app).stdout.toString(), `${artifact}\n`);
  const bytes = readFileSync(artifact);
  command(vm, ['check', artifact], 0);
  cli(['build'], 0, app);
  assert.deepEqual(readFileSync(artifact), bytes);
  const run = cli(['run'], 42, join(app, 'src'), Buffer.of(255));
  assert.deepEqual(run.stdout, Buffer.of(255));
  assert.equal(run.stderr.length, 0);
  source(app, 'alternate', 'module demo.alternate; pub let main = fn(): int => 7;\n');
  cli(['run', '--entry', 'demo.alternate'], 7, app);
  assert.match(cli(['check', '--entry', 'bridge.lib'], 65, app).stderr.toString(), /entry is not in the configured package/);

  source(app, 'main', 'module demo.main; import util_name.lib as util; pub let main = fn(): int => util::answer();\n');
  assert.match(cli(['check'], 65, app).stderr.toString(), /missing package dependency: demo -> util-name/);
  assert.notDeepEqual(readFileSync(artifact), bytes); // The prior alternate entry was published.
  const alternate = readFileSync(artifact);
  cli(['build'], 65, app);
  assert.deepEqual(readFileSync(artifact), alternate);
  cli(['add', '../util-name'], 0, app); // Diamond: one canonical package, two edges.
  cli(['run'], 42, app);

  symlinkSync(utility, join(projects, 'alias'));
  const before = readFileSync(config(app));
  assert.match(cli(['add', '../alias'], 65, app).stderr.toString(), /duplicate package dependency/);
  assert.deepEqual(readFileSync(config(app)), before);
  const leaf = readFileSync(config(utility));
  assert.match(cli(['add', '../demo'], 65, utility).stderr.toString(), /package dependency cycle/);
  assert.deepEqual(readFileSync(config(utility)), leaf);

  cli(['new', 'impersonator', '--lib']);
  const duplicate = config(join(projects, 'impersonator'));
  const other = parseData(readFileSync(duplicate));
  writeFileSync(duplicate, formatData({ ...other, name: 'bridge' }));
  assert.match(cli(['add', '../impersonator'], 65, app).stderr.toString(), /duplicate package name/);
  writeFileSync(duplicate, formatData({ ...other, prefix: 'bridge' }));
  assert.match(cli(['add', '../impersonator'], 65, app).stderr.toString(), /duplicate module prefix/);
  assert.deepEqual(readFileSync(config(app)), before);

  const chain = Array.from({ length: 256 }, (_, i) => ({
    name: `pkg-${i}`, prefix: `pkg.p${i}`, path: `/some/"path"/\\folder/\u001f${i}`, edges: i < 255 ? [i + 1] : [],
  }));
  const resolved = graph(chain);
  assert.deepEqual(JSON.parse(resolved.stdout), {
    version: 1,
    package: 'pkg-0',
    module_roots: chain.map(({ name, prefix, path }) => ({ package: name, prefix, path })),
    dependencies: chain.slice(1).map(({ name }, i) => ({ from: chain[i].name, to: name })),
  });
  chain.at(-1).edges.push(0);
  const cycle = graph(chain, 65);
  assert.equal(cycle.stdout.length, 0);
  assert.match(cycle.stderr.toString(), /package dependency cycle/);
  assert.match(graph(snapshot(chain).subarray(0, -1), 65).stderr.toString(), /invalid package dependency/);
  assert.match(graph([{ ...chain[0], edges: [1] }], 65).stderr.toString(), /invalid package dependency/);
  assert.match(graph([{ ...chain[0], prefix: 'pkg.', edges: [] }], 65).stderr.toString(), /invalid module prefix/);

  checkLManifest();
  checkLock();
  console.log(`lpkg: ${commands} CLI, resolver, compiler and VM checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
