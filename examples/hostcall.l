module examples.hostcall;

/*
 * Generalized host externs: declarations with no L body, supplied by the
 * host embedding the VM rather than by the CLI.
 *
 * Running this program through the CLI traps with "unbound host function",
 * because the CLI provides no host bindings. Embedders bind each name via
 * l_bind_host (see docs/BYTECODE.md); with bindings such as addition for
 * host_add and x + dx for host_move, main returns 42.
 *
 * String parameters are borrowed during the call via string_view and
 * string results are copied via intern_string (see docs/BYTECODE.md).
 */
pub extern int host_add(int a, int b);
pub extern int host_len(string s);
pub extern void host_note(int value);
pub struct Point { int x; int y; };
pub extern Point host_move(Point p, int dx);
int main() { host_note(host_add(20, 22)); if (host_len("hello") != 5) return 7; Point p = host_move(Point{0, 0}, 42); return p.x + p.y; }
