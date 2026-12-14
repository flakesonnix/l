module app.echo;

import std.io as io;
import app.greeting as greeting;

pub let main = fn(): int => do {
    io::write_error(greeting::greet(greeting::name));
    io::write_error("\n");
    var next = io::read_byte();
    while next != -1: do {
        io::write_byte(byte(next));
        next = io::read_byte();
    }
    return 0;
};
