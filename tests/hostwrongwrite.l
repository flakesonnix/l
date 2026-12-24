module app.hostwrongwrite;
import std.fs as fs;
int main() { fs::fs_write_string(1); return 42; }
