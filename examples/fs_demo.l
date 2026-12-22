/*
 * Requires CLI std.fs bindings (`l run` binds them; embedders via
 * l_bind_host("stdlib::std::fs::...")).
 *
 * Writes two lines to build/fs-demo.txt, closes, reopens, reads back
 * the first line, compares it byte-for-byte, and prints it via std.io.
 * Returns 42 on success; distinct small codes identify each failure.
 */
module examples.fs_demo;

import std.fs as fs;
import std.io as io;

int main() {
    const string path = "build/fs-demo.txt";
    const string first = "hello from fs_demo\n";
    const string second = "second line\n";
    int handle = fs::fs_open(path);
    if (handle < 1) return 1;
    if (fs::fs_write_string(handle, first) != 0) { fs::fs_close(handle); return 2; }
    if (fs::fs_write_string(handle, second) != 0) { fs::fs_close(handle); return 3; }
    if (fs::fs_close(handle) != 0) return 4;
    if (fs::fs_exists(path) != 1) return 5;
    handle = fs::fs_open(path);
    if (handle < 1) return 6;
    for (int i = 0; i < first.length; i++) {
        int value = fs::fs_read_byte(handle);
        if (value != int(first[i])) { fs::fs_close(handle); return 7; }
        io::write_byte(byte(value));
    }
    if (fs::fs_close(handle) != 0) return 8;
    return 42;
}
