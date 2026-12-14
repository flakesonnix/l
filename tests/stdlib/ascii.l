module app.ascii;

import std.ascii as ascii;

const string digits = "0123456789";
const string lowercase = "abcdefghijklmnopqrstuvwxyz";
const string uppercase = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const string whitespace = "\t\n\x0b\x0c\r ";

int index_of(string members, byte value) {
    for (int i = 0; i < members.length; i++) {
        if (members[i] == value) return i;
    }
    return -1;
}

int main() {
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
        if (ascii::to_upper(value) != expected_upper) return 6;
    }
    return 0;
}
