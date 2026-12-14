module rot13.main;

import std.io as io;

pub let main = fn(): int => do {
    var next = io::read_byte();
    while next != -1: do {
        var out = next;
        if (next >= 65) {
            if (next <= 90) {
                out = 65 + ((next - 65 + 13) % 26);
            }
        }
        if (next >= 97) {
            if (next <= 122) {
                out = 97 + ((next - 97 + 13) % 26);
            }
        }
        io::write_byte(byte(out));
        next = io::read_byte();
    }
    return 0;
};
