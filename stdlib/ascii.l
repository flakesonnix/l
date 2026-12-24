/* ASCII byte classification and case conversion. */
module std.ascii;

const int case_offset = 32;

bool is_upper_code(int code) {
    return code >= 65 && code <= 90; /* A..Z */
}

bool is_lower_code(int code) {
    return code >= 97 && code <= 122; /* a..z */
}

/* True for the uppercase letters A..Z. */
pub bool is_upper(byte value) {
    return is_upper_code(int(value));
}

/* True for the lowercase letters a..z. */
pub bool is_lower(byte value) {
    return is_lower_code(int(value));
}

pub bool is_digit(byte value) {
    int code = int(value);
    return code >= 48 && code <= 57; /* 0..9 */
}

pub bool is_alpha(byte value) {
    int code = int(value);
    return is_upper_code(code) || is_lower_code(code);
}

pub bool is_alnum(byte value) {
    return is_alpha(value) || is_digit(value);
}

pub bool is_space(byte value) {
    int code = int(value);
    return (code >= 9 && code <= 13) || code == 32;
}

/* True for the printable bytes 32..126, which include the space. */
pub bool is_print(byte value) {
    int code = int(value);
    return code >= 32 && code <= 126;
}

/* True for the printable bytes 33..126, which exclude the space. */
pub bool is_graph(byte value) {
    int code = int(value);
    return code >= 33 && code <= 126;
}

/* True for a printable byte that is neither alphanumeric nor the space. */
pub bool is_punct(byte value) {
    return is_graph(value) && !is_alnum(value);
}

/* True for the bytes 0..31 and 127. */
pub bool is_control(byte value) {
    int code = int(value);
    return code <= 31 || code == 127;
}

/* True for 0..9, a..f and A..F. */
pub bool is_hex_digit(byte value) {
    return digit_value(value) >= 0;
}

/* Returns 0..15 for a hexadecimal digit and -1 for any other byte. */
pub int digit_value(byte value) {
    int code = int(value);
    if (code >= 48 && code <= 57) return code - 48; /* 0..9 */
    if (code >= 65 && code <= 70) return code - 55; /* A..F */
    if (code >= 97 && code <= 102) return code - 87; /* a..f */
    return -1;
}

pub byte to_lower(byte value) {
    int code = int(value);
    if (is_upper_code(code)) return byte(code + case_offset);
    return value;
}

pub byte to_upper(byte value) {
    int code = int(value);
    if (is_lower_code(code)) return byte(code - case_offset);
    return value;
}
