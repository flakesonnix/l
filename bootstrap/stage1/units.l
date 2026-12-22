// Executable file declarations. Keep the legacy statement parser out of the
// linked compiler: the bootstrap VM permits only 256 functions per program.
module l.compiler.units;

import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.expressions as expressions;
import l.compiler.diagnostics as diag;

pub const int Binding = 1;
pub const int Type = 2;
pub const int Extern = 3;
pub const int max_functions = 256;
const int max_declarations = 1023;

pub struct Node {
    int kind;
    int name_start;
    int name_length;
    int line;
    int column;
    bool exported;
    int expression;
    int arity;
    int parameter;
    int parameters;
};

static int kinds[max_declarations];
static int starts[max_declarations];
static int lengths[max_declarations];
static int lines[max_declarations];
static int columns[max_declarations];
static bool exported[max_declarations];
static int expressions_ids[max_declarations];
static int arities[max_declarations];
static int parameters[max_declarations];
static int parameter_heads[max_declarations];
// Extern parameter type-node chain, in written order. Node IDs are valid
// only until the next file replays the shared expression arena.
const int max_parameters = expressions::max_nodes;
static int parameter_types[max_parameters];
static int parameter_nexts[max_parameters];
static int parameters_used = 0;
static int used = 0;

bool syntax_ok() {
    expressions::Diagnostic at = expressions::diagnostic();
    if (at.kind != expressions::Error::None) {
        diag::reject_at(diag::Error::Source, at.start, at.length, at.line, at.column);
    }
    return diag::ok();
}

void expect(lexer::Kind kind) {
    if (syntax_ok() && !expressions::consume(kind)) {
        lexer::Token at = expressions::current();
        diag::reject_at(diag::Error::Source, at.start, at.length, at.line, at.column);
    }
    syntax_ok();
}

void declare(lexer::Token at, bool public_name, int tag, int id, int arity, int parameter, int head) {
    if (!syntax_ok()) return;
    if (used == max_declarations) { diag::reject_at(diag::Error::Limit, at.start, at.length, at.line, at.column); return; }
    int slot = used++;
    kinds[slot] = tag;
    starts[slot] = at.start;
    lengths[slot] = at.length;
    lines[slot] = at.line;
    columns[slot] = at.column;
    exported[slot] = public_name;
    expressions_ids[slot] = id;
    arities[slot] = arity;
    parameters[slot] = parameter;
    parameter_heads[slot] = head;
}

void parse_decl() {
    bool public_name = expressions::consume(lexer::Kind::Pub);
    lexer::Token at = expressions::current();
    if (expressions::consume(lexer::Kind::Let)) {
        lexer::Token name = expressions::current();
        int id = expressions::parse_binding();
        declare(name, public_name, Binding, id, 0, -1, -1);
    } else if (expressions::consume(lexer::Kind::Type)) {
        lexer::Token name = expressions::current();
        expect(lexer::Kind::Name);
        expect(lexer::Kind::Assign);
        if (!syntax_ok()) return;
        int type = expressions::parse_type();
        expect(lexer::Kind::Semicolon);
        declare(name, public_name, Type, type, 0, -1, -1);
    } else if (expressions::consume(lexer::Kind::Extern)) {
        int result = expressions::parse_type();
        lexer::Token name = expressions::current();
        expect(lexer::Kind::Name);
        expect(lexer::Kind::LeftParen);
        int arity = 0;
        int parameter = -1;
        int head = -1;
        int last = -1;
        if (syntax_ok() && expressions::current().kind != lexer::Kind::RightParen) {
            while (syntax_ok()) {
                expressions::consume(lexer::Kind::Const);
                int type = expressions::parse_type();
                expect(lexer::Kind::Name);
                if (arity == 0) parameter = type;
                if (syntax_ok()) {
                    if (parameters_used == max_parameters) {
                        diag::reject_at(diag::Error::Limit, name.start, name.length, name.line, name.column);
                    } else {
                        int entry = parameters_used++;
                        parameter_types[entry] = type;
                        parameter_nexts[entry] = -1;
                        if (last != -1) parameter_nexts[last] = entry;
                        if (head == -1) head = entry;
                        last = entry;
                    }
                }
                arity++;
                if (!syntax_ok() || !expressions::consume(lexer::Kind::Comma)) break;
            }
        }
        expect(lexer::Kind::RightParen);
        expect(lexer::Kind::Semicolon);
        declare(name, public_name, Extern, result, arity, parameter, head);
    } else if (syntax_ok()) diag::reject_at(diag::Error::Unsupported, at.start, at.length, at.line, at.column);
}

// The header parser has placed the shared expression cursor at the first
// declaration. One linked file is retained at a time.
pub int parse() {
    used = 0;
    parameters_used = 0;
    while (syntax_ok() && expressions::current().kind != lexer::Kind::End) {
        if (!expressions::enter()) break;
        parse_decl();
        expressions::leave();
    }
    if (!syntax_ok()) return -1;
    return used;
}

pub Node node(int id) {
    return Node{kinds[id], starts[id], lengths[id], lines[id], columns[id], exported[id],
        expressions_ids[id], arities[id], parameters[id], parameter_heads[id]};
}

// One extern parameter chain entry headed by Node.parameters (type node, next entry).
pub struct Parameter { int type; int next; };
pub Parameter parameter_at(int entry) { return Parameter{parameter_types[entry], parameter_nexts[entry]}; }
