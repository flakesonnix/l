module wc.main;

import std.io as io;
import std.ascii as ascii;
import std.fmt as fmt;

pub let main = fn(): int => do {
    var lines = 0;
    var words = 0;
    var bytes = 0;
    var in_word = false;
    var next = io::read_byte();
    while next != -1: do {
        var value = byte(next);
        bytes = bytes + 1;
        if (next == 10) {
            lines = lines + 1;
        }
        if (ascii::is_space(value)) {
            in_word = false;
        } else {
            if (in_word == false) {
                words = words + 1;
            }
            in_word = true;
        }
        next = io::read_byte();
    }
    fmt::write_int(lines);
    io::write_byte(byte(32));
    fmt::write_int(words);
    io::write_byte(byte(32));
    fmt::write_int_line(bytes);
    return 0;
};
