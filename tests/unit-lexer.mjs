// Focused unit tests for the Stage 1 lexer API. Token-level checks use helper
// programs that import each lexer directly; the shipped checker driver
// (bootstrap/stage1/main.l) is used to verify user-facing diagnostics.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bytes, lexerChecks, model, quote, token } from './lexer-fixtures.mjs';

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

const fixtures = [];
function good(name, input, landedOnly = false) {
  fixtures.push({ name, input: bytes(input), tokens: model(input), landedOnly,
    provisionalTokens: landedOnly ? null : model(input, { provisional: true }) });
}
function bad(name, input, error, length, start = 0, prefix = [], landedOnly = false) {
  const source = bytes(input);
  fixtures.push({ name, input: source, tokens: [
    ...prefix.map(([kind, at, len, fields]) => token(source, kind, at, len, fields)),
    token(source, 'Invalid', start, length, { error }),
  ], landedOnly });
}

// ---- Keywords, identifiers, operators, numbers, strings, comments, positions ----
good('all stage 0 and replacement keywords',
  'int bool void auto const true false if else while for return module break continue switch case default import as pub namespace static using struct enum byte string extern let in then fn type do var');
good('keywords that differ between the checkers',
  'fn fn0 type type_ do do0 record record0 alias alias0');
good('replacement keywords and identifier boundaries',
  'let let0 let_ _let xlet LET Let inlet letin in in0 in_ _in xin IN In then then0 then_ _then Then THEN fn fn0 fn_ _fn Fn type type0 type_ _type Type do do0 do_ _do Do var var0 var_ _var VAR let/**/in;fn()=>type');
good('keyword lookalike identifiers remain names',
  'constructor __defineGetter__ __defineSetter__ hasOwnProperty __lookupGetter__ __lookupSetter__ isPrototypeOf propertyIsEnumerable toString valueOf __proto__ toLocaleString intx xint letx xlet');
good('identifier character boundaries', '_ a a_ a0 _0 Name09 A_0_z Z9 __ int_ _int');
good('all single-character operators', '{}()[];:,.+-*/%!<>=');
good('all two-character operators', '== != <= >= && || ++ -- :: => .. ->');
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
good('hash comment, CRLF and string bytes in the landed lexer', '# before\r\n"# inside" # at EOF', true);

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
bad('nul byte in hash comment after a name', 'name #\0', 'Nul', 2, 5, [['Name', 0, 4]], true);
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

let batches = 0;
function runBatch(batch, provisional) {
  const functions = [], cases = [];
  for (const [index, fixture] of batch.entries()) {
    // Replay End/Invalid to check repetition; rewind checks retained source.
    const expected = (provisional && fixture.provisionalTokens) || fixture.tokens;
    const tokens = [...expected, expected.at(-1), expected.at(-1)];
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
  const lexerModule = provisional ? 'l.compiler.provisional.lexer' : 'l.compiler.lexer';
  writeFileSync(source, `module tests.tokens_${batches};\nimport ${lexerModule} as lexer;\n${lexerChecks}\n${functions.join('\n')}\nint main(){${cases.join('\n')}return 0;}\n`);
  let result;
  try {
    result = run(0, ['run', source, '--manifest', manifest]);
    assert.equal(result.stdout, '', `stdout for batch ${batches}`);
    assert.equal(result.stderr, '', `stderr for batch ${batches}`);
  } catch (error) {
    const index = result && result.status > 0 && result.status <= batch.length ? result.status - 1 : -1;
    error.message += `\nLexer: ${lexerModule}\nFailing case: ${index >= 0 ? batch[index].name : '<unknown>'}` +
      `\nBatch cases: ${batch.map(f => f.name).join(', ')}`;
    throw error;
  }
  ++batches;
}
for (const provisional of [false, true]) {
  const cases = provisional ? fixtures.filter(fixture => !fixture.landedOnly) : fixtures;
  for (let at = 0; at < cases.length; at += 10) runBatch(cases.slice(at, at + 10), provisional);
}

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
