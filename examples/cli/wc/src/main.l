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
        bytes = bytes + 1;
        if (next == 10) lines = lines + 1;
        var space = ascii::is_space(byte(next));
        if (!space) {
            if (!in_word) words = words + 1;
        }
        in_word = !space;
        next = io::read_byte();
    }
    fmt::write_int(lines);
    io::write_byte(byte(32));
    fmt::write_int(words);
    io::write_byte(byte(32));
    fmt::write_int_line(bytes);
    return 0;
};
