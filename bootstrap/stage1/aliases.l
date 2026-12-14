// Transparent aliases resolve to an existing scalar or nominal VM type ID.
module l.compiler.aliases;

import l.compiler.provisional.expressions as expressions;
import l.compiler.symbols as symbols;
import l.compiler.scalar as scalar;
import l.compiler.diagnostics as diag;

const int max_aliases = symbols::max_aliases;
const int visiting = -1;
static int definitions[max_aliases];
static int types[max_aliases]; // Void = pending; positive = resolved.
static bool exported[max_aliases];
static bool private_records[max_aliases];
static int path[max_aliases];
static int count = 0;
static int first = 0;

pub void reset() { count = 0; first = 0; }
pub void begin_file() { first = count; }

pub void declare(expressions::Node name, int definition, bool public_name) {
    if (count == max_aliases) { diag::reject(diag::Error::Limit, name); return; }
    if (symbols::declare(name, symbols::Alias, count, public_name) == -1) return;
    definitions[count] = definition;
    exported[count] = public_name;
    types[count++] = scalar::Void;
}

pub int type_at(int alias) { return types[alias]; }

pub void resolve_file() {
    // Each alias has at most one outgoing edge. Use an explicit DFS path so
    // long chains don't consume VM call frames. Imported aliases are memoized:
    // their AST node IDs no longer refer to the current source.
    for (int root = first; root < count && diag::ok(); root++) {
        if (types[root] != scalar::Void) continue;
        int depth = 0;
        int alias = root;
        int type = scalar::Void;
        bool private_record = false;
        while (true) {
            types[alias] = visiting;
            path[depth++] = alias;
            int id = definitions[alias];
            expressions::Node target = expressions::node(id);
            if (target.kind != expressions::kind::Type || target.value != expressions::type_kind::Named) {
                type = scalar::annotation(id);
                if (!diag::ok()) return;
                break;
            }
            int symbol = symbols::resolve(target.left);
            if (!diag::ok()) return;
            int kind = symbols::kind_at(symbol);
            if (kind == symbols::Record) {
                type = symbols::index_at(symbol);
                private_record = !symbols::is_public(symbol);
                break;
            }
            if (kind != symbols::Alias) { diag::reject(diag::Error::RecordType, target); return; }
            alias = symbols::index_at(symbol);
            type = types[alias];
            if (type == visiting) { diag::reject(diag::Error::AliasCycle, target); return; }
            if (type != scalar::Void) {
                private_record = private_records[alias];
                break;
            }
        }
        while (depth > 0) {
            depth--;
            int resolved = path[depth];
            if (private_record && exported[resolved]) {
                diag::reject(diag::Error::AliasExposure, expressions::node(definitions[resolved]));
                return;
            }
            private_records[resolved] = private_record;
            types[resolved] = type;
        }
    }
}

pub int annotation(int id) {
    expressions::Node type = expressions::node(id);
    if (type.kind != expressions::kind::Type || type.value != expressions::type_kind::Named) {
        return scalar::annotation(id);
    }
    int symbol = symbols::resolve(type.left);
    if (!diag::ok()) return scalar::Void;
    int kind = symbols::kind_at(symbol);
    if (kind == symbols::Record) return symbols::index_at(symbol);
    if (kind == symbols::Alias) return type_at(symbols::index_at(symbol));
    diag::reject(diag::Error::RecordType, type);
    return scalar::Void;
}
