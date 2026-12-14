#!/usr/bin/env node
// Host adapter: snapshot package files, run the L resolver, and launch the compiler/VM.
import { spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const vm = join(root, 'build/l');
const resolver = join(root, 'build/lpkg.lbc');
const compiler = join(root, 'bootstrap/stage1/compile_project.mjs');
const manifestName = 'lpkg.json';
const maxPackages = 256;
const maxEdges = 1024;
const maxText = 65535;
const reserved = new Set(('as auto bool break byte case const continue default do else enum extern false fn for ' +
  'if import in int let module namespace pub return static string struct switch then true type using var void while').split(' '));
const usage = `Usage: lpkg new DIRECTORY [--lib]
       lpkg add DIRECTORY
       lpkg check|build|run [--entry MODULE]

Dependencies are local packages. Run add, check, build or run from inside a package.`;

function fail(message) { throw new Error(message); }
function json(value) { return `${JSON.stringify(value, null, 2)}\n`; }
function localPath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && !isAbsolute(value);
}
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
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch (error) {
    fail(`invalid JSON in ${path}: ${error.message}`);
  }
  const keys = ['version', 'name', 'prefix', 'source', 'dependencies'];
  if (!manifest || typeof manifest !== 'object' || Object.keys(manifest).length !== keys.length ||
      !keys.every(key => Object.hasOwn(manifest, key)) || manifest.version !== 1 ||
      typeof manifest.name !== 'string' || typeof manifest.prefix !== 'string' ||
      !localPath(manifest.source) || !Array.isArray(manifest.dependencies) ||
      manifest.dependencies.length > maxEdges || !manifest.dependencies.every(localPath)) {
    fail(`expected a version 1 package manifest: ${path}`);
  }
  return manifest;
}

function currentPackage() {
  for (let dir = realpathSync(process.cwd());; dir = dirname(dir)) {
    if (lstatSync(join(dir, manifestName), { throwIfNoEntry: false })) return dir;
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
    if (exe === vm && result.error.code === 'ENOENT') fail('tools not built; run make lpkg');
    throw result.error;
  }
  if (result.signal) fail(`${basename(exe)} terminated by ${result.signal}`);
  return result;
}

// Assign an ID per canonical directory and snapshot its direct links. No package
// identity, graph, or module-prefix decisions are made by the filesystem adapter.
function snapshot(project, selection) {
  const queue = [project];
  const ids = new Map([[project, 0]]);
  const payload = [];
  let edgeCount = 0;
  let textBytes = 0;
  const u16 = value => {
    const data = Buffer.alloc(2);
    data.writeUInt16LE(value);
    return data;
  };
  for (const dir of queue) {
    const config = dir === project ? selection : readPackage(dir);
    const source = directory(resolve(dir, config.source));
    const suffix = relative(dir, source);
    if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) {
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
    for (const requested of config.dependencies) {
      const target = directory(resolve(dir, requested));
      if (!ids.has(target)) {
        if (queue.length === maxPackages) fail(`package snapshot exceeds ${maxPackages} packages`);
        ids.set(target, queue.length);
        queue.push(target);
      }
      payload.push(u16(ids.get(target)));
    }
  }
  return Buffer.concat([u16(queue.length), ...payload]);
}

function resolvePackages(project, config) {
  return launch(vm, ['run', resolver], {
    input: snapshot(project, config), stdio: ['pipe', 'pipe', 'inherit'],
  });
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
  writeFileSync(join(dir, manifestName), json(config), { flag: 'wx' });
  writeFileSync(join(dir, '.gitignore'), '/target/\n', { flag: 'wx' });
  const [module, body] = library
    ? ['lib', 'pub let answer = fn(): int => 42;']
    : ['main', 'pub let main = fn(): int => 0;'];
  writeFileSync(join(dir, 'src', `${module}.l`), `module ${prefix}.${module};\n\n${body}\n`, { flag: 'wx' });
  console.log(`Created ${name}`);
  return 0;
}

function add(project, config, requested) {
  const dependency = directory(resolve(requested));
  config.dependencies.push(relative(project, dependency) || '.');
  const data = json(config);
  if (Buffer.byteLength(data) > maxText) fail(`package manifest exceeds ${maxText} bytes`);
  const resolved = resolvePackages(project, config);
  if (resolved.status !== 0) return resolved.status;
  const manifest = join(project, manifestName);
  sandbox(join(project, '.lpkg-'), dir => {
    const file = join(dir, manifestName);
    writeFileSync(file, data, { mode: lstatSync(manifest).mode & 0o777 });
    renameSync(file, manifest);
  });
  console.log(`Added ${config.dependencies.at(-1)}`);
  return 0;
}

function build(project, config, command, entry) {
  const manifest = resolvePackages(project, config);
  if (manifest.status !== 0) return manifest.status;
  return sandbox(join(tmpdir(), 'lpkg-'), dir => {
    const manifestPath = join(dir, 'package.json');
    const artifact = join(dir, 'program.lbc');
    writeFileSync(manifestPath, manifest.stdout);
    const compiled = launch(process.execPath, [compiler, '--manifest', manifestPath, entry], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    if (compiled.status !== 0) return compiled.status;
    writeFileSync(artifact, compiled.stdout);
    const checked = launch(vm, ['check', artifact], { stdio: 'inherit' });
    if (checked.status !== 0 || command === 'check') return checked.status;
    const target = join(project, 'target');
    if (!lstatSync(target, { throwIfNoEntry: false })) mkdirSync(target);
    if (!lstatSync(target).isDirectory()) fail('target must be a directory, not a symlink');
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
  });
}

function main() {
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: {
      lib: { type: 'boolean' }, entry: { type: 'string' }, help: { type: 'boolean', short: 'h' },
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
  const valid = command === 'new'
    ? paths.length === 1 && values.entry === undefined
    : command === 'add'
      ? paths.length === 1 && values.entry === undefined && !values.lib
      : ['check', 'build', 'run'].includes(command) && paths.length === 0 && !values.lib;
  if (!valid) {
    console.error(usage);
    return 64;
  }
  if (command === 'new') return scaffold(paths[0], values.lib);
  const project = currentPackage();
  const config = readPackage(project);
  if (command === 'add') return add(project, config, paths[0]);
  return build(project, config, command, values.entry ?? `${config.prefix}.main`);
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`lpkg: ${error.message}`);
  process.exitCode = 65;
}
