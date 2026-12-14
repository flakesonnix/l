/* ASCII byte classification and case conversion. */
module std.ascii;

const int case_offset = 32;

bool is_upper(int code) {
    return code >= 65 && code <= 90; /* A..Z */
}

bool is_lower(int code) {
    return code >= 97 && code <= 122; /* a..z */
}

pub bool is_digit(byte value) {
    int code = int(value);
    return code >= 48 && code <= 57; /* 0..9 */
}

pub bool is_alpha(byte value) {
    int code = int(value);
    return is_upper(code) || is_lower(code);
}

pub bool is_alnum(byte value) {
    return is_alpha(value) || is_digit(value);
}

pub bool is_space(byte value) {
    int code = int(value);
    return (code >= 9 && code <= 13) || code == 32;
}

pub byte to_lower(byte value) {
    int code = int(value);
    if (is_upper(code)) return byte(code + case_offset);
    return value;
}

pub byte to_upper(byte value) {
    int code = int(value);
    if (is_lower(code)) return byte(code - case_offset);
    return value;
}
