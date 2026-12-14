/* The same four fixed VM intrinsics as ../io.l, under the Stage 1 root. */
module std.io;

pub extern int read_byte();
pub extern void write_byte(byte value);
pub extern void write_string(string value);
pub extern void write_error(string value);
