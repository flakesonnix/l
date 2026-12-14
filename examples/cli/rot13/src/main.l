module rot13.main;

import std.io as io;

pub let main = fn(): int => do {
    var next = io::read_byte();
    while next != -1: do {
        var base = if next <= 90 then 65 else 97; // ASCII A or a
        var out = next;
        if (next >= base) {
            if (next < base + 26) out = base + (next - base + 13) % 26;
        }
        io::write_byte(byte(out));
        next = io::read_byte();
    }
    return 0;
};
