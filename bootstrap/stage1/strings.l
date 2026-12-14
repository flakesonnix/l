// Project-wide interning of decoded literal bytes. The AST is replayed per
// module, so only the pool and its handles survive into the next module.
module l.compiler.strings;

import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.expressions as expressions;
import l.compiler.diagnostics as diag;

const int max_entries = 1024;
const int max_bytes = lexer::capacity;
const int buckets = 2053;

static byte bytes[max_bytes];
static int starts[max_entries];
static int lengths[max_entries];
static int heads[buckets];
static int links[max_entries];
static int literals[expressions::max_nodes];
static int used = 0;
static int entries = 0;

pub void reset() {
    used = 0;
    entries = 0;
    for (int i = 0; i < buckets; i++) heads[i] = 0;
}

bool matches(int id, int start, int length) {
    for (int i = 0; i < length; i++) {
        if (expressions::text_byte(id, i) != int(bytes[start + i])) return false;
    }
    return true;
}

int intern(int id, expressions::Node node) {
    int hash = 0;
    for (int i = 0; i < node.text_length; i++) {
        hash = (hash * 131 + expressions::text_byte(id, i)) % buckets;
    }
    for (int entry = heads[hash] - 1; entry >= 0; entry = links[entry] - 1) {
        if (lengths[entry] == node.text_length && matches(id, starts[entry], node.text_length)) return entry;
    }
    if (entries == max_entries || node.text_length > max_bytes - used) {
        diag::reject(diag::Error::StringLimit, node);
        return -1;
    }
    int entry = entries++;
    starts[entry] = used;
    lengths[entry] = node.text_length;
    links[entry] = heads[hash];
    heads[hash] = entry + 1;
    for (int i = 0; i < node.text_length; i++) bytes[used++] = byte(expressions::text_byte(id, i));
    return entry;
}

pub void collect() {
    int count = expressions::node_count();
    for (int id = 0; id < count && diag::ok(); id++) {
        expressions::Node node = expressions::node(id);
        if (node.kind == expressions::kind::Text) literals[id] = intern(id, node);
    }
}

pub int literal(int id) { return literals[id]; }
pub int count() { return entries; }
pub int length(int id) { return lengths[id]; }
pub int byte_at(int id, int index) { return int(bytes[starts[id] + index]); }

pub bool check_property(expressions::Node node) {
    string property = "length";
    if (node.length == property.length) {
        int i = 0;
        while (i < property.length && lexer::source_byte(node.start + i) == int(property[i])) i++;
        if (i == property.length) return true;
    }
    diag::reject(diag::Error::StringProperty, node);
    return false;
}
