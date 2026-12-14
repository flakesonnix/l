module app.fmt;

import std.fmt as fmt;
import std.io as io;

int main() {
    fmt::write_int(0);
    io::write_byte(byte(124));
    fmt::write_int(1200);
    fmt::write_int_line(-42);
    fmt::write_int_line(-2147483648);
    fmt::write_int_line(2147483647);
    fmt::write_int_line(7);
    return 0;
}
