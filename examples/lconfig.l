/* lconfig: stdin filter that normalizes `key = value` lines to `key=value`.
   Empty lines and lines whose first non-space character is '#' are skipped.
   Any other line without '=' (or with an empty key) is reported on stderr
   and exits with status 1. Input is processed byte by byte as a stream. */
module examples.lconfig;

import std.io as io;

int main() {
    /* States: 0 start of line, 1 in key, 2 after key (awaiting '='),
       3 skipping a comment line, 4 awaiting first value character,
       5 in value. `pending` counts trailing spaces of the value seen
       so far; they are flushed only if a non-space character follows,
       which trims trailing spaces without storing the line. */
    int state = 0;
    int pending = 0;
    int next = io::read_byte();
    while (next != -1) {
        int s = state;
        bool newline = next == 10;
        bool space = next == 32 || next == 9 || next == 13;
        if (s == 0) {
            if (newline) {
                state = 0;
            }
            if (!newline && !space) {
                if (next == 35) {
                    state = 3;
                }
                if (next == 61) {
                    io::write_error("lconfig: invalid line\n");
                    return 1;
                }
                if (next != 35 && next != 61) {
                    io::write_byte(byte(next));
                    state = 1;
                }
            }
        }
        if (s == 1) {
            if (newline) {
                io::write_error("lconfig: invalid line\n");
                return 1;
            }
            if (!newline) {
                if (next == 61) {
                    io::write_byte(byte(61));
                    state = 4;
                }
                if (next != 61 && space) {
                    state = 2;
                }
                if (next != 61 && !space) {
                    io::write_byte(byte(next));
                }
            }
        }
        if (s == 2) {
            if (newline) {
                io::write_error("lconfig: invalid line\n");
                return 1;
            }
            if (!newline && !space) {
                if (next == 61) {
                    io::write_byte(byte(61));
                    state = 4;
                }
                if (next != 61) {
                    io::write_error("lconfig: invalid line\n");
                    return 1;
                }
            }
        }
        if (s == 3) {
            if (newline) {
                state = 0;
            }
        }
        if (s == 4) {
            if (newline) {
                io::write_byte(byte(10));
                state = 0;
            }
            if (!newline && !space) {
                io::write_byte(byte(next));
                state = 5;
                pending = 0;
            }
        }
        if (s == 5) {
            if (newline) {
                io::write_byte(byte(10));
                state = 0;
                pending = 0;
            }
            if (!newline && space) {
                pending = pending + 1;
            }
            if (!newline && !space) {
                int flushed = 0;
                while (flushed < pending) {
                    io::write_byte(byte(32));
                    flushed = flushed + 1;
                }
                pending = 0;
                io::write_byte(byte(next));
            }
        }
        next = io::read_byte();
    }
    if (state == 1 || state == 2) {
        io::write_error("lconfig: invalid line\n");
        return 1;
    }
    if (state == 4 || state == 5) {
        io::write_byte(byte(10));
    }
    return 0;
}
