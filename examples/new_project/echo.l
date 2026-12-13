module app.echo;

import std.io as io;
import app.greeting as greeting;

// Keep this recursive example below the VM's call-depth limit.
let copy = fn(remaining: int): void =>
    if remaining == 0 then io::write_string("")
    else let next = io::read_byte(); in
        if next == -1 then io::write_string("")
        else let _ = io::write_byte(byte(next)); in copy(remaining - 1);

pub let main = fn(): int =>
    let _ = io::write_error(greeting::greet(greeting::name));
        _ = io::write_error("\n");
        _ = copy(64);
    in 0;
