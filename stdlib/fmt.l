module std.fmt;

import std.io as io;

/* Writes a signed decimal integer to stdout without a newline. */
pub void write_int(int value) {
    /* Keep the magnitude nonpositive so INT32_MIN never has to be negated. */
    int remaining = value;
    if (value < 0) {
        io::write_byte(byte(45)); /* '-' */
    } else {
        remaining = -value;
    }

    /* Grow only while the next divisor fits within the magnitude. */
    int divisor = 1;
    while (remaining / divisor <= -10) {
        divisor = divisor * 10;
    }
    while (divisor > 0) {
        int digit = -(remaining / divisor);
        io::write_byte(byte(48 + digit)); /* '0' + digit */
        remaining = remaining % divisor;
        divisor = divisor / 10;
    }
}

/* Writes a signed decimal integer to stdout followed by one LF byte. */
pub void write_int_line(int value) {
    write_int(value);
    io::write_byte(byte(10)); /* LF */
}
