import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const lockName = 'lpkg.lock';
const maxBytes = 4 * 1024 * 1024;
const maxPackages = 256;
const maxEdges = 1024;
const regenerate = 'run `lpkg lock` to regenerate it';
// Field order for v1 objects, independent of how their keys were inserted.
const fields = ['version', 'root', 'packages', 'name', 'prefix', 'source', 'origin',
  'git', 'rev', 'path', 'dependencies', 'package', 'sha256'];

function keys(value, ...expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function text(value) { return typeof value === 'string' && value.length > 0; }
function relativePath(value) {
  return text(value) && !value.startsWith('/') && !value.includes('\0');
}
function gitPin({ git, rev }) {
  return text(git) && typeof rev === 'string' && /^[a-f0-9]{40}$/.test(rev);
}

// Check the v1 shape and bounds. Leave graph semantics to the L resolver:
// lock fields are only compared, never used as paths or fetch arguments.
function validGraph(graph) {
  if (!keys(graph, 'version', 'root', 'packages') || graph.version !== 1 ||
      !text(graph.root) || !Array.isArray(graph.packages) ||
      !graph.packages.length || graph.packages.length > maxPackages) return false;
  let edges = 0;
  for (const [index, node] of graph.packages.entries()) {
    const nodeFields = ['name', 'prefix', 'source', 'origin', 'dependencies'];
    if (index !== 0) nodeFields.push('sha256');
    if (!keys(node, ...nodeFields) || !text(node.name) || !text(node.prefix) ||
        !relativePath(node.source) || !Array.isArray(node.dependencies)) return false;
    if (index !== 0 && (typeof node.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(node.sha256))) return false;
    const { origin } = node;
    if (index === 0) {
      if (node.name !== graph.root || !keys(origin, 'path') || origin.path !== '.') return false;
    } else if (!(keys(origin, 'path') || (keys(origin, 'git', 'rev', 'path') && gitPin(origin))) ||
        !relativePath(origin.path)) return false;
    edges += node.dependencies.length;
    if (edges > maxEdges) return false;
    for (const dep of node.dependencies) {
      if (!(keys(dep, 'path', 'package') && relativePath(dep.path)) &&
          !(keys(dep, 'git', 'rev', 'package') && gitPin(dep))) return false;
      if (!text(dep.package)) return false;
    }
  }
  return true;
}

function lockError(path, problem, action = regenerate) {
  throw new Error(`${lockName} ${problem} (${path}); ${action}`);
}

function nonregular(path) {
  lockError(path, 'must be a regular file, not a symlink', 'move it aside and run `lpkg lock`');
}

function lockStat(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) nonregular(path);
  return stat;
}

function missing(path, required) {
  if (required) lockError(path, 'is missing', 'run `lpkg lock` to create it');
  return null;
}

export function readLock(project, required) {
  const path = join(project, lockName);
  if (!lockStat(path)) return missing(path, required);
  let fd;
  try {
    // Do not follow a link or block on a FIFO swapped in after lstat.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return missing(path, required);
    if (error.code === 'ELOOP') nonregular(path);
    throw error;
  }
  let data;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) nonregular(path);
    if (stat.size > maxBytes) lockError(path, `exceeds ${maxBytes} bytes`);
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let size = 0;
    while (size <= maxBytes) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > maxBytes) lockError(path, `exceeds ${maxBytes} bytes`);
    data = buffer.subarray(0, size);
  } finally { closeSync(fd); }

  let graph;
  try {
    graph = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    lockError(path, 'is invalid: expected UTF-8 JSON');
  }
  if (!validGraph(graph)) lockError(path, 'is invalid: expected a version 1 package graph');
  return graph;
}

export function writeLock(project, graph) {
  const path = join(project, lockName);
  lockStat(path); // A regular file can be replaced even when its contents are invalid.
  if (!validGraph(graph)) lockError(path, 'cannot be written: expected a version 1 package graph',
    'resolve the package graph and try again');
  const data = `${JSON.stringify(graph, fields, 2)}\n`;
  if (Buffer.byteLength(data) > maxBytes) lockError(path, `would exceed ${maxBytes} bytes`,
    'reduce the package graph and run `lpkg lock` again');
  const staging = mkdtempSync(join(project, '.lpkg-lock-'));
  try {
    const temp = join(staging, lockName);
    writeFileSync(temp, data, { flag: 'wx' });
    lockStat(path);
    renameSync(temp, path);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

export function verifyLock(expected, actual) {
  if (isDeepStrictEqual(expected, actual)) return;
  let name = actual?.name ?? expected?.name;
  if (Array.isArray(expected?.packages) && Array.isArray(actual?.packages)) {
    for (let i = 0; i < Math.max(expected.packages.length, actual.packages.length); i++) {
      const before = expected.packages[i];
      const after = actual.packages[i];
      if (isDeepStrictEqual(before, after)) continue;
      name = after?.name ?? before?.name;
      break;
    }
  }
  staleLock(name);
}

export function staleLock(name) {
  const affected = typeof name === 'string' ? ` (package ${JSON.stringify(name)})` : '';
  throw new Error(`${lockName} is out of date${affected}; run \`lpkg lock\``);
}
