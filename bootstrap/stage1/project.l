// Reachable module discovery and dependency ordering. The host resolves paths
// against explicit roots and supplies immutable source snapshots over stdio.
module l.compiler.project;

import l.compiler.provisional.lexer as lexer;
import l.compiler.provisional.headers as headers;
import std.io as io;

const int max_modules = 256;
const int max_edges = 4096;

pub enum Error { None, Source, Import, Declaration, Limit, Cycle, Input };
pub struct Diagnostic { Error kind; int module_id; int start; int length; int line; int column; };

static int starts[max_modules + 1];
static int targets[max_edges];
static int lines[max_edges];
static int columns[max_edges];
static int offsets[max_edges];
static int order[max_modules];
static int states[max_modules];
static int stack[max_modules];
static int cursors[max_modules];
static int cycle_start = 0;
static int cycle_end = 0;
static int cycle_target = 0;
static int count = 0;
static int edges = 0;
static Error failure = Error::None;
static int failed_module = 0;
static int failed_start = 0;
static int failed_length = 0;
static int failed_line = 1;
static int failed_column = 1;

bool reject(Error kind, int module_id, int start, int length, int line, int column) {
    failure = kind;
    failed_module = module_id;
    failed_start = start;
    failed_length = length;
    failed_line = line;
    failed_column = column;
    return false;
}

// Private transport: 0 starts the final bytecode stream, 1 resolves a dotted
// import, 2 reads source by ID, 3 checks the declared path, 4 describes a cycle,
// 5 attributes a diagnostic. Numeric fields are unsigned little-endian u16.
void send(int value) {
    io::write_byte(byte(value % 256));
    io::write_byte(byte(value / 256));
}
int receive() {
    int lo = io::read_byte();
    int hi = io::read_byte();
    if (lo == -1 || hi == -1) return -1;
    return lo + 256 * hi;
}

void send_path(int path) {
    int size = 0;
    for (int id = path; id != -1; id = headers::node(id).next) {
        if (id != path) size++;
        size = size + headers::node(id).length;
    }
    send(size);
    for (int id = path; id != -1; id = headers::node(id).next) {
        if (id != path) io::write_byte(byte(46));
        headers::Node part = headers::node(id);
        for (int i = 0; i < part.length; i++) io::write_byte(byte(lexer::source_byte(part.start + i)));
    }
}

pub bool load(int module_id) {
    io::write_byte(byte(2));
    send(module_id);
    int size = receive();
    if (size == -1) return false;
    lexer::reset();
    for (int i = 0; i < size; i++) {
        int value = io::read_byte();
        if (value == -1 || !lexer::append(byte(value))) return false;
    }
    return true;
}

bool scan(int module_id) {
    if (!load(module_id)) return reject(Error::Input, module_id, 0, 0, 1, 1);
    int root = headers::parse_prefix();
    if (root == -1) {
        headers::Diagnostic at = headers::diagnostic();
        return reject(Error::Source, module_id, at.start, at.length, at.line, at.column);
    }
    headers::Node header = headers::node(root);
    io::write_byte(byte(3));
    send(module_id);
    send_path(header.path);
    if (io::read_byte() != 1) {
        return reject(Error::Declaration, module_id, header.start, header.length, header.line, header.column);
    }

    starts[module_id] = edges;
    for (int id = header.items; id != -1; id = headers::node(id).next) {
        headers::Node item = headers::node(id);
        if (edges == max_edges) {
            return reject(Error::Limit, module_id, item.start, item.length, item.line, item.column);
        }
        io::write_byte(byte(1));
        send(module_id);
        send_path(item.path);
        int target = receive();
        if (target < 0 || target == 65535) {
            return reject(Error::Import, module_id, item.start, item.length, item.line, item.column);
        }
        if (target >= max_modules || target > count) {
            return reject(Error::Limit, module_id, item.start, item.length, item.line, item.column);
        }
        if (target == count) count++;
        targets[edges] = target;
        lines[edges] = item.line;
        columns[edges] = item.column;
        offsets[edges++] = item.start;
    }
    starts[module_id + 1] = edges;
    return true;
}

bool sort() {
    for (int i = 0; i < count; i++) states[i] = 0;
    states[0] = 1;
    stack[0] = 0;
    cursors[0] = starts[0];
    int depth = 1;
    int finished = 0;
    while (depth > 0) {
        int top = depth - 1;
        int module_id = stack[top];
        int edge = cursors[top];
        if (edge == starts[module_id + 1]) {
            states[module_id] = 2;
            order[finished++] = module_id;
            depth--;
        } else {
            cursors[top]++;
            int target = targets[edge];
            if (states[target] == 1) {
                cycle_start = 0;
                while (stack[cycle_start] != target) cycle_start++;
                cycle_end = depth;
                cycle_target = target;
                return reject(Error::Cycle, module_id, offsets[edge], 6, lines[edge], columns[edge]);
            }
            if (states[target] == 0) {
                states[target] = 1;
                stack[depth] = target;
                cursors[depth++] = starts[target];
            }
        }
    }
    return true;
}

pub int discover() {
    count = 1; // The host pre-registers the entry as ID 0.
    edges = 0;
    failure = Error::None;
    for (int id = 0; id < count; id++) if (!scan(id)) return -1;
    if (!sort()) return -1;
    return count;
}

pub int module_at(int index) { return order[index]; }
pub int target_at(int module_id, int index) { return targets[starts[module_id] + index]; }
pub Diagnostic diagnostic() {
    return Diagnostic{failure, failed_module, failed_start, failed_length, failed_line, failed_column};
}
pub string error_message(Error error) {
    switch (error) {
        case Error::Source: return "invalid module header";
        case Error::Import: return "cannot resolve import";
        case Error::Declaration: return "module declaration does not match its resolved path";
        case Error::Limit: return "module graph limit exceeded";
        case Error::Cycle: return "module dependency cycle";
        default: return "cannot read module source";
    }
}
pub void report_cycle() {
    io::write_byte(byte(4));
    send(cycle_end - cycle_start + 1);
    for (int i = cycle_start; i < cycle_end; i++) send(stack[i]);
    send(cycle_target);
}
pub void attribute_error(int module_id) {
    io::write_byte(byte(5));
    send(module_id);
}
