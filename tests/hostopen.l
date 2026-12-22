module app.hostopen;
import std.fs as fs;
int main() { int h = fs::fs_open("build/hostfs-test.txt"); if (h < 1) return 1; return 42; }
