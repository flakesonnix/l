// Fetch pinned, public HTTPS Git dependencies without checking out or running repository hooks.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const maxFile = 65535;
const maxFiles = 1024;
const maxPayload = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseIPv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part))) return null;
  const octets = parts.map(Number);
  return octets.some(octet => octet > 255) ? null : octets;
}

function isNonPublicIPv4([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return true; // unspecified, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // shared/CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // protocol assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // deprecated 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast and reserved (incl. broadcast)
  return false;
}

function parseIPv6(host) {
  let source = host;
  const embedded = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(source);
  if (embedded) {
    const octets = parseIPv4(embedded[2]);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    source = `${embedded[1]}${hi}:${lo}`;
  }
  const halves = source.split('::');
  if (halves.length > 2) return null;
  const parseHalf = text => (text ? text.split(':') : []);
  let groups;
  if (halves.length === 2) {
    const left = parseHalf(halves[0]);
    const right = parseHalf(halves[1]);
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = parseHalf(source);
    if (groups.length !== 8) return null;
  }
  if (groups.some(group => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

function inIPv6Prefix(address, prefix, bits) {
  const shift = BigInt(128 - bits);
  return address >> shift === prefix >> shift;
}

function ipv4FromLow(value) {
  return [Number((value >> 24n) & 0xffn), Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn), Number(value & 0xffn)];
}

function isNonPublicIPv6(address) {
  if (address === 0n || address === 1n) return true; // unspecified, loopback
  const low32 = address & 0xffffffffn;
  // IPv4-mapped and deprecated IPv4-compatible forms address the embedded IPv4 host.
  if ((address >> 32n) === 0xffffn || (address >> 32n) === 0n) return isNonPublicIPv4(ipv4FromLow(low32));
  if (inIPv6Prefix(address, 0x0064ff9bn << 96n, 96)) return isNonPublicIPv4(ipv4FromLow(low32)); // NAT64
  if (inIPv6Prefix(address, 0x0064ff9b0001n << 80n, 48)) return true; // local-use NAT64
  if (inIPv6Prefix(address, 0x2002n << 112n, 16)) { // 6to4 embeds an IPv4 address
    return isNonPublicIPv4(ipv4FromLow((address >> 80n) & 0xffffffffn));
  }
  if (inIPv6Prefix(address, 0x0100n << 112n, 64)) return true; // discard-only
  if (inIPv6Prefix(address, 0x2001n << 112n, 23)) return true; // IETF special-purpose
  if (inIPv6Prefix(address, 0x20010db8n << 96n, 32)) return true; // documentation
  if (inIPv6Prefix(address, 0xfc00n << 112n, 7)) return true; // unique-local
  if (inIPv6Prefix(address, 0xfe80n << 112n, 10)) return true; // link-local
  if (inIPv6Prefix(address, 0xfec0n << 112n, 10)) return true; // deprecated site-local
  if (inIPv6Prefix(address, 0xff00n << 112n, 8)) return true; // multicast
  return false;
}

function assertPublicGitHost(hostname) {
  const reject = () => { throw new Error('Git dependency URLs must use a public HTTPS host'); };
  const bracketed = hostname.startsWith('[') && hostname.endsWith(']');
  const host = (bracketed ? hostname.slice(1, -1) : hostname).toLowerCase().replace(/\.+$/, '');
  if (!host) reject();
  if (bracketed || host.includes(':')) {
    const address = parseIPv6(host);
    if (address === null || isNonPublicIPv6(address)) reject();
    return;
  }
  const ipv4 = parseIPv4(host);
  if (ipv4) {
    if (isNonPublicIPv4(ipv4)) reject();
    return;
  }
  // DNS names are checked syntactically; a name rebinding to a private
  // address at resolution time remains a residual risk.
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'local' || host.endsWith('.local')) reject();
}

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
  assertPublicGitHost(url.hostname);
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
  repoGit(repo, ['cat-file', '-e', `${dep.rev}^{commit}`]);
}

function cachedPinMatches(repo, dep) {
  try {
    const pinned = repoGit(repo, ['rev-parse', '--verify', 'refs/lpkg/pinned']).toString().trim();
    if (pinned !== dep.rev) return false;
    checkPin(repo, dep);
    return true;
  } catch { return false; }
}

function cacheRepo(project, workspace, key, dep, offline) {
  const target = localDirectory(join(project, 'target'));
  const cache = localDirectory(join(target, '.lpkg-git'));
  const repo = join(cache, key);
  const existing = lstatSync(repo, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`not a Git cache directory: ${repo}`);
    if (cachedPinMatches(repo, dep)) return repo;
    if (offline) throw new Error(`Git dependency is not cached (--offline): ${dep.git} at ${dep.rev}`);
    rmSync(repo, { recursive: true, force: true });
  } else if (offline) {
    throw new Error(`Git dependency is not cached (--offline): ${dep.git} at ${dep.rev}`);
  }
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
    if (!leaf.subarray(-2).equals(Buffer.from('.l'))) continue;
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
  if (!files.some(file => file.path === 'lpkg.l')) throw new Error('Git dependency has no lpkg.l at its root');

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
