// Focused unit tests for the Stage 1 lexer API. Token-level checks use helper
// programs that import l.compiler.lexer directly; the compiled lexer driver
// (bootstrap/stage1/main.l) is used to verify user-facing diagnostics.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const compiler = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'build'), { recursive: true });
const work = mkdtempSync(resolve(root, 'build/unit-lexer.'));
const manifest = resolve(work, 'package.json');
writeFileSync(manifest, JSON.stringify({ version: 1, package: 'tests', module_roots: [
  { package: 'tests', prefix: 'tests', path: work },
  { package: 'l_compiler', prefix: 'l.compiler', path: resolve(root, 'bootstrap/stage1') },
], dependencies: [{ from: 'tests', to: 'l_compiler' }] }));

let executions = 0, tokenChecks = 0;
function run(status, args, options = {}) {
  const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${args.join(' ')}\nexit ${result.status}, expected ${status}\n${result.stderr}`);
  ++executions;
  return result;
}
const bytes = value => Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1');
const quote = value => `"${[...bytes(value)].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;

// Independent successful-input model (see tests/stage1.mjs): regex spans,
// BigInt magnitudes and prefix-derived positions, not the lexer's own logic.
const keywords = new Map([
  'int', 'bool', 'void', 'auto', 'const', 'true', 'false', 'if', 'else', 'while', 'for',
  'return', 'module', 'break', 'continue', 'switch', 'case', 'default', 'import', 'as',
  'pub', 'namespace', 'static', 'using', 'struct', 'enum', 'byte', 'string', 'extern',
  'let', 'in', 'then', 'fn', 'type', 'do', 'var',
].map(word => [word, word[0].toUpperCase() + word.slice(1)]));
const singles = Object.fromEntries([...('{}()[];:,.+-*/%!<>=')].map((value, index) => [value, [
  'LeftBrace', 'RightBrace', 'LeftParen', 'RightParen', 'LeftBracket', 'RightBracket',
  'Semicolon', 'Colon', 'Comma', 'Dot', 'Plus', 'Minus', 'Star', 'Slash', 'Percent',
  'Bang', 'Less', 'Greater', 'Assign',
][index]]));
const pairs = { '==': 'Equal', '!=': 'NotEqual', '<=': 'LessEqual', '>=': 'GreaterEqual',
  '&&': 'And', '||': 'Or', '++': 'Increment', '--': 'Decrement', '::': 'Scope', '=>': 'Arrow', '..': 'Range' };
function position(source, start) {
  const prefix = source.subarray(0, start).toString('latin1');
  return { line: prefix.split('\n').length, column: start - prefix.lastIndexOf('\n') };
}
function token(source, kind, start, length, fields = {}) {
  return { kind, start, length, ...position(source, start), magnitude: 0, text: Buffer.alloc(0), error: 'None', ...fields };
}
function model(input) {
  const source = bytes(input), text = source.toString('latin1'), tokens = [];
  let at = 0;
  while (at < text.length) {
    const tail = text.slice(at);
    const trivia = /^(?:[ \t\r\n]+|\/\/[^\n\0]*|\/\*(?:(?!\*\/|\0)[\s\S])*\*\/)/.exec(tail);
    if (trivia) { at += trivia[0].length; continue; }
    const name = /^[A-Za-z_][A-Za-z_0-9]*/.exec(tail);
    const integer = /^[0-9]+/.exec(tail);
    const literal = /^"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\(?:["\\nrt0]|x[0-9a-fA-F]{2}))*"/.exec(tail);
    let kind, length, fields = {};
    if (name) { kind = keywords.get(name[0]) ?? 'Name'; length = name[0].length; }
    else if (integer) {
      assert.ok(BigInt(integer[0]) <= 2147483648n, `model input out of range at ${at}`);
      assert.doesNotMatch(tail.slice(integer[0].length), /^[A-Za-z_]/, `model integer suffix at ${at}`);
      kind = 'Integer'; length = integer[0].length; fields.magnitude = -Number(BigInt(integer[0]));
    } else if (literal) {
      kind = 'Text'; length = literal[0].length;
      fields.text = Buffer.from(literal[0].slice(1, -1).replace(/\\(?:x([0-9a-fA-F]{2})|(["\\nrt0]))/g,
        (_, hex, escape) => String.fromCharCode(hex ? parseInt(hex, 16) :
          ({ '"': 34, '\\': 92, n: 10, r: 13, t: 9, 0: 0 })[escape])), 'latin1');
    } else if (pairs[tail.slice(0, 2)]) { kind = pairs[tail.slice(0, 2)]; length = 2; }
    else { kind = singles[tail[0]]; length = 1; }
    assert.ok(kind, `invalid successful model input at ${at}: ${JSON.stringify(tail.slice(0, 30))}`);
    tokens.push(token(source, kind, at, length, fields));
    at += length;
  }
  tokens.push(token(source, 'End', source.length, 0));
  return tokens;
}

const fixtures = [];
function good(name, input) { fixtures.push({ name, input: bytes(input), tokens: model(input) }); }
function bad(name, input, error, length, start = 0, prefix = []) {
  const source = bytes(input);
  fixtures.push({ name, input: source, tokens: [
    ...prefix.map(([kind, at, len, fields]) => token(source, kind, at, len, fields)),
    token(source, 'Invalid', start, length, { error }),
  ] });
}

// ---- Keywords, identifiers, operators, numbers, strings, comments, positions ----
good('all stage 0 and replacement keywords',
  'int bool void auto const true false if else while for return module break continue switch case default import as pub namespace static using struct enum byte string extern let in then fn type do var');
good('replacement keywords and identifier boundaries',
  'let let0 let_ _let xlet LET Let inlet letin in in0 in_ _in xin IN In then then0 then_ _then Then THEN fn fn0 fn_ _fn Fn type type0 type_ _type Type do do0 do_ _do Do var var0 var_ _var VAR let/**/in;fn()=>type');
good('keyword lookalike identifiers remain names',
  'constructor __defineGetter__ __defineSetter__ hasOwnProperty __lookupGetter__ __lookupSetter__ isPrototypeOf propertyIsEnumerable toString valueOf __proto__ toLocaleString intx xint letx xlet');
good('identifier character boundaries', '_ a a_ a0 _0 Name09 A_0_z Z9 __ int_ _int');
good('all single-character operators', '{}()[];:,.+-*/%!<>=');
good('all two-character operators', '== != <= >= && || ++ -- :: => ..');
good('operator maximal munch', '=== !== <== >== && || +++ --- ::: ... => ==> >=> ===> = > . .. ..x');
good('arrow and range tokens', 'fn/**/()=>0 a..b 1..2 ... => = >');
good('small integers and leading zeros', '0 00 00017 42 1000000 007');
good('boundary integer magnitudes', '2147483647 2147483648 -2147483648 0002147483648 0002147483647');
good('integers adjacent to punctuation', '1+2 3;4 5.6 7,8 (9) [10] {11}');
good('empty and plain string literals', '"" "hello" "a b c" "with punctuation !?[]"');
good('named string escapes', '"\\n\\r\\t\\0\\\\\\\""');
good('hex string escapes', '"\\x00\\x7f\\x80\\xFF\\xAa\\xaA"');
good('all 256 decoded byte values',
  `"${Array.from({ length: 256 }, (_, value) => `\\x${value.toString(16).padStart(2, '0')}`).join('')}"`);
good('line comments', '//tail\nname // second\nx');
good('block comments and non-nesting', '/* outer /* not nested */name //tail\r\n/*\n\r\t*/ int');
good('comments with high bytes', Buffer.concat([
  Buffer.from('/*'), Buffer.from([0x80, 0xff]), Buffer.from('*/name //'), Buffer.from([0x80]), Buffer.from('\nint'),
]));
good('line and column positions across lines', ' \r\n\t a\n\tb\r\nc');

// ---- Every error class (sticky Invalid token, raw span to detection) ----
bad('integer range just above limit', '2147483649', 'IntegerRange', 10);
bad('integer range huge', '999999999999999999', 'IntegerRange', 10);
bad('integer range trailing digit', '21474836480', 'IntegerRange', 11);
bad('integer suffix letters', '12name', 'IntegerSuffix', 2);
bad('integer suffix hex prefix', '0x10', 'IntegerSuffix', 1);
bad('integer suffix underscore', '1_', 'IntegerSuffix', 1);
bad('nul byte in source', Buffer.from([0]), 'Nul', 1);
bad('nul byte in line comment', Buffer.from([47, 47, 0]), 'Nul', 3);
bad('nul byte in block comment', Buffer.from([47, 42, 0, 42, 47]), 'Nul', 3);
bad('unterminated block comment', '/*abc*', 'UnterminatedComment', 6);
bad('unterminated string', '"abc', 'UnterminatedString', 4);
bad('unterminated escape', '"\\', 'UnterminatedEscape', 2);
bad('hex escape missing both digits', '"\\x', 'HexEscape', 3);
bad('hex escape missing one digit', '"\\xA', 'HexEscape', 3);
bad('hex escape non-hex digits', '"\\xG0"', 'HexEscape', 4);
bad('unsupported string escape', '"ok\\q"', 'UnsupportedEscape', 5);
bad('non-printable newline in string', Buffer.from([34, 10, 34]), 'NonPrintableString', 2);
bad('non-printable high byte in string', Buffer.from([34, 128, 34]), 'NonPrintableString', 2);
bad('unsupported character', '&', 'UnsupportedCharacter', 1);
bad('error after earlier tokens on later line', ' \r\n\tint /*missing', 'UnterminatedComment', 9, 8, [['Int', 4, 3]]);

// ---- L helper: load bytes, then assert every field of every token ----
const helpers = `
bool load(string source) {
    lexer::reset();
    if (lexer::source_byte(0) != -1 || lexer::text_byte(0) != -1) return false;
    for (int index = 0; index < source.length; index++) {
        if (!lexer::append(source[index])) return false;
        if (lexer::source_byte(index) != int(source[index])) return false;
    }
    return lexer::source_byte(-1) == -1 && lexer::source_byte(source.length) == -1;
}
bool expect(lexer::Kind kind, int start, int length, int line, int column,
             int magnitude, lexer::Error error, string text) {
    lexer::Token token = lexer::next();
    if (token.kind != kind || token.start != start || token.length != length ||
        token.line != line || token.column != column || token.magnitude != magnitude ||
        token.error != error || token.text_length != text.length) return false;
    for (int index = 0; index < text.length; index++) {
        if (lexer::text_byte(index) != int(text[index])) return false;
    }
    return lexer::text_byte(-1) == -1 && lexer::text_byte(text.length) == -1;
}
`;

let batches = 0;
function runBatch(batch) {
  const functions = [], cases = [];
  for (const [index, fixture] of batch.entries()) {
    // Replay End/Invalid to check repetition; rewind checks retained source.
    const tokens = [...fixture.tokens, fixture.tokens.at(-1), fixture.tokens.at(-1)];
    const chunks = [];
    for (let at = 0; at < tokens.length; at += 24) {
      const name = `expect_${index}_${at}`;
      functions.push(`bool ${name}() {\n${tokens.slice(at, at + 24).map(t =>
        `if (!expect(lexer::Kind::${t.kind},${t.start},${t.length},${t.line},${t.column},${t.magnitude},lexer::Error::${t.error},${quote(t.text)})) return false;`).join('\n')}\nreturn true;}`);
      chunks.push(`if (!${name}()) return false;`);
    }
    functions.push(`bool case_${index}() {
      if (!load(${quote(fixture.input)})) return false;
      lexer::rewind();
      ${chunks.join('\n')}
      if (lexer::append(byte(65))) return false;
      return true;
    }`);
    cases.push(`if (!case_${index}()) return ${index + 1};`);
    tokenChecks += tokens.length;
  }
  const source = resolve(work, `tokens_${batches}.l`);
  writeFileSync(source, `module tests.tokens_${batches};\nimport l.compiler.lexer as lexer;\n${helpers}\n${functions.join('\n')}\nint main(){${cases.join('\n')}return 0;}\n`);
  let result;
  try {
    result = run(0, ['run', source, '--manifest', manifest]);
    assert.equal(result.stdout, '', `stdout for batch ${batches}`);
    assert.equal(result.stderr, '', `stderr for batch ${batches}`);
  } catch (error) {
    const index = result && result.status > 0 && result.status <= batch.length ? result.status - 1 : -1;
    error.message += `\nFailing case: ${index >= 0 ? batch[index].name : '<unknown>'}` +
      `\nBatch cases: ${batch.map(f => f.name).join(', ')}`;
    throw error;
  }
  ++batches;
}
for (let at = 0; at < fixtures.length; at += 10) runBatch(fixtures.slice(at, at + 10));

// ---- Driver diagnostics: exact exit code, message and error position ----
const driverManifest = resolve(root, 'bootstrap/stage1/package.json');
const driverBinary = resolve(work, 'driver.lbc');
run(0, ['compile', resolve(root, 'bootstrap/stage1/main.l'), '--manifest', driverManifest, '-o', driverBinary]);
const messages = {
  None: 'no lexer error', Nul: 'NUL byte in source',
  UnterminatedComment: 'unterminated block comment',
  UnterminatedString: 'unterminated string literal',
  UnterminatedEscape: 'unterminated string escape',
  HexEscape: 'string hex escape requires two hexadecimal digits',
  UnsupportedEscape: 'unsupported string escape',
  NonPrintableString: 'string literals require printable ASCII or byte escapes',
  IntegerRange: 'integer literal exceeds int range',
  IntegerSuffix: 'invalid integer literal',
  UnsupportedCharacter: 'unsupported character in Stage 0 source',
};
for (const fixture of fixtures) {
  const last = fixture.tokens.at(-1);
  const status = last.kind === 'Invalid' ? 65 : 0;
  const expected = status === 65
    ? `lexer:${last.line}:${last.column}: error: ${messages[last.error]}\n` : '';
  const result = run(status, ['run', driverBinary], { input: fixture.input });
  assert.equal(result.stdout, '', `driver stdout: ${fixture.name}`);
  assert.equal(result.stderr, expected, `driver diagnostic: ${fixture.name}`);
}
