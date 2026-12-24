module app.hostcall;
pub extern int host_add(int a, int b);
pub extern void host_note(int value);
pub struct Point { int x; int y; };
pub extern Point host_move(Point p, int dx);
pub extern int host_len(string s);
pub extern string host_shout(string s);
int main() { host_note(host_add(20, 22)); Point p = host_move(Point{0, 0}, 42); if (host_len("hello") != 5) return 1; if (host_shout("abc") == "ABC") {} else return 2; if (host_shout("").length != 0) return 3; return p.x + p.y; }
