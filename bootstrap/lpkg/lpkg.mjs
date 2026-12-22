#!/usr/bin/env node
// Host adapter: snapshot package files, run the L resolver, and launch the compiler/VM.
import { spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { formatData, parseData } from './data.mjs';
import { gitDependency, gitSources, localDirectory, within } from './git.mjs';
import { readLock, staleLock, verifyLock, writeLock } from './lock.mjs';
import { hashSources } from './source-hash.mjs';

const here = import.meta.dirname;
// The installed tree keeps its tools beside the adapter in libexec; a checkout
// keeps them in build/ and bootstrap/stage1/. The containing directory is the
// only signal, so no environment variables or cwd inspection are needed.
const installed = basename(dirname(here)) === 'libexec';
const root = resolve(here, '../..');
const vm = installed ? join(root, 'bin/l') : join(root, 'build/l');
const resolver = installed ? join(here, 'lpkg.lbc') : join(root, 'build/lpkg.lbc');
const driver = installed ? join(here, 'stage1-project-driver.lbc') : join(root, 'build/stage1-project-driver.lbc');
const compiler = installed ? join(here, 'compile_project.mjs') : join(root, 'bootstrap/stage1/compile_project.mjs');
const versionFile = join(here, 'VERSION');
const manifestName = 'lpkg.l';
const maxPackages = 256;
const maxEdges = 1024;
const maxText = 65535;
const reserved = new Set(('as auto bool break byte case const continue default do else enum extern false fn for ' +
  'if import in int let module namespace pub return static string struct switch then true type using var void while').split(' '));
const usage = `Usage: lpkg new DIRECTORY [--lib]
       lpkg add DIRECTORY [--offline]
       lpkg add --git HTTPS_URL --rev COMMIT [--offline]
       lpkg lock [--offline]
       lpkg tree [--offline]
       lpkg fetch [--locked] [--offline]
       lpkg check|build|run [--entry MODULE] [--locked] [--offline]

Run add, lock, tree, fetch, check, build or run from inside a package.`;

function fail(message) { throw new Error(message); }
function localPath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && !isAbsolute(value);
}
function relativePath(from, to) { return relative(from, to).split(sep).join('/') || '.'; }
function directory(path) {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) fail(`not a directory: ${path}`);
  return canonical;
}

function readPackage(dir) {
  const path = join(dir, manifestName);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maxText) fail(`expected a regular package manifest of at most ${maxText} bytes: ${path}`);
  const data = readFileSync(path);
  if (data.length > maxText) fail(`package manifest exceeds ${maxText} bytes: ${path}`);
  let manifest;
  try {
    manifest = parseData(data);
  } catch (error) {
    fail(`invalid L manifest ${path}: ${error.message}`);
  }
  const keys = ['version', 'name', 'prefix', 'source', 'dependencies'];
  if (!manifest || typeof manifest !== 'object' || Object.keys(manifest).length !== keys.length ||
      !keys.every(key => Object.hasOwn(manifest, key)) || manifest.version !== 1 ||
      typeof manifest.name !== 'string' || typeof manifest.prefix !== 'string' ||
      !localPath(manifest.source) || !Array.isArray(manifest.dependencies) ||
      manifest.dependencies.length > maxEdges) {
    fail(`expected a version 1 package manifest: ${path}`);
  }
  if (!/^[A-Za-z_][A-Za-z_0-9-]*$/.test(manifest.name)) {
    fail(`invalid package name in ${path}: ${manifest.name}`);
  }
  const dependencies = manifest.dependencies.map(dep => {
    if (localPath(dep)) return dep;
    return gitDependency(dep);
  });
  const { version, name, prefix, source } = manifest;
  return { version, name, prefix, source, dependencies };
}

function currentPackage() {
  for (let dir = realpathSync(process.cwd());; dir = dirname(dir)) {
    if (lstatSync(join(dir, manifestName), { throwIfNoEntry: false })) return dir;
    if (lstatSync(join(dir, 'lpkg.json'), { throwIfNoEntry: false })) {
      fail(`convert the legacy lpkg.json in ${dir} to ${manifestName}`);
    }
    if (dirname(dir) === dir) fail(`no ${manifestName} in this directory or its parents`);
  }
}

function sandbox(prefix, action) {
  const dir = mkdtempSync(prefix);
  try { return action(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function launch(exe, args, options) {
  const result = spawnSync(exe, args, { maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error) {
    if (exe === vm && result.error.code === 'ENOENT') {
      fail(installed ? 'bundled toolchain missing' : 'tools not built; run make lpkg');
    }
    throw result.error;
  }
  if (result.signal) fail(`${basename(exe)} terminated by ${result.signal}`);
  return result;
}

function sameRequests(edges, requests) {
  return edges.length === requests.length && edges.every((edge, i) => {
    const request = requests[i];
    return typeof request === 'string' ? edge.path === request
      : edge.git === request.git && edge.rev === request.rev;
  });
}

// Assign an ID per canonical directory and snapshot its direct links. The L
// resolver validates this graph before it can become a lock or compiler manifest.
function snapshot(project, selection, gitSource, recordLock, expected) {
  const queue = [{ dir: project, checkout: null, pin: null }];
  const ids = new Map([[project, 0]]);
  const packages = [];
  const payload = [];
  let edgeCount = 0;
  let textBytes = 0;
  const u16 = value => {
    const data = Buffer.alloc(2);
    data.writeUInt16LE(value);
    return data;
  };
  for (const [index, { dir, checkout, pin }] of queue.entries()) {
    const config = dir === project ? selection : readPackage(dir);
    const source = directory(resolve(dir, config.source));
    if (!within(dir, source)) {
      fail(`source directory must be inside its package: ${source}`);
    }
    for (const field of [config.name, config.prefix, source]) {
      const bytes = Buffer.from(field);
      textBytes += bytes.length;
      if (textBytes > maxText) fail(`package snapshot exceeds ${maxText} text bytes`);
      payload.push(u16(bytes.length), bytes);
    }
    edgeCount += config.dependencies.length;
    if (edgeCount > maxEdges) fail(`package snapshot exceeds ${maxEdges} dependencies`);
    payload.push(u16(config.dependencies.length));
    let node;
    if (recordLock) {
      const path = relativePath(checkout ?? project, dir);
      const origin = pin ? { ...pin, path } : { path };
      node = { name: config.name, prefix: config.prefix, source: relativePath(dir, source), origin, dependencies: [] };
      packages.push({ node, source, descriptor: source === dir ? manifestName : null });
      if (expected) {
        const locked = expected.packages[index];
        // A stale manifest must not cause a fetch of a new pin. Always source
        // dependencies from the manifest, not from data supplied by the lock.
        if (!locked || locked.name !== node.name || locked.prefix !== node.prefix ||
            locked.source !== node.source || !isDeepStrictEqual(locked.origin, origin) ||
            !sameRequests(locked.dependencies, config.dependencies)) staleLock(node.name);
      }
    }
    for (const requested of config.dependencies) {
      const remote = typeof requested !== 'string';
      let target;
      if (remote) {
        target = gitSource(requested);
      } else {
        const path = resolve(dir, requested);
        const inside = path => {
          if (checkout && !within(checkout, path)) fail(`path dependency escapes its Git repository: ${requested}`);
        };
        inside(path);
        target = directory(path);
        inside(target);
      }
      if (!ids.has(target)) {
        if (queue.length === maxPackages) fail(`package snapshot exceeds ${maxPackages} packages`);
        ids.set(target, queue.length);
        queue.push({ dir: target, checkout: remote ? target : checkout, pin: remote ? requested : pin });
      }
      const id = ids.get(target);
      payload.push(u16(id));
      if (node) node.dependencies.push({ ...(remote ? requested : { path: requested }), package: id });
    }
  }
  return { input: Buffer.concat([u16(queue.length), ...payload]), packages };
}

function resolvePackages(project, config, gitSource, { expected = null, createLock = false, captureGraph = false } = {}) {
  const { input, packages } = snapshot(project, config, gitSource, captureGraph || createLock || expected !== null, expected);
  const result = launch(vm, ['run', resolver], { input, stdio: ['pipe', 'pipe', 'inherit'] });
  if (result.status !== 0 || !packages.length) return result;

  const graph = { version: 1, root: config.name, packages: packages.map(({ node, source, descriptor }, index) => {
    for (const edge of node.dependencies) edge.package = packages[edge.package].node.name;
    if (index !== 0) node.sha256 = hashSources(source, descriptor);
    return node;
  }) };
  if (expected) verifyLock(expected, graph);
  if (createLock) writeLock(project, graph);
  return captureGraph ? { ...result, graph } : result;
}

// Print the resolved graph in declared dependency order. Diamond
// dependencies are printed once per edge.
function printTree(graph) {
  const byName = new Map(graph.packages.map(pkg => [pkg.name, pkg]));
  const rootPkg = byName.get(graph.root);
  if (!rootPkg) fail(`unknown root package: ${graph.root}`);
  const lines = [rootPkg.name];
  const visit = (name, depth) => {
    const pkg = byName.get(name);
    if (!pkg) fail(`unknown package dependency: ${name}`);
    const summary = pkg.origin.git ? `git ${pkg.origin.rev.slice(0, 7)}` : pkg.origin.path;
    lines.push(`${'  '.repeat(depth)}${pkg.name} (${summary})`);
    for (const dep of pkg.dependencies) visit(dep.package, depth + 1);
  };
  for (const dep of rootPkg.dependencies) visit(dep.package, 1);
  console.log(lines.join('\n'));
}

function scaffold(path, library) {
  const dir = resolve(path);
  const name = basename(dir);
  if (!/^[A-Za-z_][A-Za-z_0-9-]{0,127}$/.test(name)) {
    fail('directory name must be 1–128 ASCII letters, digits, underscores or hyphens, starting with a letter or underscore');
  }
  let prefix = name.replaceAll('-', '_');
  if (reserved.has(prefix)) prefix += '_';
  const config = { version: 1, name, prefix, source: 'src', dependencies: [] };
  mkdirSync(dir);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, manifestName), formatData(config), { flag: 'wx' });
  writeFileSync(join(dir, '.gitignore'), '/target/\n', { flag: 'wx' });
  const [module, body] = library
    ? ['lib', 'pub let answer = fn(): int => 42;']
    : ['main', 'pub let main = fn(): int => 0;'];
  writeFileSync(join(dir, 'src', `${module}.l`), `module ${prefix}.${module};\n\n${body}\n`, { flag: 'wx' });
  console.log(`Created ${name}`);
  return 0;
}

function add(project, config, requested, gitSource) {
  const dep = typeof requested === 'string' ? relative(project, directory(resolve(requested))) || '.' : requested;
  config.dependencies.push(dep);
  const data = formatData(config);
  if (Buffer.byteLength(data) > maxText) fail(`package manifest exceeds ${maxText} bytes`);
  const resolved = resolvePackages(project, config, gitSource);
  if (resolved.status !== 0) return resolved.status;
  const manifest = join(project, manifestName);
  sandbox(join(project, '.lpkg-'), dir => {
    const file = join(dir, manifestName);
    writeFileSync(file, data, { mode: lstatSync(manifest).mode & 0o777 });
    renameSync(file, manifest);
  });
  console.log(`Added ${typeof dep === 'string' ? dep : `${dep.git} at ${dep.rev}`}`);
  return 0;
}

function build(project, config, command, entry, workspace, manifest) {
  const manifestPath = join(workspace, 'package.json');
  const artifact = join(workspace, 'program.lbc');
  writeFileSync(manifestPath, manifest.stdout);
  const compiled = launch(process.execPath, [compiler, '--manifest', manifestPath, '--vm', vm, '--driver', driver, entry], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (compiled.status !== 0) return compiled.status;
  writeFileSync(artifact, compiled.stdout);
  const checked = launch(vm, ['check', artifact], { stdio: 'inherit' });
  if (checked.status !== 0 || command === 'check') return checked.status;
  const target = localDirectory(join(project, 'target'));
  const output = join(target, `${config.name}.lbc`);
  sandbox(join(target, '.lpkg-'), staging => {
    const file = join(staging, 'program.lbc');
    writeFileSync(file, compiled.stdout);
    renameSync(file, output);
  });
  if (command === 'build') {
    console.log(output);
    return 0;
  }
  return launch(vm, ['run', artifact], { stdio: 'inherit' }).status;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--version') {
    console.log(`lpkg ${readFileSync(versionFile, 'utf8').trim()}`);
    return 0;
  }
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: {
      lib: { type: 'boolean' }, entry: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      git: { type: 'string' }, rev: { type: 'string' }, offline: { type: 'boolean' }, locked: { type: 'boolean' },
    } });
  } catch (error) {
    console.error(`lpkg: ${error.message}\n${usage}`);
    return 64;
  }
  const { positionals: [command, ...paths], values } = args;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const gitOption = values.git !== undefined || values.rev !== undefined;
  const entryOption = values.entry !== undefined;
  let valid = false;
  if (command === 'new') valid = paths.length === 1 && !entryOption && !gitOption && !values.offline && !values.locked;
  if (command === 'add') valid = !entryOption && !values.lib && !values.locked &&
    (gitOption ? paths.length === 0 && Boolean(values.git && values.rev) : paths.length === 1);
  if (command === 'lock' || command === 'tree') valid = paths.length === 0 && !entryOption && !gitOption && !values.lib && !values.locked;
  if (command === 'fetch') valid = paths.length === 0 && !entryOption && !gitOption && !values.lib;
  if (['check', 'build', 'run'].includes(command)) valid = paths.length === 0 && !gitOption && !values.lib;
  if (!valid) {
    console.error(usage);
    return 64;
  }
  if (command === 'new') return scaffold(paths[0], values.lib);
  const project = currentPackage();
  const config = readPackage(project);
  const requested = gitOption ? gitDependency({ git: values.git, rev: values.rev }) : paths[0];
  return sandbox(join(tmpdir(), 'lpkg-'), workspace => {
    const gitSource = gitSources(project, workspace, values.offline);
    if (command === 'add') return add(project, config, requested, gitSource);
    const createLock = command === 'lock';
    const isTree = command === 'tree';
    const expected = createLock || isTree ? null : readLock(project, values.locked);
    const resolved = resolvePackages(project, config, gitSource, { expected, createLock, captureGraph: isTree });
    if (resolved.status !== 0 || command === 'fetch' || createLock) return resolved.status;
    if (isTree) {
      printTree(resolved.graph);
      return 0;
    }
    return build(project, config, command, values.entry ?? `${config.prefix}.main`, workspace, resolved);
  });
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`lpkg: ${error.message}`);
  process.exitCode = 65;
}
