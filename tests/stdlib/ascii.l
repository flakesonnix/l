module app.ascii;

import std.ascii as ascii;

const string digits = "0123456789";
const string lowercase = "abcdefghijklmnopqrstuvwxyz";
const string uppercase = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const string whitespace = "\t\n\x0b\x0c\r ";

/* Every printable byte 32..126, including the space. */
const string printable = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~";
/* Every graphic byte 33..126, excluding the space. */
const string graphics = "!\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~";
/* The control bytes 0..31 and 127. */
const string controls = "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\x7f";
/* The hexadecimal digits, lowercase before uppercase. */
const string hexadecimal = "0123456789abcdefABCDEF";

int index_of(string members, byte value) {
    for (int i = 0; i < members.length; i++) {
        if (members[i] == value) return i;
    }
    return -1;
}

int main() {
    // Table sizes guard the literals against typos.
    if (printable.length != 95 || graphics.length != 94 || controls.length != 33 ||
        hexadecimal.length != 22) return 15;

    for (int i = 0; i < 256; i++) {
        byte value = byte(i);
        int lower = index_of(lowercase, value);
        int upper = index_of(uppercase, value);
        bool digit = index_of(digits, value) >= 0;
        bool alpha = lower >= 0 || upper >= 0;
        bool space = index_of(whitespace, value) >= 0;

        if (ascii::is_digit(value) != digit) return 1;
        if (ascii::is_alpha(value) != alpha) return 2;
        if (ascii::is_alnum(value) != (alpha || digit)) return 3;
        if (ascii::is_space(value) != space) return 4;

        byte expected_lower = value;
        byte expected_upper = value;
        if (upper >= 0) expected_lower = lowercase[upper];
        if (lower >= 0) expected_upper = uppercase[lower];

        if (ascii::to_lower(value) != expected_lower) return 5;
        if (ascii::to_lower(expected_lower) != expected_lower) return 5;
        if (ascii::to_upper(value) != expected_upper) return 6;
        if (ascii::to_upper(expected_upper) != expected_upper) return 6;

        if (ascii::is_upper(value) != (upper >= 0)) return 7;
        if (ascii::is_lower(value) != (lower >= 0)) return 7;

        bool print = index_of(printable, value) >= 0;
        bool graph = index_of(graphics, value) >= 0;
        if (ascii::is_print(value) != print) return 8;
        if (ascii::is_graph(value) != graph) return 9;

        bool alnum = alpha || digit;
        bool punct = graph && !alnum;
        if (ascii::is_punct(value) != punct) return 10;
        // No byte is both printable and a control byte; bytes from 128 on are neither.
        bool control = index_of(controls, value) >= 0;
        if (ascii::is_control(value) != control) return 11;
        if (print && control) return 15;
        if (i >= 128 && (print || control)) return 15;

        int hex_at = index_of(hexadecimal, value);
        bool hex_digit = hex_at >= 0;
        // Lowercase a..f follow the digits; uppercase A..F repeat the values 10..15.
        int expected_value = -1;
        if (hex_at >= 0 && hex_at < 16) expected_value = hex_at;
        if (hex_at >= 16) expected_value = hex_at - 6;
        if (ascii::is_hex_digit(value) != hex_digit) return 12;
        if (ascii::digit_value(value) != expected_value) return 13;

        // Hex digits are alphanumeric, and space is neither punctuation nor graphic.
        if (hex_digit && !alnum) return 14;
    }

    // Spot checks independent of the tables.
    if (!ascii::is_punct(byte(33)) || ascii::is_punct(byte(32)) || !ascii::is_print(byte(32)) ||
        !ascii::is_punct(byte(126)) || ascii::is_punct(byte(127)) || !ascii::is_control(byte(127)) ||
        ascii::is_control(byte(32)) || !ascii::is_control(byte(0)) || ascii::is_control(byte(128))) return 14;

    return 0;
}
