module std.fmt;

import std.io as io;

/* Writes a signed decimal integer to stdout without a newline. */
pub let write_int = fn(value: int): void => do {
    /* Keep the magnitude nonpositive so INT32_MIN never has to be negated. */
    var remaining = value;
    if (value < 0) {
        io::write_byte(byte(45)); /* '-' */
    } else {
        remaining = -value;
    }

    var divisor = 1;
    while remaining / divisor <= -10: do {
        divisor = divisor * 10;
    }
    while divisor > 0: do {
        var digit = -(remaining / divisor);
        io::write_byte(byte(48 + digit)); /* '0' + digit */
        remaining = remaining % divisor;
        divisor = divisor / 10;
    }
};

/* Writes a signed decimal integer to stdout followed by one LF byte. */
pub let write_int_line = fn(value: int): void => do {
    write_int(value);
    io::write_byte(byte(10)); /* LF */
};
