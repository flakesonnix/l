// Shared declaration namespace and file-local import bindings. Name text is
// retained across the lexer/AST replay of successive modules.
module l.compiler.symbols;

import l.compiler.lexer as lexer;
import l.compiler.expressions as expressions;
import l.compiler.headers as headers;
import l.compiler.project as project;
import l.compiler.diagnostics as diag;

pub const int Function = 1;
pub const int Value = 2;
pub const int Record = 3;
pub const int Alias = 4;
pub const int max_records = 256;
pub const int max_values = 1024;
pub const int max_aliases = 1024;
pub const int buckets = 2053;
const int max_symbols = 256 + max_values + max_records + max_aliases;

static byte names[lexer::capacity];
static int offsets[max_symbols];
static int starts[max_symbols];
static int lengths[max_symbols];
static int owners[max_symbols];
static int kinds[max_symbols];
static int indexes[max_symbols];
static bool exported[max_symbols];
static int heads[buckets];
static int links[max_symbols];
static int count = 0;
static int used = 0;
static int module_id = -1;

// Each import binding is a module alias or a resolved selective import.
static int import_first = -1;
static int import_count = 0;
static int import_names[headers::max_nodes];
static int import_modules[headers::max_nodes];
static int import_symbols[headers::max_nodes];
static int import_heads[buckets];
static int import_buckets[headers::max_nodes];
static int import_links[headers::max_nodes];

pub bool matches(int a, int b, int length) {
    for (int i = 0; i < length; i++) {
        if (lexer::source_byte(a + i) != lexer::source_byte(b + i)) return false;
    }
    return true;
}

pub int bucket_at(int start, int length) {
    int hash = 0;
    for (int i = 0; i < length; i++) hash = (hash * 131 + lexer::source_byte(start + i)) % buckets;
    return hash;
}

int find(int owner, int start, int length, int bucket) {
    for (int id = heads[bucket] - 1; id >= 0; id = links[id] - 1) {
        if (owners[id] != owner || lengths[id] != length) continue;
        int i = 0;
        while (i < length && int(names[offsets[id] + i]) == lexer::source_byte(start + i)) i++;
        if (i == length) return id;
    }
    return -1;
}

int find_import(int start, int length, int bucket) {
    for (int id = import_heads[bucket] - 1; id >= 0; id = import_links[id] - 1) {
        headers::Node name = headers::node(import_names[id]);
        if (name.length == length && matches(start, name.start, length)) return id;
    }
    return -1;
}

pub void begin_file(int owner) {
    module_id = owner;
    import_first = -1;
    for (int i = 0; i < import_count; i++) import_heads[import_buckets[i]] = 0;
    import_count = 0;
}

pub void reset() {
    begin_file(-1);
    for (int i = 0; i < buckets; i++) heads[i] = 0;
    count = 0;
    used = 0;
}

pub int declare(expressions::Node name, int kind, int index, bool public_name) {
    int bucket = bucket_at(name.start, name.length);
    if (find(module_id, name.start, name.length, bucket) != -1) {
        diag::reject(diag::Error::Duplicate, name);
        return -1;
    }
    if (count == max_symbols || name.length > lexer::capacity - used) {
        diag::reject(diag::Error::Limit, name);
        return -1;
    }
    int id = count++;
    offsets[id] = used;
    starts[id] = name.start;
    lengths[id] = name.length;
    owners[id] = module_id;
    kinds[id] = kind;
    indexes[id] = index;
    exported[id] = public_name;
    links[id] = heads[bucket];
    heads[bucket] = id + 1;
    for (int i = 0; i < name.length; i++) names[used++] = byte(lexer::source_byte(name.start + i));
    return id;
}

pub int kind_at(int id) { return kinds[id]; }
pub int index_at(int id) { return indexes[id]; }
pub bool is_public(int id) { return exported[id]; }
pub int name_start(int id) { return starts[id]; }
pub int name_length(int id) { return lengths[id]; }
pub int name_byte(int id, int index) { return int(names[offsets[id] + index]); }

int visible(int owner, int start, int length, int line, int column) {
    int id = find(owner, start, length, bucket_at(start, length));
    if (id == -1) diag::reject_at(diag::Error::Name, start, length, line, column);
    else if (!exported[id]) diag::reject_at(diag::Error::Private, start, length, line, column);
    if (!diag::ok()) return -1;
    return id;
}

// Match the complete dotted import prefix against the qualified name.
int qualified_member(int name_id, int path) {
    while (path != -1) {
        if (name_id == -1) return -1;
        expressions::Node name = expressions::node(name_id);
        headers::Node prefix = headers::node(path);
        if (name.length != prefix.length || !matches(name.start, prefix.start, name.length)) return -1;
        name_id = name.right;
        path = prefix.next;
    }
    if (name_id == -1 || expressions::node(name_id).right != -1) return -1;
    return name_id;
}

pub int resolve(int id) {
    expressions::Node name = expressions::node(id);
    if (name.kind != expressions::kind::Name || (module_id < 0 && name.right != -1)) {
        diag::reject(diag::Error::Unsupported, name);
        return -1;
    }
    int bucket = bucket_at(name.start, name.length);
    int declaration = find(module_id, name.start, name.length, bucket);
    if (declaration != -1) {
        if (name.right == -1) return declaration;
    } else {
        int binding = find_import(name.start, name.length, bucket);
        if (name.right == -1) {
            if (binding != -1 && import_symbols[binding] != -1) return import_symbols[binding];
        } else if (binding != -1) {
            expressions::Node member = expressions::node(name.right);
            if (import_modules[binding] != -1 && member.right == -1) {
                return visible(import_modules[binding], member.start, member.length, member.line, member.column);
            }
        } else {
            int position = 0;
            for (int item = import_first; item != -1; item = headers::node(item).next) {
                headers::Node imported = headers::node(item);
                if (imported.alias == -1 && imported.items == -1) {
                    int member_id = qualified_member(id, imported.path);
                    if (member_id != -1) {
                        expressions::Node member = expressions::node(member_id);
                        return visible(project::target_at(module_id, position),
                            member.start, member.length, member.line, member.column);
                    }
                }
                position++;
            }
        }
    }
    diag::reject(diag::Error::Name, name);
    return -1;
}

void bind_import(int name_id, int owner, int symbol) {
    headers::Node name = headers::node(name_id);
    int bucket = bucket_at(name.start, name.length);
    if (find_import(name.start, name.length, bucket) != -1 ||
        (owner != -1 && find(module_id, name.start, name.length, bucket) != -1)) {
        diag::reject_at(diag::Error::Import, name.start, name.length, name.line, name.column);
        return;
    }
    import_names[import_count] = name_id;
    import_modules[import_count] = owner;
    import_buckets[import_count] = bucket;
    import_links[import_count] = import_heads[bucket];
    import_heads[bucket] = import_count + 1;
    import_symbols[import_count++] = symbol;
}

pub void bind_imports(int first) {
    import_first = first;
    int position = 0;
    for (int id = first; id != -1 && diag::ok(); id = headers::node(id).next) {
        headers::Node imported = headers::node(id);
        int target = project::target_at(module_id, position++);
        if (imported.alias != -1) bind_import(imported.alias, target, -1);
        for (int item = imported.items; item != -1; item = headers::node(item).next) {
            headers::Node selection = headers::node(item);
            headers::Node name = headers::node(selection.path);
            if (name.next != -1) {
                diag::reject_at(diag::Error::Unsupported, name.start, name.length, name.line, name.column);
                return;
            }
            int symbol = visible(target, name.start, name.length, name.line, name.column);
            if (!diag::ok()) return;
            int binding = selection.alias;
            if (binding == -1) binding = selection.path;
            bind_import(binding, -1, symbol);
            if (!diag::ok()) return;
        }
    }
}
