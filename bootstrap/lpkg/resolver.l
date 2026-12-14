// Resolve a filesystem snapshot to an existing compiler manifest.
// Wire format: u16 package count; then name, prefix, source path, and direct
// dependency IDs per package. Strings and lists have u16 lengths; all u16s are
// little-endian. Package 0 is the entry package.
module lpkg.resolver;

import std.io as io;

const int max_packages = 256;
const int max_edges = 1024;
const int max_text = 65535;
const int max_name = 128;
const int max_prefix = 255;
const int name = 0;
const int prefix = 1;
const int path = 2;

static byte text[max_text];
static int starts[max_packages * 3];
static int lengths[max_packages * 3];
static int hashes[max_packages * 3];
static int used = 0;
static int edges[max_edges];
static int first[max_packages + 1];
static int stack[max_packages];
static int next_edge[max_packages];
static int colors[max_packages];

int error(string reason) {
    io::write_error("lpkg: ");
    io::write_error(reason);
    io::write_error("\n");
    return 65;
}

int read_number() {
    int lo = io::read_byte();
    int hi = io::read_byte();
    if (hi < 0 || lo < 0) return -1;
    return lo + 256 * hi;
}

bool read_text(int field) {
    int length = read_number();
    if (length <= 0 || length > max_text - used) return false;
    starts[field] = used;
    lengths[field] = length;
    int hash = 0;
    for (int i = 0; i < length; i++) {
        int c = io::read_byte();
        if (c <= 0) return false;
        text[used++] = byte(c);
        hash = (hash * 33 + c) % 65521;
    }
    hashes[field] = hash;
    return true;
}

bool same(int a, int b) {
    if (hashes[a] != hashes[b] || lengths[a] != lengths[b]) return false;
    for (int i = 0; i < lengths[a]; i++) {
        if (text[starts[a] + i] != text[starts[b] + i]) return false;
    }
    return true;
}

bool letter(int c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

bool identifier(int field, bool module_prefix) {
    bool initial = true;
    for (int i = 0; i < lengths[field]; i++) {
        int c = int(text[starts[field] + i]);
        if (initial) {
            if (!letter(c)) return false;
            initial = false;
        } else if (module_prefix && c == 46) {
            initial = true;
        } else if (!letter(c) && !(c >= 48 && c <= 57) && (module_prefix || c != 45)) {
            return false;
        }
    }
    return !initial;
}

int read_graph(int count) {
    for (int i = 0; i < count; i++) {
        int field = i * 3;
        if (!read_text(field + name) || !read_text(field + prefix) || !read_text(field + path)) {
            return error("invalid package snapshot text");
        }
        if (lengths[field + name] > max_name || !identifier(field + name, false)) {
            return error("invalid package name");
        }
        if (lengths[field + prefix] > max_prefix || !identifier(field + prefix, true)) {
            return error("invalid module prefix");
        }
        for (int j = 0; j < i; j++) {
            if (same(field + name, j * 3 + name)) return error("duplicate package name");
            if (same(field + prefix, j * 3 + prefix)) return error("duplicate module prefix");
        }

        int links = read_number();
        if (links < 0 || links > max_edges - first[i]) return error("invalid dependency count");
        int end = first[i] + links;
        for (int edge = first[i]; edge < end; edge++) {
            int dependency = read_number();
            if (dependency < 0 || dependency >= count) return error("invalid package dependency");
            for (int previous = first[i]; previous < edge; previous++) {
                if (edges[previous] == dependency) return error("duplicate package dependency");
            }
            edges[edge] = dependency;
        }
        first[i + 1] = end;
        next_edge[i] = first[i];
    }
    if (io::read_byte() != -1) return error("trailing data in package snapshot");
    return 0;
}

int check_graph(int count) {
    // Iterative DFS keeps VM call depth independent of dependency depth.
    int depth = 1;
    int visited = 0;
    stack[0] = 0;
    colors[0] = 1;
    while (depth > 0) {
        int package = stack[depth - 1];
        if (next_edge[package] == first[package + 1]) {
            colors[package] = 2;
            visited++;
            depth--;
            continue;
        }
        int dependency = edges[next_edge[package]++];
        if (colors[dependency] == 1) return error("package dependency cycle");
        if (colors[dependency] == 0) {
            colors[dependency] = 1;
            stack[depth++] = dependency;
        }
    }
    if (visited != count) return error("unreachable package in snapshot");
    return 0;
}

int hex(int digit) {
    if (digit < 10) return 48 + digit;
    return 97 + digit - 10;
}

void write_text(int field) {
    io::write_byte(byte(34));
    for (int i = 0; i < lengths[field]; i++) {
        int c = int(text[starts[field] + i]);
        if (c == 34 || c == 92) {
            io::write_byte(byte(92));
        } else if (c < 32) {
            io::write_string("\\u00");
            io::write_byte(byte(hex(c / 16)));
            c = hex(c % 16);
        }
        io::write_byte(byte(c));
    }
    io::write_byte(byte(34));
}

void emit(int count) {
    io::write_string("{\"version\":1,\"package\":");
    write_text(name);
    io::write_string(",\"module_roots\":[");
    for (int i = 0; i < count; i++) {
        if (i != 0) io::write_byte(byte(44));
        io::write_string("{\"package\":");
        write_text(i * 3 + name);
        io::write_string(",\"prefix\":");
        write_text(i * 3 + prefix);
        io::write_string(",\"path\":");
        write_text(i * 3 + path);
        io::write_byte(byte(125));
    }
    io::write_string("],\"dependencies\":[");
    bool comma = false;
    for (int i = 0; i < count; i++) {
        for (int edge = first[i]; edge < first[i + 1]; edge++) {
            if (comma) io::write_byte(byte(44));
            comma = true;
            io::write_string("{\"from\":");
            write_text(i * 3 + name);
            io::write_string(",\"to\":");
            write_text(edges[edge] * 3 + name);
            io::write_byte(byte(125));
        }
    }
    io::write_string("]}\n");
}

int main() {
    int count = read_number();
    if (count < 1 || count > max_packages) return error("invalid package count");
    int status = read_graph(count);
    if (status != 0) return status;
    status = check_graph(count);
    if (status != 0) return status;
    emit(count);
    return 0;
}
