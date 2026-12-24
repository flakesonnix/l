// Evaluate a literal .lnix configuration to JSON on stdout.
//
// Phase 2a core (v1): literal-only. The input language is the data.mjs
// literal subset of L -- records {name = value;}, lists [value,],
// strings with L escapes, booleans, signed decimal integers, and // or
// block comments. There are no functions, imports, loops, names, calls
// or any other expressions yet; those are rejected as invalid input.
//
// The input is read fully into a static byte arena, then parsed twice:
// a validation pass that emits nothing, and (only after validation
// succeeds, so a rejected input never produces partial JSON) an emit
// pass that re-parses and streams JSON. Nesting is capped at depth 16,
// mirroring data.mjs. Errors are reported as "lpkg: ..." on stderr with
// exit status 65.
module lpkg.lnix;

import std.io as io;

const int max_input = 65535;
const int max_depth = 16;
const int max_fields = 16384;

static byte buf[max_input];
static int field_starts[max_fields];
static int field_lens[max_fields];
static int field_hashes[max_fields];
static int input_len = 0;
static int pos = 0;
static int err = 0;
static int field_top = 0;
static bool emitting = false;

int error(string reason) {
    io::write_error("lpkg: ");
    io::write_error(reason);
    io::write_error("\n");
    return 65;
}

int report_error() {
    if (err == 1) return error("expected an L record, list, string or decimal integer");
    if (err == 2) return error("unterminated string");
    if (err == 3) return error("invalid string escape");
    if (err == 4) return error("integer out of range");
    if (err == 5) return error("duplicate field");
    if (err == 6) return error("expected '='");
    if (err == 7) return error("expected ';'");
    if (err == 8) return error("expected ',' or ']'");
    if (err == 9) return error("unterminated block comment");
    if (err == 10) return error("unexpected input after the L data expression");
    if (err == 11) return error("L data nesting exceeds 16 levels");
    if (err == 12) return error("expected a record field name");
    if (err == 13) return error("expected a printable ASCII byte or a string escape");
    if (err == 14) return error("too many fields");
    return error("invalid .lnix input");
}

int peek_byte() {
    if (pos >= input_len) return -1;
    return int(buf[pos]);
}

bool is_space(int c) {
    return c == 32 || c == 9 || c == 13 || c == 10;
}

bool letter(int c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

bool is_digit(int c) {
    return c >= 48 && c <= 57;
}

int hex_value(int c) {
    if (c >= 48 && c <= 57) return c - 48;
    if (c >= 97 && c <= 102) return c - 97 + 10;
    if (c >= 65 && c <= 70) return c - 65 + 10;
    return -1;
}

int hex(int digit) {
    if (digit < 10) return 48 + digit;
    return 97 + digit - 10;
}

void emit_byte(int c) {
    if (emitting) io::write_byte(byte(c));
}

void emit_string_byte(int b) {
    if (!emitting) return;
    if (b == 34 || b == 92) {
        io::write_byte(byte(92));
    } else if (b < 32) {
        io::write_string("\\u00");
        io::write_byte(byte(hex(b / 16)));
        io::write_byte(byte(hex(b % 16)));
        return;
    }
    io::write_byte(byte(b));
}

bool skip_space() {
    while (true) {
        while (pos < input_len && is_space(int(buf[pos]))) pos++;
        if (pos + 1 < input_len && int(buf[pos]) == 47 && int(buf[pos + 1]) == 47) {
            pos = pos + 2;
            while (pos < input_len && int(buf[pos]) != 10) pos++;
        } else if (pos + 1 < input_len && int(buf[pos]) == 47 && int(buf[pos + 1]) == 42) {
            pos = pos + 2;
            bool closed = false;
            while (!closed && pos < input_len) {
                if (int(buf[pos]) == 42 && pos + 1 < input_len && int(buf[pos + 1]) == 47) {
                    closed = true;
                    pos = pos + 2;
                } else {
                    pos++;
                }
            }
            if (!closed) {
                err = 9;
                return false;
            }
        } else {
            return true;
        }
    }
    return true;
}

bool parse_string() {
    pos++;
    emit_byte(34);
    while (true) {
        if (pos >= input_len) {
            err = 2;
            return false;
        }
        int c = int(buf[pos]);
        pos++;
        if (c == 34) {
            emit_byte(34);
            return true;
        }
        if (c == 92) {
            if (pos >= input_len) {
                err = 2;
                return false;
            }
            int e = int(buf[pos]);
            pos++;
            int b = 0;
            if (e == 34) {
                b = 34;
            } else if (e == 92) {
                b = 92;
            } else if (e == 110) {
                b = 10;
            } else if (e == 114) {
                b = 13;
            } else if (e == 116) {
                b = 9;
            } else if (e == 48) {
                b = 0;
            } else if (e == 120) {
                if (pos + 2 > input_len) {
                    err = 3;
                    return false;
                }
                int hi = hex_value(int(buf[pos]));
                int lo = hex_value(int(buf[pos + 1]));
                if (hi < 0 || lo < 0) {
                    err = 3;
                    return false;
                }
                b = hi * 16 + lo;
                pos = pos + 2;
            } else {
                err = 3;
                return false;
            }
            emit_string_byte(b);
        } else {
            if (c < 32 || c > 126) {
                err = 13;
                return false;
            }
            emit_byte(c);
        }
    }
    return false;
}

bool parse_keyword(string word) {
    int word_len = word.length;
    if (pos + word_len > input_len) {
        err = 1;
        return false;
    }
    for (int i = 0; i < word_len; i++) {
        if (buf[pos + i] != word[i]) {
            err = 1;
            return false;
        }
    }
    if (emitting) {
        for (int i = 0; i < word_len; i++) io::write_byte(word[i]);
    }
    pos = pos + word_len;
    return true;
}

bool parse_integer() {
    bool neg = false;
    if (pos < input_len && int(buf[pos]) == 45) {
        neg = true;
        pos++;
    }
    int digits_start = pos;
    int limit = 7;
    if (neg) limit = 8;
    int value = 0;
    while (pos < input_len && is_digit(int(buf[pos]))) {
        int d = int(buf[pos]) - 48;
        if (neg) {
            if (value < -214748364 || (value == -214748364 && d > limit)) {
                err = 4;
                return false;
            }
            value = value * 10 - d;
        } else {
            if (value > 214748364 || (value == 214748364 && d > limit)) {
                err = 4;
                return false;
            }
            value = value * 10 + d;
        }
        pos++;
    }
    if (pos == digits_start) {
        err = 4;
        return false;
    }
    if (emitting) {
        int at = digits_start;
        while (at + 1 < pos && int(buf[at]) == 48) at++;
        if (neg) io::write_byte(byte(45));
        for (int i = at; i < pos; i++) io::write_byte(buf[i]);
    }
    return true;
}

bool parse_value(int depth) {
    if (depth > max_depth) {
        err = 11;
        return false;
    }
    if (!skip_space()) return false;
    int c = peek_byte();
    if (c == 34) return parse_string();
    if (c == 123) return parse_record(depth);
    if (c == 91) return parse_list(depth);
    if (is_digit(c)) return parse_integer();
    if (c == 116) return parse_keyword("true");
    if (c == 102) return parse_keyword("false");
    if (c == 45) return parse_integer();
    err = 1;
    return false;
}

bool parse_record(int depth) {
    int base = field_top;
    bool first_field = true;
    pos++;
    emit_byte(123);
    if (!skip_space()) return false;
    if (peek_byte() == 125) {
        pos++;
        emit_byte(125);
        return true;
    }
    while (true) {
        if (!skip_space()) return false;
        int name_start = pos;
        if (pos >= input_len || !letter(peek_byte())) {
            err = 12;
            return false;
        }
        int hash = 0;
        while (pos < input_len && (letter(int(buf[pos])) || is_digit(int(buf[pos])))) {
            hash = (hash * 33 + int(buf[pos])) % 65521;
            pos++;
        }
        int name_len = pos - name_start;
        for (int i = base; i < field_top; i++) {
            if (field_lens[i] == name_len && field_hashes[i] == hash) {
                bool same_name = true;
                for (int j = 0; j < name_len; j++) {
                    if (buf[field_starts[i] + j] != buf[name_start + j]) same_name = false;
                }
                if (same_name) {
                    err = 5;
                    return false;
                }
            }
        }
        if (field_top >= max_fields) {
            err = 14;
            return false;
        }
        field_starts[field_top] = name_start;
        field_lens[field_top] = name_len;
        field_hashes[field_top] = hash;
        field_top++;
        if (!skip_space()) return false;
        if (peek_byte() != 61) {
            err = 6;
            return false;
        }
        pos++;
        if (emitting) {
            if (!first_field) io::write_byte(byte(44));
            io::write_byte(byte(34));
            for (int i = 0; i < name_len; i++) io::write_byte(buf[name_start + i]);
            io::write_string("\":");
        }
        first_field = false;
        if (!parse_value(depth + 1)) return false;
        if (!skip_space()) return false;
        if (peek_byte() != 59) {
            err = 7;
            return false;
        }
        pos++;
        if (!skip_space()) return false;
        if (peek_byte() == 125) {
            pos++;
            emit_byte(125);
            field_top = base;
            return true;
        }
    }
    return false;
}

bool parse_list(int depth) {
    bool first_item = true;
    pos++;
    emit_byte(91);
    if (!skip_space()) return false;
    if (peek_byte() == 93) {
        pos++;
        emit_byte(93);
        return true;
    }
    while (true) {
        if (!first_item) emit_byte(44);
        if (!parse_value(depth + 1)) return false;
        first_item = false;
        if (!skip_space()) return false;
        int c = peek_byte();
        if (c == 44) {
            pos++;
            if (!skip_space()) return false;
            if (peek_byte() == 93) {
                pos++;
                emit_byte(93);
                return true;
            }
        } else if (c == 93) {
            pos++;
            emit_byte(93);
            return true;
        } else {
            err = 8;
            return false;
        }
    }
    return false;
}

int main() {
    bool done = false;
    while (!done) {
        int c = io::read_byte();
        if (c < 0) {
            done = true;
        } else if (c == 0) {
            return error("unexpected NUL byte");
        } else if (input_len >= max_input) {
            return error("input too large");
        } else {
            buf[input_len] = byte(c);
            input_len++;
        }
    }
    emitting = false;
    pos = 0;
    err = 0;
    field_top = 0;
    bool ok = parse_value(0);
    if (ok) {
        if (!skip_space()) {
            ok = false;
        } else if (pos != input_len) {
            err = 10;
            ok = false;
        }
    }
    if (err != 0) return report_error();
    emitting = true;
    pos = 0;
    err = 0;
    field_top = 0;
    if (!parse_value(0)) return report_error();
    io::write_string("\n");
    return 0;
}
