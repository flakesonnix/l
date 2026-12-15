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

    // Bytes print exactly two lowercase hexadecimal digits; '|' marks the width.
    fmt::write_hex_byte(byte(0));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(9));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(10));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(15));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(16));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(171));
    io::write_byte(byte(124));
    fmt::write_hex_byte(byte(255));
    io::write_byte(byte(10));
    fmt::write_hex_byte_line(byte(0));
    fmt::write_hex_byte_line(byte(10));
    fmt::write_hex_byte_line(byte(255));

    // Integers print the 32-bit two's-complement pattern in eight lowercase digits.
    fmt::write_hex_int_line(0);
    fmt::write_hex_int_line(10);
    fmt::write_hex_int_line(255);
    fmt::write_hex_int_line(305419896);
    fmt::write_hex_int_line(2147483647);
    fmt::write_hex_int_line(-1);
    fmt::write_hex_int_line(-16);
    fmt::write_hex_int_line(-255);
    fmt::write_hex_int_line(-65536);
    fmt::write_hex_int_line(-65537);
    fmt::write_hex_int_line(-2147483647);
    fmt::write_hex_int_line(-2147483648);
    fmt::write_hex_int(-2147483648);
    io::write_byte(byte(124));
    fmt::write_hex_int(2147483647);
    io::write_byte(byte(10));

    // Padded decimals are right-aligned; '|' marks the end of each field.
    fmt::write_int_padded(0, 0);
    io::write_byte(byte(124));
    fmt::write_int_padded(0, 1);
    io::write_byte(byte(124));
    fmt::write_int_padded(0, 3);
    io::write_byte(byte(124));
    fmt::write_int_padded(0, -1);
    io::write_byte(byte(124));
    fmt::write_int_padded(7, 4);
    io::write_byte(byte(124));
    fmt::write_int_padded(-7, 1);
    io::write_byte(byte(124));
    fmt::write_int_padded(-7, 2);
    io::write_byte(byte(124));
    fmt::write_int_padded(-7, 3);
    io::write_byte(byte(124));
    fmt::write_int_padded(-7, 5);
    io::write_byte(byte(10));
    fmt::write_int_padded(10, 2);
    io::write_byte(byte(124));
    fmt::write_int_padded(10, 3);
    io::write_byte(byte(124));
    fmt::write_int_padded(-10, 3);
    io::write_byte(byte(124));
    fmt::write_int_padded(-10, 4);
    io::write_byte(byte(124));
    fmt::write_int_padded(1200, 8);
    io::write_byte(byte(124));
    fmt::write_int_padded(1200, 4);
    io::write_byte(byte(124));
    fmt::write_int_padded(1200, -3);
    io::write_byte(byte(124));
    fmt::write_int_padded(-1, -2147483648);
    io::write_byte(byte(10));
    fmt::write_int_padded(2147483647, 10);
    io::write_byte(byte(124));
    fmt::write_int_padded(2147483647, 12);
    io::write_byte(byte(124));
    fmt::write_int_padded(2147483647, 9);
    io::write_byte(byte(10));
    fmt::write_int_padded(-2147483648, 11);
    io::write_byte(byte(124));
    fmt::write_int_padded(-2147483648, 14);
    io::write_byte(byte(124));
    fmt::write_int_padded(-2147483648, 10);
    io::write_byte(byte(10));
    return 0;
}
