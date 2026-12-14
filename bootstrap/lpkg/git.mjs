// Fetch pinned, public HTTPS Git dependencies without checking out or running repository hooks.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const maxFile = 65535;
const maxFiles = 1024;
const maxPayload = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function gitDependency(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      typeof value.git !== 'string' || typeof value.rev !== 'string' ||
      !/^[0-9a-f]{40}$/.test(value.rev) || !/^https:\/\//i.test(value.git) ||
      /[\x00-\x20\x7f?#]/.test(value.git)) {
    throw new Error('expected a public HTTPS Git URL and a full 40-digit lowercase commit ID');
  }
  const url = new URL(value.git);
  if (!url.hostname || url.username || url.password) {
    throw new Error('Git dependency URLs must not contain credentials');
  }
  return { git: url.href, rev: value.rev };
}

export function localDirectory(path) {
  try { mkdirSync(path); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`expected a real directory, not a symlink: ${path}`);
  return path;
}

export function within(root, path) {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

function git(cwd, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_ALLOW_PROTOCOL: 'https', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
  });
  const result = spawnSync('git', ['-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error?.code === 'ENOENT') throw new Error('Git dependencies require git on PATH');
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || 'Git command failed');
  return result.stdout;
}

function repoGit(repo, args, input) {
  return git(repo, ['--git-dir=.', ...args], input);
}

function checkPin(repo, dep) {
  const actual = repoGit(repo, ['rev-parse', '--verify', 'refs/lpkg/pinned^{commit}']).toString().trim();
  if (actual !== dep.rev) throw new Error(`Git dependency does not resolve to commit ${dep.rev}`);
}

function cacheRepo(project, workspace, key, dep, offline) {
  const target = localDirectory(join(project, 'target'));
  const cache = localDirectory(join(target, '.lpkg-git'));
  const repo = join(cache, key);
  if (!lstatSync(repo, { throwIfNoEntry: false })) {
    if (offline) throw new Error(`Git dependency is not cached (--offline): ${dep.git} at ${dep.rev}`);
    const staging = mkdtempSync(join(cache, '.fetch-'));
    try {
      git(workspace, ['init', '--bare', '--object-format=sha1', '--template=', '--quiet', staging]);
      repoGit(staging, ['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--depth=1', '--no-tags',
        '--no-auto-maintenance', '--no-recurse-submodules', '--',
        dep.git, `${dep.rev}:refs/lpkg/pinned`]);
      checkPin(staging, dep);
      try { renameSync(staging, repo); } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  if (!lstatSync(repo).isDirectory()) throw new Error(`not a Git cache directory: ${repo}`);
  checkPin(repo, dep);
  return repo;
}

function materialize(repo, revision, destination) {
  const files = [];
  let total = 0;
  const listing = repoGit(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', revision]);
  // Skip unrelated files; ordinary L sources and package descriptors are data,
  // not a Git checkout (no filters, links, submodules, or executable files).
  for (let start = 0; start < listing.length;) {
    const end = listing.indexOf(0, start);
    if (end === -1) throw new Error('incomplete Git tree listing');
    const record = listing.subarray(start, end);
    start = end + 1;
    const tab = record.indexOf(9);
    if (tab === -1) throw new Error('invalid Git tree entry');
    const rawPath = record.subarray(tab + 1);
    const leaf = rawPath.subarray(rawPath.lastIndexOf(47) + 1);
    if (!leaf.equals(Buffer.from('lpkg.json')) && !leaf.subarray(-2).equals(Buffer.from('.l'))) continue;
    const path = utf8.decode(rawPath);
    if (path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git' || part.includes('\\'))) {
      throw new Error('invalid path in Git package');
    }
    const match = /^100(?:644|755) blob ([0-9a-f]{40}) +([0-9]+)$/.exec(record.subarray(0, tab).toString());
    if (!match) throw new Error(`Git package entry must be an ordinary file: ${path}`);
    const [, id, bytes] = match;
    const size = Number(bytes);
    total += size;
    if (size > maxFile || total > maxPayload || files.length === maxFiles) {
      throw new Error('Git dependency exceeds package size limits');
    }
    files.push({ path, id, size });
  }
  if (!files.some(file => file.path === 'lpkg.json')) throw new Error('Git dependency has no lpkg.json at its root');

  const data = repoGit(repo, ['cat-file', '--batch'], files.map(file => `${file.id}\n`).join(''));
  mkdirSync(destination);
  let offset = 0;
  for (const { path, id, size } of files) {
    const header = Buffer.from(`${id} blob ${size}\n`);
    const begin = offset + header.length;
    const end = begin + size;
    if (!data.subarray(offset, begin).equals(header) || data[end] !== 10) {
      throw new Error('incomplete Git package data');
    }
    const file = join(destination, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data.subarray(begin, end), { flag: 'wx' });
    offset = end + 1;
  }
  if (offset !== data.length) throw new Error('unexpected extra Git package data');
}

export function gitSources(project, workspace, offline) {
  const sources = new Map();
  return requested => {
    const dep = gitDependency(requested);
    const key = createHash('sha256').update(dep.git).update('\0').update(dep.rev).digest('hex');
    if (!sources.has(key)) {
      const repo = cacheRepo(project, workspace, key, dep, offline);
      const checkout = join(workspace, key);
      materialize(repo, dep.rev, checkout);
      sources.set(key, checkout);
    }
    return sources.get(key);
  };
}
