module app.cooperative;

import std.io as io;

type Task = { label: string; remaining: int; };

// Step the task without doing any I/O.
let poll = fn(task: Task): Task =>
    if task.remaining == 0 then task
    else Task { label = task.label; remaining = task.remaining - 1; };

let advance = fn(task: Task): Task => do {
    var next: Task = poll(task);
    if (next.remaining != task.remaining) io::write_string(task.label);
    return next;
};

pub let main = fn(): int => do {
    var a: Task = Task { label = "A"; remaining = 3; };
    var b: Task = Task { label = "B"; remaining = 2; };
    // Give each task a turn per pass.
    while a.remaining + b.remaining > 0: do {
        a = advance(a);
        b = advance(b);
    }
    return 0;
};
