// Filesystem adapter for project_main.l. All source parsing and language
// semantics stay in the L driver; this process handles paths and binary I/O.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const modulePath = /^[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*$/;
const packageName = /^[A-Za-z_][A-Za-z_0-9-]*$/;
const sourceLimit = 65535;
const isName = (value, pattern) => typeof value === 'string' && pattern.test(value);
const hasKeys = (value, ...keys) => value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function parseManifest(text) {
  const manifest = JSON.parse(text);
  // JSON.parse checks syntax but keeps only the last value for each key.
  // Scan the original strings and braces for duplicates within each object.
  const objects = [];
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '{') objects.push(new Set());
    else if (text[at] === '}') objects.pop();
    else if (text[at] === '"') {
      const start = at++;
      while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
      const end = at + 1;
      while (/\s/.test(text[at + 1] ?? '')) at++;
      if (text[at + 1] !== ':') continue;
      const key = JSON.parse(text.slice(start, end));
      const keys = objects.at(-1);
      if (keys.has(key)) throw new Error(`duplicate manifest key ${JSON.stringify(key)}`);
      keys.add(key);
    }
  }
  return manifest;
}

class CanonicalPathError extends Error {}

function canonicalPath(path) {
  try { return realpathSync.native(path); }
  catch { throw new CanonicalPathError(`cannot canonicalize path '${path}'`); }
}

function readManifest(file) {
  const canonical = canonicalPath(file);
  const directory = dirname(canonical);
  const manifest = parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(canonical)));
  if (!hasKeys(manifest, 'version', 'package', 'module_roots', 'dependencies') ||
      manifest.version !== 1 || !isName(manifest.package, packageName) ||
      !Array.isArray(manifest.module_roots) || !Array.isArray(manifest.dependencies) ||
      manifest.module_roots.length > 256 || manifest.dependencies.length > 1024) {
    throw new Error('expected a version 1 package manifest');
  }
  const roots = manifest.module_roots.map(root => {
    if (!hasKeys(root, 'package', 'prefix', 'path') || !isName(root.package, packageName) ||
        (root.prefix !== '' && !isName(root.prefix, modulePath)) ||
        typeof root.path !== 'string' || !root.path || root.path.includes('\0')) {
      throw new Error('invalid module root registration');
    }
    // Let realpath process symlinks before "..", as Stage 0 does.
    const path = canonicalPath(isAbsolute(root.path) ? root.path : `${directory}/${root.path}`);
    if (!statSync(path).isDirectory()) throw new Error(`module root is not a directory: ${path}`);
    return { ...root, path };
  });
  const packages = new Set(roots.map(root => root.package));
  const dependencies = new Set();
  for (const edge of manifest.dependencies) {
    if (!hasKeys(edge, 'from', 'to') || !packages.has(edge.from) || !packages.has(edge.to)) {
      throw new Error('invalid package dependency registration');
    }
    dependencies.add(`${edge.from}:${edge.to}`);
  }
  return { package: manifest.package, roots, dependencies };
}

function sourceProvider(manifest) {
  const ids = new Map();
  const modules = [];
  function register(name, importingPackage, entry = false) {
    if (!modulePath.test(name)) throw new Error(`invalid module path: ${name}`);
    const matches = manifest.roots.filter(({ prefix }) => !prefix || name === prefix || name.startsWith(`${prefix}.`));
    const length = Math.max(-1, ...matches.map(({ prefix }) => prefix.length));
    const candidates = matches.filter(({ prefix }) => prefix.length === length);
    if (candidates.length === 0) throw new Error(`module not found: ${name} (no registered root)`);
    if (candidates.length > 1) throw new Error(`ambiguous module resolution: ${name}`);
    const root = candidates[0];
    if (entry && root.package !== importingPackage) throw new Error('inaccessible module: entry is not in the configured package');
    if (root.package !== importingPackage && !manifest.dependencies.has(`${importingPackage}:${root.package}`)) {
      throw new Error(`missing package dependency: ${importingPackage} -> ${root.package}`);
    }
    if (ids.has(name)) return ids.get(name);
    const suffix = name.slice(length ? length + 1 : 0);
    if (!suffix) throw new Error(`module not found: ${name} (a root prefix has no index file)`);
    const file = resolve(root.path, `${suffix.replaceAll('.', '/')}.l`);
    let canonical;
    try {
      canonical = realpathSync(file);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error(`module not found: ${name} (${file})`);
      throw error;
    }
    if (file !== canonical) throw new Error(`module source is not at its canonical path: ${file}`);
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error(`module source is not a regular file: ${file}`);
    if (stat.size > sourceLimit) throw new Error(`module source exceeds ${sourceLimit} bytes: ${file}`);
    const source = readFileSync(file);
    if (source.length > sourceLimit) throw new Error(`module source exceeds ${sourceLimit} bytes: ${file}`);
    const id = modules.length;
    ids.set(name, id);
    modules.push({ name, file, source, package: root.package });
    return id;
  }
  function get(id) {
    if (!modules[id]) throw new Error(`invalid module ID from project driver: ${id}`);
    return modules[id];
  }
  return { register, get };
}

function transport(stream) {
  const iterator = stream[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0);
  async function read(size, allowEOF = false) {
    const parts = [];
    for (let length = 0; length < size;) {
      if (!chunk.length) {
        const next = await iterator.next();
        if (next.done) {
          if (allowEOF && length === 0) return null;
          throw new Error('truncated project driver message');
        }
        chunk = next.value;
      }
      const take = Math.min(chunk.length, size - length);
      parts.push(chunk.subarray(0, take));
      chunk = chunk.subarray(take);
      length += take;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
  }
  async function rest() {
    const parts = [chunk];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) parts.push(next.value);
    return Buffer.concat(parts);
  }
  return { read, rest };
}

function littleEndian(value) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
}

async function compile(vm, driver, sources) {
  const child = spawn(vm, ['run', driver], { stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close').catch(error => [null, null, error]);
  // A driver exit may close its input before the host's final write completes.
  child.stdin.on('error', () => {});
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(chunk));
  const { read, rest } = transport(child.stdout);
  const readNumber = async () => (await read(2)).readUInt16LE();
  const readPath = async () => (await read(await readNumber())).toString('utf8');
  let bytecode;
  let diagnostic;
  let detail;
  try {
    for (let tag = await read(1, true); tag; tag = await read(1, true)) {
      if (tag[0] === 0) {
        bytecode = await rest();
        break;
      } else if (tag[0] === 1) {
        const importer = sources.get(await readNumber());
        const target = await readPath();
        let id = 65535;
        try {
          id = sources.register(target, importer.package);
        } catch (error) {
          detail = error.message;
        }
        child.stdin.write(littleEndian(id));
      } else if (tag[0] === 2) {
        const { source } = sources.get(await readNumber());
        child.stdin.write(Buffer.concat([littleEndian(source.length), source]));
      } else if (tag[0] === 3) {
        const { name } = sources.get(await readNumber());
        const declaration = await readPath();
        if (declaration !== name) detail = `expected ${name}, found ${declaration}`;
        child.stdin.write(Buffer.from([declaration === name ? 1 : 0]));
      } else if (tag[0] === 4) {
        const count = await readNumber();
        const chain = [];
        for (let i = 0; i < count; i++) chain.push(sources.get(await readNumber()).name);
        detail = chain.join(' -> ');
      } else if (tag[0] === 5) {
        diagnostic = sources.get(await readNumber()).file;
      } else {
        throw new Error(`unknown message from project driver: ${tag[0]}`);
      }
    }
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    child.stdin.end();
  }
  const [status, signal, startupError] = await done;
  if (startupError) throw startupError;
  const message = Buffer.concat(stderr).toString().replace(/^compiler:/m, () => `${diagnostic ?? 'compiler'}:`);
  if (message) process.stderr.write(message);
  if (detail) process.stderr.write(`  ${detail}\n`);
  if (status !== 0) return status ?? (signal ? 70 : 65);
  if (!bytecode?.length) throw new Error('project driver did not emit bytecode');
  process.stdout.write(bytecode);
  return 0;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    manifest: { type: 'string' },
    vm: { type: 'string', default: resolve(import.meta.dirname, '../../build/l') },
    driver: { type: 'string', default: resolve(import.meta.dirname, '../../build/stage1-project-driver.lbc') },
  } });
  if (!values.manifest || positionals.length !== 1) {
    console.error('usage: node compile_project.mjs --manifest FILE [--vm FILE] [--driver FILE] ENTRY_MODULE');
    return 64;
  }
  const manifest = readManifest(values.manifest);
  const sources = sourceProvider(manifest);
  sources.register(positionals[0], manifest.package, true);
  return compile(resolve(values.vm), resolve(values.driver), sources);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`stage1 project: error: ${error.message}`);
  process.exitCode = error instanceof CanonicalPathError ? 74 : 65;
}
