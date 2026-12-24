module app.hostresults;
pub extern bool host_bool();
pub extern byte host_byte();
pub enum Kind {
    A = 0,
    B = 1,
};
pub extern Kind host_kind();
pub struct Cell {
    bool ok;
    string s;
    int v;
};
pub extern Cell host_cell();
pub extern string host_str();
int main() { if (!host_bool()) return 1; if (int(host_byte()) != 200) return 2; if (host_kind() != Kind::B) return 3; Cell c = host_cell(); if (!c.ok) return 4; if (c.s.length != 2) return 5; if (c.v != 7) return 6; if (host_str().length != 3) return 7; return 42; }
