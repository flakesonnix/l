import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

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
function config(packagePath) { return join(packagePath, 'lpkg.json'); }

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
  assert.match(cli(['check'], 65).stderr.toString(), /no lpkg\.json/);
  assert.match(cli(['check', '--lib'], 64).stderr.toString(), /Usage:/);
  cli(['check'], 0, join(app, 'src'));
  assert.equal(existsSync(join(app, 'target')), false);

  cli(['add', '../util-name'], 0, bridge);
  cli(['add', '../../bridge'], 0, join(app, 'src'));
  assert.deepEqual(JSON.parse(readFileSync(config(app))).dependencies, ['../bridge']);
  cli(['add', join(root, 'stdlib/stage1')], 0, app);
  assert.equal(JSON.parse(readFileSync(config(app))).dependencies[1], relative(app, join(root, 'stdlib/stage1')));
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
  const other = JSON.parse(readFileSync(duplicate));
  writeFileSync(duplicate, JSON.stringify({ ...other, name: 'bridge' }));
  assert.match(cli(['add', '../impersonator'], 65, app).stderr.toString(), /duplicate package name/);
  writeFileSync(duplicate, JSON.stringify({ ...other, prefix: 'bridge' }));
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

  console.log(`lpkg: ${commands} CLI, resolver, compiler and VM checks passed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
