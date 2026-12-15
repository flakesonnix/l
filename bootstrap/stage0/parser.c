#include "l.h"

#include <string.h>

typedef struct { Context *ctx; Token *tokens; size_t at, count; bool nix_calls; unsigned hidden; } Parser;
static Token peek(Parser *p) { return p->tokens[p->at]; }
static bool take(Parser *p, int kind) {
    if (peek(p).kind != kind) return false;
    ++p->at;
    return true;
}
static Token expect(Parser *p, int kind, const char *message) {
    Token token = peek(p);
    if (!take(p, kind)) token_fail(p->ctx, token, message);
    return token;
}
static Token name_path(Parser *p, int separator) {
    Token name = expect(p, TK_NAME, "invalid module path or qualified name: expected identifier");
    while (take(p, separator)) {
        Token part = expect(p, TK_NAME, "invalid module path or qualified name: expected identifier after name separator");
        name = join_name(p->ctx, name, part, separator == '.' ? "." : "::");
    }
    return name;
}
static Type parse_type(Parser *p, Token *name) {
    Token token = peek(p);
    if (token.kind == TK_NAME) { *name = name_path(p, TK_SCOPE); return TY_NAMED; }
    ++p->at;
    switch (token.kind) {
    case TK_INT: return TY_INT;
    case TK_BOOL: return TY_BOOL;
    case TK_BYTE: return TY_BYTE;
    case TK_STRING: return TY_STRING;
    case TK_VOID: return TY_VOID;
    case TK_AUTO: return TY_AUTO;
    default: token_fail(p->ctx, token, "expected Stage 0 type (int, bool, byte, string, void, auto or named type)");
    }
}
static bool starts_decl(Parser *p) {
    int k = peek(p).kind;
    if (k == TK_VAR && p->nix_calls) return true;
    if (k == TK_INT || k == TK_BYTE) return p->tokens[p->at + 1].kind != '(';
    if (k == TK_CONST || k == TK_BOOL || k == TK_VOID || k == TK_AUTO || k == TK_STRING) return true;
    if (k != TK_NAME) return false;
    /* A qualified name followed by an identifier is a declaration, not a value expression. */
    size_t at = p->at + 1;
    while (p->tokens[at].kind == TK_SCOPE) {
        if (p->tokens[++at].kind != TK_NAME) return false;
        ++at;
    }
    if (p->tokens[at].kind != TK_NAME) return false;
    /* In Nix bodies, adjacent names can also be an application: f value. */
    return !p->nix_calls || p->tokens[at + 1].kind == '=' || p->tokens[at + 1].kind == '[';
}
static bool indexed_statement_start(Parser *p) {
    if (!p->nix_calls || peek(p).kind != TK_NAME || !starts_decl(p)) return false;
    size_t at = p->at + 1;
    while (p->tokens[at].kind == TK_SCOPE) at += 2;
    return p->tokens[at + 1].kind == '[';
}
static Expr *expression(Parser *, int);
static Expr *postfix_tail(Parser *, Expr *);
static Stmt *statement(Parser *);
static Expr *new_expr(Parser *p, ExprKind kind, Token token) {
    Expr *e = allocate(p->ctx, sizeof(*e));
    e->kind = kind; e->token = token;
    return e;
}
static Stmt *new_stmt(Parser *p, StmtKind kind, Token token) {
    Stmt *s = allocate(p->ctx, sizeof(*s));
    s->kind = kind; s->token = token;
    return s;
}
/* Hidden cells use a name the lexer cannot produce, so source cannot collide with them. */
static Token hidden_name(Parser *p, Token at, const char *prefix) {
    char buffer[64];
    (void)snprintf(buffer, sizeof(buffer), "@%s%u", prefix, p->hidden++);
    size_t length = strlen(buffer);
    return (Token){ .text = copy_text(p->ctx, buffer, length), .length = length,
        .line = at.line, .column = at.column, .kind = TK_NAME };
}
static int precedence(int op) {
    switch (op) {
    case '=': return 1;
    case TK_OR: return 2;
    case TK_AND: return 3;
    case TK_EQ: case TK_NE: return 4;
    case '<': case '>': case TK_LE: case TK_GE: return 5;
    case '+': case '-': return 6;
    case '*': case '/': case '%': return 7;
    default: return 0;
    }
}
static Expr *let_expression(Parser *p, Token token) {
    Expr *e = new_expr(p, EX_LET, token);
    Decl **tail = &e->bindings;
    while (!take(p, TK_IN)) {
        Decl *d = allocate(p->ctx, sizeof(*d));
        d->immutable = !take(p, TK_VAR);
        d->name = expect(p, TK_NAME, "expected let binding name or 'in'");
        d->type = take(p, ':') ? parse_type(p, &d->type_name) : TY_AUTO;
        expect(p, '=', "expected '=' after let binding name/type");
        d->value = expression(p, 1);
        expect(p, ';', "expected ';' after let binding initializer");
        *tail = d; tail = &d->next;
    }
    e->right = expression(p, 1);
    return e;
}
static void arguments(Parser *p, Expr *call) {
    ExprList **tail = &call->args;
    if (take(p, ')')) return;
    do {
        ExprList *arg = allocate(p->ctx, sizeof(*arg));
        arg->value = expression(p, 1); *tail = arg; tail = &arg->next;
    } while (take(p, ','));
    expect(p, ')', "expected ')' after arguments");
}
static Expr *primary(Parser *p) {
    Token token = peek(p);
    Expr *e;
    if (take(p, TK_LET)) {
        e = let_expression(p, token);
    } else if (take(p, TK_IF)) {
        e = new_expr(p, EX_CONDITIONAL, token);
        e->condition = expression(p, 1);
        expect(p, TK_THEN, "expected 'then' after conditional expression condition");
        e->left = expression(p, 1);
        expect(p, TK_ELSE, "expected 'else' after conditional expression true branch");
        e->right = expression(p, 1);
    } else if (take(p, TK_TEXT)) {
        e = new_expr(p, EX_STRING, token);
    } else if (take(p, TK_INTEGER)) {
        e = new_expr(p, EX_INT, token); e->integer = token.integer;
    } else if (take(p, TK_TRUE) || take(p, TK_FALSE)) {
        e = new_expr(p, EX_BOOL, token); e->integer = token.kind == TK_TRUE;
    } else if (token.kind == TK_BYTE || token.kind == TK_INT) {
        ++p->at;
        e = new_expr(p, EX_CONVERT, token); e->type = token.kind == TK_BYTE ? TY_BYTE : TY_INT;
        expect(p, '(', "expected '(' after conversion type");
        e->left = expression(p, 1);
        expect(p, ')', "expected ')' after conversion operand");
    } else if (token.kind == TK_NAME) {
        e = new_expr(p, EX_NAME, name_path(p, TK_SCOPE));
    } else if (token.kind == TK_SPAWN || token.kind == TK_JOIN) {
        /* Task forms name their function directly, like a call callee. */
        ++p->at;
        e = new_expr(p, token.kind == TK_SPAWN ? EX_SPAWN : EX_JOIN, token);
        e->left = new_expr(p, EX_NAME, name_path(p, TK_SCOPE));
        expect(p, '(', "expected '(' after task function name");
        arguments(p, e);
    } else if (take(p, '(')) {
        e = expression(p, 1);
        expect(p, ')', "expected ')' after expression");
    } else if (token.kind == '-' || token.kind == '+' || token.kind == '!') {
        ++p->at;
        e = new_expr(p, EX_UNARY, token); e->op = token.kind;
        e->left = expression(p, 8);
        /* The only positive literal outside int range is legal directly under unary minus. */
        if (token.kind == '-' && e->left->kind == EX_INT && e->left->integer == INT64_C(2147483648)) {
            e->kind = EX_INT; e->integer = INT32_MIN; e->left = NULL;
        }
    } else token_fail(p->ctx, token, "expected expression");
    return postfix_tail(p, e);
}
static Expr *postfix_tail(Parser *p, Expr *e) {
    for (;;) {
        if (!p->nix_calls && take(p, '(')) {
            Expr *call = new_expr(p, EX_CALL, e->token); call->left = e;
            arguments(p, call);
            e = call;
        } else if (take(p, '{')) {
            Expr *value = new_expr(p, EX_STRUCT, e->token); value->left = e;
            ExprList **tail = &value->args;
            if (!take(p, '}')) {
                do {
                    Token name = peek(p);
                    bool label = name.kind == TK_NAME && p->tokens[p->at + 1].kind == '=';
                    ExprList *arg = allocate(p->ctx, sizeof(*arg));
                    if (value->named) {
                        arg->name = expect(p, TK_NAME, "expected record initializer field name");
                        expect(p, '=', "expected '=' after record initializer field name");
                        arg->value = expression(p, 1);
                        expect(p, ';', "expected ';' after record initializer field");
                    } else {
                        arg->value = expression(p, 1);
                        /* ';' distinguishes named fields from legacy positional assignments. */
                        if (take(p, ';')) {
                            if (!label) token_fail(p->ctx, name, "expected '}' after struct literal");
                            if (value->args) token_fail(p->ctx, name, "cannot mix positional and named record initializer fields");
                            value->named = true; arg->name = name; arg->value = arg->value->right;
                        }
                    }
                    *tail = arg; tail = &arg->next;
                    if (!value->named && !take(p, ',')) break;
                    if (peek(p).kind == '}') break;
                } while (true);
                expect(p, '}', "expected '}' after struct literal");
            }
            e = value;
        } else if (take(p, '.')) {
            Expr *field = new_expr(p, EX_FIELD, expect(p, TK_NAME, "expected field name after '.'"));
            field->left = e; e = field;
        } else if (take(p, '[')) {
            Expr *index = new_expr(p, EX_INDEX, e->token);
            index->left = e; index->right = expression(p, 1);
            expect(p, ']', "expected ']' after array index");
            e = index;
        } else if (peek(p).kind == TK_INC || peek(p).kind == TK_DEC) {
            Token op = p->tokens[p->at++];
            Expr *post = new_expr(p, EX_POSTFIX, op); post->op = op.kind; post->left = e; e = post;
        } else break;
    }
    return e;
}
static bool application_argument(Parser *p) {
    int kind = peek(p).kind;
    /* Contextual 'do {' starts a body, never a call argument. */
    if (kind == TK_NAME && token_equal(peek(p), (Token){.text = "do", .length = 2}) && p->tokens[p->at + 1].kind == '{')
        return false;
    return kind == TK_NAME || kind == TK_INTEGER || kind == TK_TEXT || kind == TK_TRUE ||
        kind == TK_FALSE || kind == '(' || kind == TK_INT || kind == TK_BYTE;
}
static Expr *expression_tail(Parser *p, Expr *left, int minimum) {
    for (;;) {
        Token op = peek(p);
        /* Application binds above infix operators. Arguments are atoms/postfixes;
           nested applications, let/if and unary operands can be parenthesized. */
        if (p->nix_calls && application_argument(p)) {
            Expr *call = new_expr(p, EX_CALL, left->token); call->left = left;
            ExprList **tail = &call->args;
            if (op.kind == '(' && p->tokens[p->at + 1].kind == ')') {
                p->at += 2; /* Explicit zero-argument invocation: f (). */
                /* No argument can own a postfix here; it belongs to the result. */
                call = postfix_tail(p, call);
            } else {
                do {
                    ExprList *arg = allocate(p->ctx, sizeof(*arg));
                    arg->value = primary(p); *tail = arg; tail = &arg->next;
                    op = peek(p);
                } while (application_argument(p));
            }
            left = call;
            continue;
        }
        int prec = precedence(op.kind);
        if (prec < minimum) break;
        ++p->at;
        Expr *e = new_expr(p, op.kind == '=' ? EX_ASSIGN : EX_BINARY, op);
        e->op = op.kind; e->left = left;
        e->right = expression(p, prec + (op.kind != '='));
        left = e;
    }
    return left;
}
static Expr *expression(Parser *p, int minimum) {
    enter(p->ctx, peek(p));
    Expr *e = expression_tail(p, primary(p), minimum);
    leave(p->ctx);
    return e;
}
/* for i in a..b: do { ... } reuses the existing mutable local and counting-loop AST.
   Both bounds are int expressions, evaluated once left to right before i is bound. */
static Stmt *range_for(Parser *p, Token token) {
    Token name = expect(p, TK_NAME, "expected loop variable name after 'for'");
    expect(p, TK_IN, "expected 'in' after range loop variable");
    Expr *start = expression(p, 1);
    expect(p, TK_RANGE, "expected '..' between range bounds");
    Expr *end = expression(p, 1);
    expect(p, ':', "expected ':' after range bounds");
    if (peek(p).kind != TK_NAME || !token_equal(peek(p), (Token){.text = "do", .length = 2}))
        token_fail(p->ctx, peek(p), "expected 'do' after range bounds");
    ++p->at;
    if (peek(p).kind != '{') token_fail(p->ctx, peek(p), "expected '{' after 'do'");
    Stmt *body = statement(p);
    Token lower = hidden_name(p, token, "range_lower_"), upper = hidden_name(p, token, "range_upper_");
    Stmt *root = new_stmt(p, ST_BLOCK, token);
    Stmt **tail = &root->body;
    Decl *first = allocate(p->ctx, sizeof(*first));
    *first = (Decl){ .name = lower, .type = TY_INT, .value = start };
    *tail = new_stmt(p, ST_DECL, token); (*tail)->decl = first; tail = &(*tail)->next;
    Decl *last = allocate(p->ctx, sizeof(*last));
    *last = (Decl){ .name = upper, .type = TY_INT, .value = end };
    *tail = new_stmt(p, ST_DECL, token); (*tail)->decl = last; tail = &(*tail)->next;
    Stmt *loop = new_stmt(p, ST_FOR, token);
    Decl *counter = allocate(p->ctx, sizeof(*counter));
    *counter = (Decl){ .name = name, .type = TY_INT, .value = new_expr(p, EX_NAME, lower) };
    loop->init = new_stmt(p, ST_DECL, token); loop->init->decl = counter;
    Expr *condition = new_expr(p, EX_BINARY, token);
    condition->op = '<';
    condition->left = new_expr(p, EX_NAME, name);
    condition->right = new_expr(p, EX_NAME, upper);
    loop->condition = condition;
    Expr *step = new_expr(p, EX_POSTFIX, token);
    step->op = TK_INC; step->left = new_expr(p, EX_NAME, name);
    loop->step = step;
    loop->body = body;
    *tail = loop;
    return root;
}
static Decl *declaration(Parser *p, bool parameter) {
    Decl *decl = allocate(p->ctx, sizeof(*decl));
    bool var_first = p->nix_calls && take(p, TK_VAR);
    if (var_first) {
        decl->immutable = false;
        decl->name = expect(p, TK_NAME, "expected variable name after 'var'");
        decl->type = take(p, ':') ? parse_type(p, &decl->type_name) : TY_AUTO;
    } else {
        decl->immutable = take(p, TK_CONST);
        decl->type = parse_type(p, &decl->type_name);
        decl->name = expect(p, TK_NAME, "expected variable name");
    }
    if (take(p, '[')) {
        decl->length = expression(p, 1);
        expect(p, ']', "expected ']' after array length");
        if (parameter) token_fail(p->ctx, decl->name, "arrays are not supported as parameters");
    }
    if (!parameter) {
        if (decl->length) {
            if (peek(p).kind == '=') token_fail(p->ctx, peek(p), "arrays initialize to zero and cannot have an initializer");
            expect(p, ';', "expected ';' after array declaration");
        } else {
            expect(p, '=', var_first ? "name-first 'var' declarations require an initializer"
                : "Stage 0 local declarations require an initializer");
            decl->value = expression(p, 1);
            expect(p, ';', "expected ';' after declaration");
        }
    }
    return decl;
}
static Stmt *indexed_statement(Parser *p) {
    Token token = peek(p);
    Expr *e = expression(p, 1);
    expect(p, ';', "expected ';' after expression");
    Stmt *s = new_stmt(p, ST_EXPR, token); s->expr = e;
    /* The prefix guarantees a named callee and a first indexed argument. One
       shared expression tree also describes Type name[length]; resolve its
       declaration kind later, without parser arity lookup or a second parse. */
    if (e->kind == EX_CALL && !e->args->next && e->args->value->kind == EX_INDEX &&
        e->args->value->left->kind == EX_NAME) {
        Expr *index = e->args->value;
        Decl *d = allocate(p->ctx, sizeof(*d));
        d->type = TY_NAMED; d->type_name = e->left->token;
        d->name = index->left->token; d->length = index->right;
        s->kind = ST_DECL; s->decl = d;
    }
    return s;
}
static Expr *condition(Parser *p) {
    expect(p, '(', "expected '(' before condition");
    Expr *e = expression(p, 1);
    expect(p, ')', "expected ')' after condition");
    return e;
}
static bool while_condition_colon(Parser *p, size_t at) {
    /* Call arguments and signs can also start C bodies. Look for the condition
       delimiter without a speculative AST; bindings and nested literals own ';'. */
    size_t groups = 0, bindings = 0;
    for (;; ++at) {
        int kind = p->tokens[at].kind;
        if (kind == TK_EOF) return false;
        if (kind == '(' || kind == '[' || kind == '{') { ++groups; continue; }
        if (kind == ')' || kind == ']' || kind == '}') {
            if (!groups) return false;
            --groups; continue;
        }
        if (kind == TK_LET) { ++bindings; continue; }
        if (kind == TK_IN && bindings) { --bindings; continue; }
        if (!groups && !bindings) {
            if (kind == ':') return true;
            if (kind == ';') return false;
        }
    }
}
static bool while_infix_condition(Parser *p) {
    int first = peek(p).kind;
    if (!precedence(first)) return false;
    if (first != '+' && first != '-') return true;
    return while_condition_colon(p, p->at + 1);
}
static bool while_record_condition(Parser *p) {
    /* The first '{' can be a C block. Stop at its close before looking for a
       constructor tail; never borrow a colon from a later loop or declaration. */
    size_t at = p->at, braces = 0;
    do {
        int kind = p->tokens[at++].kind;
        if (kind == TK_EOF) return false;
        if (kind == '{') ++braces;
        if (kind == '}') --braces;
    } while (braces);
    int next = p->tokens[at].kind;
    return (next == ':' || next == '.' || next == '[' || next == TK_INC || next == TK_DEC || precedence(next)) &&
        while_condition_colon(p, at);
}
static bool if_expression_statement(Parser *p) {
    size_t at = p->at + 1;
    if (p->tokens[at].kind != '(') return true;
    /* Skip the first condition group and optional constructor/C block. A block
       cannot borrow 'then' from a later statement; no speculative AST is built. */
    for (unsigned part = 0; part < 2; ++part) {
        int open = part ? '{' : '(', close = part ? '}' : ')';
        if (p->tokens[at].kind != open) break;
        size_t depth = 0;
        do {
            int kind = p->tokens[at++].kind;
            if (kind == TK_EOF) return false;
            if (kind == open) ++depth;
            if (kind == close) --depth;
        } while (depth);
    }
    Parser tail = *p; tail.at = at;
    int next = peek(&tail).kind;
    bool postfix = next == '.' || next == '[' || next == TK_INC || next == TK_DEC;
    if (next != TK_THEN && !postfix && !precedence(next) && !application_argument(&tail)) return false;
    size_t groups = 0, bindings = 0, conditions = 0;
    for (;; ++at) {
        int kind = p->tokens[at].kind;
        if (kind == TK_EOF) return false;
        if (kind == '(' || kind == '[' || kind == '{') { ++groups; continue; }
        if (kind == ')' || kind == ']' || kind == '}') {
            if (!groups) return false;
            --groups; continue;
        }
        if (kind == TK_LET) { ++bindings; continue; }
        if (kind == TK_IN && bindings) { --bindings; continue; }
        if (kind == TK_IF) { ++conditions; continue; }
        if (kind == TK_THEN) {
            if (conditions) { --conditions; continue; }
            if (!groups && !bindings) return true;
        }
        if (kind == ';' && !groups && !bindings) return false;
    }
}
static Stmt *statement(Parser *p) {
    Token token = peek(p);
    enter(p->ctx, token);
    Stmt *s;
    if (take(p, '{')) {
        s = new_stmt(p, ST_BLOCK, token);
        Stmt **tail = &s->body;
        while (!take(p, '}')) {
            if (peek(p).kind == TK_EOF) token_fail(p->ctx, peek(p), "expected '}' before end of file");
            *tail = statement(p); tail = &(*tail)->next;
        }
    } else if (p->nix_calls && token.kind == TK_IF && if_expression_statement(p)) {
        s = new_stmt(p, ST_EXPR, token); s->expr = expression(p, 1);
        expect(p, ';', "expected ';' after expression");
    } else if (take(p, TK_IF)) {
        s = new_stmt(p, ST_IF, token); s->condition = condition(p); s->body = statement(p);
        if (take(p, TK_ELSE)) s->other = statement(p);
    } else if (take(p, TK_WHILE)) {
        s = new_stmt(p, ST_WHILE, token);
        if (p->nix_calls) {
            bool grouped = peek(p).kind == '(';
            s->condition = grouped ? condition(p) : expression(p, 1);
            if (grouped) {
                int kind = peek(p).kind;
                bool postfix = kind == '.' || kind == '[' || kind == TK_INC || kind == TK_DEC ||
                    (kind == '{' && while_record_condition(p));
                bool application = application_argument(p) && while_condition_colon(p, p->at);
                if (postfix || while_infix_condition(p) || application) {
                    if (postfix) s->condition = postfix_tail(p, s->condition);
                    s->condition = expression_tail(p, s->condition, 1);
                    grouped = false;
                }
            }
            /* A closing ')' does not select C syntax: ':' still introduces a Nix body. */
            if (!grouped || peek(p).kind == ':') {
                expect(p, ':', "expected ':' after while condition");
                if (peek(p).kind != TK_NAME || !token_equal(peek(p), (Token){.text = "do", .length = 2}))
                    token_fail(p->ctx, peek(p), "expected 'do' after while condition");
                ++p->at;
                if (peek(p).kind != '{') token_fail(p->ctx, peek(p), "expected '{' after 'do'");
            }
        } else s->condition = condition(p);
        s->body = statement(p);
    } else if (take(p, TK_FOR)) {
        if (p->nix_calls && peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == TK_IN) {
            s = range_for(p, token);
        } else {
            s = new_stmt(p, ST_FOR, token);
            expect(p, '(', "expected '(' after for");
            if (indexed_statement_start(p)) s->init = indexed_statement(p);
            else if (starts_decl(p)) {
                s->init = new_stmt(p, ST_DECL, peek(p)); s->init->decl = declaration(p, false);
            } else if (!take(p, ';')) {
                s->init = new_stmt(p, ST_EXPR, peek(p)); s->init->expr = expression(p, 1);
                expect(p, ';', "expected ';' after for initializer");
            }
            if (!take(p, ';')) {
                s->condition = expression(p, 1); expect(p, ';', "expected ';' after for condition");
            }
            if (!take(p, ')')) {
                s->step = expression(p, 1); expect(p, ')', "expected ')' after for step");
            }
            s->body = statement(p);
        }
    } else if (take(p, TK_RETURN)) {
        s = new_stmt(p, ST_RETURN, token);
        if (!take(p, ';')) { s->expr = expression(p, 1); expect(p, ';', "expected ';' after return"); }
    } else if (take(p, TK_YIELD)) {
        s = new_stmt(p, ST_YIELD, token);
        expect(p, ';', "expected ';' after yield");
    } else if (token.kind == TK_BREAK || token.kind == TK_CONTINUE) {
        ++p->at;
        s = new_stmt(p, token.kind == TK_BREAK ? ST_BREAK : ST_CONTINUE, token);
        expect(p, ';', "expected ';' after loop control statement");
    } else if (take(p, TK_SWITCH)) {
        s = new_stmt(p, ST_SWITCH, token);
        s->expr = condition(p);
        expect(p, '{', "expected '{' after switch condition");
        SwitchCase **tail = &s->cases;
        while (!take(p, '}')) {
            if (peek(p).kind == TK_EOF) token_fail(p->ctx, peek(p), "expected '}' before end of file");
            SwitchCase *label = allocate(p->ctx, sizeof(*label));
            label->token = peek(p);
            if (take(p, TK_CASE)) {
                label->expr = expression(p, 1);
                expect(p, ':', "expected ':' after case value");
            } else if (take(p, TK_DEFAULT)) {
                label->is_default = true;
                expect(p, ':', "expected ':' after default");
            } else token_fail(p->ctx, peek(p), "expected case or default label");
            Stmt **body = &label->body;
            while (peek(p).kind != TK_CASE && peek(p).kind != TK_DEFAULT && peek(p).kind != '}') {
                if (peek(p).kind == TK_EOF) token_fail(p->ctx, peek(p), "expected '}' before end of file");
                *body = statement(p); body = &(*body)->next;
            }
            *tail = label; tail = &label->next;
        }
    } else if (token.kind == TK_CASE || token.kind == TK_DEFAULT)
        token_fail(p->ctx, token, "case/default requires an enclosing switch body");
    else if (indexed_statement_start(p)) s = indexed_statement(p);
    else if (starts_decl(p)) {
        s = new_stmt(p, ST_DECL, token); s->decl = declaration(p, false);
    } else if (take(p, ';')) s = new_stmt(p, ST_EMPTY, token);
    else {
        s = new_stmt(p, ST_EXPR, token); s->expr = expression(p, 1);
        expect(p, ';', "expected ';' after expression");
    }
    leave(p->ctx);
    return s;
}

/* A name-first constant stops at '='; function signatures contain '->' or '()'. */
static bool nix_signature(Parser *p) {
    if (peek(p).kind != TK_NAME || p->tokens[p->at + 1].kind != ':') return false;
    size_t at = p->at + 2;
    if (p->tokens[at].kind == '(') return true;
    while (p->tokens[at].kind != TK_EOF && p->tokens[at].kind != '=' && p->tokens[at].kind != ';') {
        if (p->tokens[at].kind == TK_ARROW) return true;
        ++at;
    }
    return false;
}
static Function *nix_function(Parser *p, Ast *ast, Token scope, bool exported) {
    if (ast->function_count++ >= L_MAX_FUNCTIONS) token_fail(p->ctx, peek(p), "too many functions (maximum 256)");
    Function *fn = allocate(p->ctx, sizeof(*fn));
    fn->separate_signature = true;
    fn->module = ast->entry; fn->scope = scope; fn->exported = exported;
    fn->name = expect(p, TK_NAME, "expected function name");
    expect(p, ':', "expected ':' after function name");
    if (take(p, '(')) {
        expect(p, ')', "expected '()' for zero-parameter signature");
        expect(p, TK_ARROW, "expected '->' after '()'");
        fn->result = parse_type(p, &fn->result_name);
    } else {
        Token name = {0}; Type type = parse_type(p, &name);
        Decl **tail = &fn->parameters;
        while (take(p, TK_ARROW)) {
            if (++fn->parameter_count > L_MAX_SLOTS) token_fail(p->ctx, peek(p), "too many parameters");
            Decl *parameter = allocate(p->ctx, sizeof(*parameter));
            parameter->type = type; parameter->type_name = name;
            *tail = parameter; tail = &parameter->next;
            name = (Token){0}; type = parse_type(p, &name);
        }
        fn->result = type; fn->result_name = name;
    }
    expect(p, ';', "expected ';' after function signature");
    Token definition = expect(p, TK_NAME, "expected matching function definition after signature");
    if (!token_equal(definition, fn->name)) token_fail(p->ctx, definition, "function definition must match preceding signature");
    expect(p, '=', "expected '=' after function definition name");
    for (Decl *parameter = fn->parameters; parameter; parameter = parameter->next) {
        parameter->name = expect(p, TK_NAME, "expected parameter name from function signature");
        expect(p, ':', "expected ':' after lambda parameter");
    }
    p->nix_calls = true;
    if (peek(p).kind == TK_NAME && token_equal(peek(p), (Token){.text = "do", .length = 2}) &&
        p->tokens[p->at + 1].kind == '{') {
        ++p->at; fn->body = statement(p);
    } else {
        fn->body = new_stmt(p, ST_BLOCK, peek(p));
        fn->body->body = new_stmt(p, ST_RETURN, peek(p));
        fn->body->body->expr = expression(p, 1);
    }
    p->nix_calls = false;
    expect(p, ';', "expected ';' after function definition");
    return fn;
}

static void declarations(Parser *p, Ast *ast, Token scope, bool nested) {
    Function **tail = &ast->functions;
    while (*tail) tail = &(*tail)->next;
    while (peek(p).kind != TK_EOF && peek(p).kind != '}') {
        Token token = peek(p);
        bool exported = take(p, TK_PUB);
        bool name_namespace = peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == '=' &&
            p->tokens[p->at + 2].kind == TK_NAMESPACE;
        if (name_namespace || take(p, TK_NAMESPACE)) {
            if (exported) token_fail(p->ctx, token, "namespaces do not change declaration visibility");
            Token name = expect(p, TK_NAME, "expected namespace name");
            if (name_namespace) p->at += 2; /* '=' and 'namespace' were checked by lookahead. */
            name = join_name(p->ctx, scope, name, "::");
            Namespace *ns = allocate(p->ctx, sizeof(*ns)); ns->name = name;
            ns->next = ast->entry->namespaces; ast->entry->namespaces = ns;
            expect(p, '{', "expected '{' after namespace name");
            enter(p->ctx, token); declarations(p, ast, name, true); leave(p->ctx);
            if (name_namespace) expect(p, ';', "expected ';' after namespace binding");
            while (*tail) tail = &(*tail)->next;
            continue;
        }
        if (peek(p).kind == TK_MODULE || peek(p).kind == TK_IMPORT)
            token_fail(p->ctx, peek(p), "module and import declarations must precede other declarations");
        if (peek(p).kind == TK_YIELD) token_fail(p->ctx, peek(p), "yield is a statement and requires a function body");
        bool name_enum = peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == '=' &&
            p->tokens[p->at + 2].kind == TK_ENUM;
        if (name_enum || take(p, TK_ENUM)) {
            if (ast->enum_count++ == L_MAX_ENUMS) token_fail(p->ctx, token, "too many enums (maximum 256)");
            Enum *enumeration = allocate(p->ctx, sizeof(*enumeration));
            enumeration->module = ast->entry; enumeration->scope = scope; enumeration->exported = exported;
            enumeration->name = expect(p, TK_NAME, "expected enum name");
            if (name_enum) p->at += 2; /* '=' and 'enum' were checked by lookahead. */
            expect(p, '{', "expected '{' after enum name");
            Global **members = &enumeration->members;
            if (!take(p, '}')) {
                do {
                    if (enumeration->member_count++ == L_MAX_MEMBERS) token_fail(p->ctx, peek(p), "too many enum members (maximum 1024)");
                    Global *member = allocate(p->ctx, sizeof(*member));
                    member->name = expect(p, TK_NAME, "expected enum member name");
                    member->module = ast->entry; member->exported = exported;
                    member->scope = join_name(p->ctx, scope, enumeration->name, "::");
                    if (take(p, '=')) member->value = expression(p, 1);
                    *members = member; members = &member->next;
                    if (name_enum) expect(p, ';', "expected ';' after enum member");
                    else if (!take(p, ',')) break;
                    if (peek(p).kind == '}') break;
                } while (true);
                expect(p, '}', "expected '}' after enum members");
            }
            expect(p, ';', "expected ';' after enum declaration");
            Enum **enums = &ast->enums;
            while (*enums) enums = &(*enums)->next;
            *enums = enumeration;
            continue;
        }
        bool name_record = peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == '=' &&
            p->tokens[p->at + 2].kind == TK_NAME &&
            token_equal(p->tokens[p->at + 2], (Token){.text = "record", .length = 6});
        if (name_record || take(p, TK_STRUCT)) {
            if (ast->struct_count++ == L_MAX_STRUCTS) token_fail(p->ctx, token, "too many structs (maximum 256)");
            Struct *record = allocate(p->ctx, sizeof(*record));
            record->module = ast->entry; record->scope = scope; record->exported = exported;
            record->is_record = name_record;
            record->name = expect(p, TK_NAME, "expected struct name");
            if (name_record) p->at += 2; /* '=' and contextual 'record' were checked by lookahead. */
            expect(p, '{', "expected '{' after struct name");
            Field **fields = &record->fields;
            while (!take(p, '}')) {
                if (record->field_count++ == L_MAX_FIELDS) token_fail(p->ctx, peek(p), "too many struct fields (maximum 64)");
                Field *field = allocate(p->ctx, sizeof(*field));
                if (name_record) {
                    field->name = expect(p, TK_NAME, "expected record field name");
                    expect(p, ':', "expected ':' after record field name");
                    field->type = parse_type(p, &field->type_name);
                } else {
                    field->type = parse_type(p, &field->type_name);
                    field->name = expect(p, TK_NAME, "expected struct field name");
                }
                expect(p, ';', "expected ';' after scalar struct field");
                *fields = field; fields = &field->next;
            }
            expect(p, ';', "expected ';' after struct declaration");
            Struct **records = &ast->structs;
            while (*records) records = &(*records)->next;
            *records = record;
            continue;
        }
        bool name_alias = peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == '=' &&
            p->tokens[p->at + 2].kind == TK_NAME &&
            token_equal(p->tokens[p->at + 2], (Token){.text = "alias", .length = 5});
        if (name_alias || take(p, TK_USING)) {
            if (ast->alias_count++ == L_MAX_ALIASES) token_fail(p->ctx, token, "too many type aliases (maximum 1024)");
            TypeAlias *alias = allocate(p->ctx, sizeof(*alias));
            alias->module = ast->entry; alias->scope = scope; alias->exported = exported;
            alias->name = expect(p, TK_NAME, "expected type alias name");
            expect(p, '=', "expected '=' after type alias name");
            if (name_alias) ++p->at; /* Contextual 'alias' was checked by lookahead. */
            alias->type = parse_type(p, &alias->target_name);
            expect(p, ';', "expected ';' after type alias");
            TypeAlias **aliases = &ast->aliases;
            while (*aliases) aliases = &(*aliases)->next;
            *aliases = alias;
            continue;
        }
        if (nix_signature(p)) {
            Function *fn = nix_function(p, ast, scope, exported);
            *tail = fn; tail = &fn->next;
            continue;
        }
        bool is_static = take(p, TK_STATIC);
        bool name_first = !is_static && peek(p).kind == TK_NAME && p->tokens[p->at + 1].kind == ':';
        if (name_first || is_static || take(p, TK_CONST)) {
            if (is_static) {
                if (ast->static_count++ == L_MAX_GLOBALS) token_fail(p->ctx, token, "too many static globals (maximum 1024)");
            } else if (ast->constant_count++ == L_MAX_CONSTANTS) token_fail(p->ctx, token, "too many module constants (maximum 1024)");
            Global *constant = allocate(p->ctx, sizeof(*constant));
            constant->module = ast->entry; constant->scope = scope; constant->exported = exported;
            constant->is_static = is_static;
            constant->name_first = name_first;
            if (name_first) {
                constant->name = p->tokens[p->at];
                p->at += 2; /* The unqualified name and ':' were checked by lookahead. */
                constant->type = parse_type(p, &constant->type_name);
            } else {
                constant->type = parse_type(p, &constant->type_name);
                constant->name = expect(p, TK_NAME, is_static ? "expected static storage name" : "expected module constant name");
            }
            if (is_static && take(p, '[')) {
                constant->length = expression(p, 1);
                expect(p, ']', "expected ']' after static array length");
                if (peek(p).kind == '=') token_fail(p->ctx, peek(p), "static arrays initialize to zero and cannot have an initializer");
            } else {
                expect(p, '=', is_static ? "static storage requires a scalar constant initializer" : "module constants require a scalar initializer");
                constant->value = expression(p, 1);
            }
            expect(p, ';', is_static ? "expected ';' after static declaration" : "expected ';' after module constant");
            Global **constants = &ast->globals;
            while (*constants) constants = &(*constants)->next;
            *constants = constant;
            continue;
        }
        bool is_extern = take(p, TK_EXTERN);
        if (ast->function_count++ >= L_MAX_FUNCTIONS) token_fail(p->ctx, peek(p), "too many functions (maximum 256)");
        Function *fn = allocate(p->ctx, sizeof(*fn));
        fn->module = ast->entry; fn->scope = scope; fn->exported = exported;
        fn->is_extern = is_extern;
        fn->result = parse_type(p, &fn->result_name);
        fn->name = expect(p, TK_NAME, "expected function name");
        expect(p, '(', "expected '(' after function name");
        Decl **param = &fn->parameters;
        if (!take(p, ')')) {
            do {
                if (++fn->parameter_count > L_MAX_SLOTS) token_fail(p->ctx, peek(p), "too many parameters");
                *param = declaration(p, true); param = &(*param)->next;
            } while (take(p, ','));
            expect(p, ')', "expected ')' after parameters");
        }
        if (is_extern) expect(p, ';', "expected ';' after extern declaration");
        else if (peek(p).kind != '{') token_fail(p->ctx, peek(p), "expected function body");
        if (!is_extern) fn->body = statement(p);
        *tail = fn; tail = &fn->next;
    }
    if (nested) expect(p, '}', "expected '}' after namespace");
    else expect(p, TK_EOF, "unexpected '}' at module scope");
}
Ast *parse(Context *ctx, Token *tokens, size_t count) {
    Parser p = { ctx, tokens, 0, count, false, 0 };
    Ast *ast = allocate(ctx, sizeof(*ast));
    ast->entry = ast->modules = allocate(ctx, sizeof(*ast->entry));
    ast->entry->path = ctx->filename; ast->entry->package = "";
    expect(&p, TK_MODULE, "each source file must begin with exactly one module declaration");
    ast->entry->name = name_path(&p, '.');
    ast->entry->qualifier = namespace_path(ctx, ast->entry->name);
    expect(&p, ';', "expected ';' after module declaration");
    Import **tail = &ast->entry->imports;
    uint32_t imports = 0;
    while (take(&p, TK_IMPORT)) {
        if (++imports > L_MAX_IMPORTS) token_fail(ctx, peek(&p), "too many imports");
        Import *item = allocate(ctx, sizeof(*item));
        item->name = name_path(&p, '.');
        item->qualifier = namespace_path(ctx, item->name);
        if (take(&p, TK_AS)) item->alias = expect(&p, TK_NAME, "expected module alias");
        else if (take(&p, TK_SCOPE)) {
            expect(&p, '{', "selective imports require '{'; wildcard imports are not supported");
            ImportName **names = &item->names;
            do {
                ImportName *name = allocate(ctx, sizeof(*name));
                name->name = name_path(&p, TK_SCOPE); name->binding = leaf_name(name->name);
                if (take(&p, TK_AS)) name->binding = expect(&p, TK_NAME, "expected selective import alias");
                *names = name; names = &name->next;
                if (!take(&p, ',')) break;
                if (peek(&p).kind == '}') break;
            } while (true);
            expect(&p, '}', "expected '}' after selective imports");
        }
        expect(&p, ';', "expected ';' after import");
        *tail = item; tail = &item->next;
    }
    declarations(&p, ast, (Token){.text = ""}, false);
    ast->entry->functions = ast->functions;
    ast->entry->globals = ast->globals;
    ast->entry->aliases = ast->aliases;
    ast->entry->structs = ast->structs;
    ast->entry->enums = ast->enums;
    return ast;
}
