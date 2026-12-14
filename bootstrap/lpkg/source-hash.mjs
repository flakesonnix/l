import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';

const maxFile = 65535; // Stage1 source transport limit.
const maxFiles = 1024;
const maxPayload = 4 * 1024 * 1024;
const maxEntries = 16384;
const maxPath = 4096;

// Match the compiler's relative module components, not arbitrary .l files.
const component = /^[A-Za-z_][A-Za-z_0-9]*$/;
const moduleFile = /^[A-Za-z_][A-Za-z_0-9]*\.l$/;

function sourceFiles(source, descriptor) {
  const files = [];
  const pending = [''];
  let entries = 0;
  while (pending.length) {
    const parent = pending.pop();
    const dir = opendirSync(join(source, parent));
    try {
      for (let entry; (entry = dir.readSync()) !== null;) {
        // Even ignored names cost enumeration work. Don't buffer entire listings
        // or keep ancestor directory handles open.
        if (++entries > maxEntries) throw new Error(`source tree exceeds ${maxEntries} directory entries: ${source}`);
        const directory = entry.isDirectory() && component.test(entry.name);
        const module = entry.isFile() && moduleFile.test(entry.name);
        if (!directory && !module) continue;
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        if (path === descriptor) continue;
        if (path.length > maxPath) throw new Error(`relative source path exceeds ${maxPath} bytes: ${path}`);
        if (directory) {
          pending.push(path);
        } else {
          if (files.length === maxFiles) throw new Error(`source tree exceeds ${maxFiles} module files: ${source}`);
          files.push(path);
        }
      }
    } finally {
      dir.closeSync();
    }
  }
  return files.sort(); // ASCII paths in byte order, independent of host locale.
}

function readModule(file, buffer, remaining) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`module source is not a regular file: ${file}`);
    const checkSize = size => {
      if (size > maxFile) throw new Error(`module source exceeds ${maxFile} bytes: ${file}`);
      if (size > remaining) throw new Error(`source tree exceeds ${maxPayload} bytes of module data: ${file}`);
    };
    checkSize(stat.size);
    // Bound the actual reads too; read one extra byte to detect overflow.
    const capacity = Math.min(maxFile, remaining) + 1;
    for (let size = 0;;) {
      const count = readSync(fd, buffer, size, capacity - size, null);
      if (count === 0) return size;
      size += count;
      checkSize(size);
    }
  } finally {
    closeSync(fd);
  }
}

// The caller passes the canonical module root used in the compiler manifest.
export function hashSources(source, descriptor = null) {
  source = resolve(source);
  if (!lstatSync(source).isDirectory()) throw new Error(`expected a real source directory: ${source}`);
  const hash = createHash('sha256').update('lpkg-source-hash-v1\0');
  const lengths = Buffer.alloc(8);
  const bytes = Buffer.allocUnsafe(maxFile + 1);
  let total = 0;
  for (const path of sourceFiles(source, descriptor)) {
    const size = readModule(join(source, path), bytes, maxPayload - total);
    total += size;
    // Record: u32be path length, u32be data length, ASCII path, exact bytes.
    lengths.writeUInt32BE(path.length, 0);
    lengths.writeUInt32BE(size, 4);
    hash.update(lengths).update(path, 'ascii').update(bytes.subarray(0, size));
  }
  return hash.digest('hex');
}
