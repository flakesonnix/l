module app.hostcall;
pub extern int host_add(int a, int b);
pub extern void host_note(int value);
pub struct Point { int x; int y; };
pub extern Point host_move(Point p, int dx);
int main() { host_note(host_add(20, 22)); Point p = host_move(Point{0, 0}, 42); return p.x + p.y; }
