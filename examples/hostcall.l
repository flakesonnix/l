module examples.hostcall;

/*
 * Generalized host externs: declarations with no L body, supplied by the
 * host embedding the VM rather than by the CLI.
 *
 * Running this program through the CLI traps with "unbound host function",
 * because the CLI provides no host bindings. Embedders bind each name via
 * l_bind_host (see docs/BYTECODE.md); with bindings such as addition for
 * host_add and x + dx for host_move, main returns 42.
 */
pub extern int host_add(int a, int b);
pub extern void host_note(int value);
pub struct Point { int x; int y; };
pub extern Point host_move(Point p, int dx);
int main() { host_note(host_add(20, 22)); Point p = host_move(Point{0, 0}, 42); return p.x + p.y; }
