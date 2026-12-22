module app.hoststrings;
import std.io as io;
pub extern string host_shout(string s);
pub extern int host_len(string s);
int main() { io::write_string(host_shout("abc")); if (host_len(host_shout("abcd")) != 4) return 3; if (host_shout("x") == "X") return 42; return 1; }
