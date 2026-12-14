// The literal subset of L used by lpkg. No expressions are evaluated.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const name = /[A-Za-z_][A-Za-z_0-9]*/y;
const decimal = /[0-9]+/y;
const space = /[ \t\r\n]*/y;
const escapes = new Map([
  ['"', 34], ['\\', 92], ['n', 10], ['r', 13], ['t', 9], ['0', 0],
]);
const shortEscape = new Map([...escapes].map(([char, byte]) => [byte, `\\${char}`]));

export function parseData(bytes) {
  const source = utf8.decode(bytes);
  const text = new Uint8Array(source.length);
  let at = 0;
  function fail(message) {
    const before = source.slice(0, at);
    const line = before.split('\n').length;
    throw new Error(`${line}:${at - before.lastIndexOf('\n')}: ${message}`);
  }
  function match(pattern) {
    pattern.lastIndex = at;
    const token = pattern.exec(source)?.[0];
    if (token !== undefined) at += token.length;
    return token;
  }
  function skip() {
    for (;;) {
      match(space);
      if (source.startsWith('//', at)) {
        const end = source.indexOf('\n', at + 2);
        at = end === -1 ? source.length : end;
      } else if (source.startsWith('/*', at)) {
        const end = source.indexOf('*/', at + 2);
        if (end === -1) fail('unterminated block comment');
        at = end + 2;
      } else return;
    }
  }
  function take(char) {
    skip();
    if (source[at] !== char) return false;
    at++;
    return true;
  }
  function expect(char) {
    if (!take(char)) fail(`expected '${char}'`);
  }
  function string() {
    const start = at++;
    let length = 0;
    while (at < source.length) {
      const char = source[at++];
      if (char === '"') {
        try { return utf8.decode(text.subarray(0, length)); }
        catch { at = start; fail('string is not valid UTF-8'); }
      }
      if (char === '\\') {
        const escape = source[at++];
        if (escape === 'x') {
          const hex = source.slice(at, at + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail('expected two hexadecimal digits after \\x');
          text[length++] = Number.parseInt(hex, 16);
          at += 2;
        } else {
          if (!escapes.has(escape)) fail('invalid L string escape');
          text[length++] = escapes.get(escape);
        }
      } else {
        const byte = char.charCodeAt(0);
        if (byte < 32 || byte > 126) fail('expected a printable ASCII byte or a string escape');
        text[length++] = byte;
      }
    }
    at = start;
    fail('unterminated string');
  }
  function value(depth) {
    if (depth > 16) fail('L data nesting exceeds 16 levels');
    skip();
    if (source[at] === '"') return string();
    if (take('{')) {
      const fields = new Map();
      while (!take('}')) {
        const key = match(name);
        if (!key) fail('expected a record field name');
        if (fields.has(key)) fail(`duplicate field '${key}'`);
        expect('=');
        fields.set(key, value(depth + 1));
        expect(';');
      }
      return Object.fromEntries(fields);
    }
    if (take('[')) {
      const items = [];
      while (!take(']')) {
        items.push(value(depth + 1));
        if (!take(',')) {
          expect(']');
          break;
        }
      }
      return items;
    }
    const token = match(decimal);
    if (token === undefined) fail('expected an L record, list, string or decimal integer');
    const integer = Number(token);
    if (integer > 2147483647) fail('integer is out of range');
    return integer;
  }
  const nul = source.indexOf('\0');
  if (nul !== -1) {
    at = nul;
    fail('unexpected NUL byte');
  }
  const result = value(0);
  skip();
  if (at !== source.length) fail('unexpected input after the L data expression');
  return result;
}

function quote(value) {
  let result = '"';
  for (const byte of Buffer.from(value)) {
    result += shortEscape.get(byte) ?? (byte >= 32 && byte <= 126
      ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`);
  }
  return `${result}"`;
}

// Field order is supplied by the schema's graph/manifest constructors.
export function formatData(data) {
  function format(value, indent) {
    if (typeof value === 'string') return quote(value);
    if (typeof value === 'number') return String(value);
    const child = `${indent}  `;
    if (Array.isArray(value)) {
      return value.length ? `[\n${value.map(item => `${child}${format(item, child)},\n`).join('')}${indent}]` : '[]';
    }
    const fields = Object.entries(value);
    return fields.length
      ? `{\n${fields.map(([key, item]) => `${child}${key} = ${format(item, child)};\n`).join('')}${indent}}` : '{}';
  }
  return `${format(data, '')}\n`;
}
