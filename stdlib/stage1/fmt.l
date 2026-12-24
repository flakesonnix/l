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

/* Returns the lowercase hexadecimal digit for 0..15. */
let hex_digit = fn(value: int): byte =>
    if value < 10 then byte(48 + value) /* '0' + value */
    else byte(87 + value); /* 'a' - 10 + value */

/* Writes one byte as exactly two lowercase hexadecimal digits. */
pub let write_hex_byte = fn(value: byte): void => do {
    var code = int(value);
    io::write_byte(hex_digit(code / 16));
    io::write_byte(hex_digit(code % 16));
};

/* Writes one byte as two lowercase hexadecimal digits followed by one LF byte. */
pub let write_hex_byte_line = fn(value: byte): void => do {
    write_hex_byte(value);
    io::write_byte(byte(10)); /* LF */
};

/* Writes a value from 0..65535 as exactly four lowercase hexadecimal digits. */
let write_hex_half = fn(value: int): void => do {
    var divisor = 4096;
    var remaining = value;
    while divisor > 0: do {
        io::write_byte(hex_digit(remaining / divisor));
        remaining = remaining % divisor;
        divisor = divisor / 16;
    }
};

/* Writes the 32-bit two's-complement bit pattern of value to stdout */
/* as exactly eight lowercase hexadecimal digits, without a newline. */
pub let write_hex_int = fn(value: int): void => do {
    /* Truncating division gives a high half of at most 0 and a low half */
    /* in -65535..0 for a negative value; recover the unsigned halves. */
    var high = value / 65536;
    var low = value % 65536;
    if (value < 0) {
        high = high + 65536;
        if (low < 0) {
            /* Borrow: low + 65536 exceeds the unsigned low half's range. */
            low = low + 65536;
            high = high - 1;
        }
    }
    write_hex_half(high);
    write_hex_half(low);
};

/* Writes eight lowercase hexadecimal digits followed by one LF byte. */
pub let write_hex_int_line = fn(value: int): void => do {
    write_hex_int(value);
    io::write_byte(byte(10)); /* LF */
};

/* Writes a signed decimal integer right-aligned in width columns, */
/* padding with spaces. A representation at least width characters long */
/* is written unpadded, and a negative width behaves like 0. */
pub let write_int_padded = fn(value: int, width: int): void => do {
    /* Keep the magnitude nonpositive so INT32_MIN never has to be negated. */
    var remaining = value;
    if (value >= 0) remaining = -value;
    var length = 1;
    while remaining <= -10: do {
        remaining = remaining / 10;
        length = length + 1;
    }
    if (value < 0) length = length + 1; /* '-' */

    while length < width: do {
        io::write_byte(byte(32)); /* space */
        length = length + 1;
    }
    write_int(value);
};
