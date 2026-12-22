/*
 * File I/O via host externs.
 *
 * Handles are opaque ints (0/-1 invalid). Strings are borrowed during the
 * call only. Errors: fs_open returns -1 on failure; fs_read_byte returns
 * -1 at EOF, -2 for an invalid handle, -3 on read error; fs_write_string returns 0 on
 * success, -1 on error, and -2 for an invalid handle; fs_close returns 0
 * on success and -2 for an invalid handle; fs_exists returns 1 or 0.
 * The CLI binds no hosts (calls trap as unbound) until an embedder
 * provides them. Stage1 mirror deferred: the Stage1 compiler has no
 * general hostcalls yet.
 */
module std.fs;

/* Opens a file at path; returns an opaque handle, or -1 on failure. */
pub extern int fs_open(string path);

/* Reads one byte (0..255), or -1 at EOF / -2 for an invalid handle. */
pub extern int fs_read_byte(int handle);

/* Writes data to handle; returns 0 ok, -1 error, -2 invalid handle. */
pub extern int fs_write_string(int handle, string data);

/* Closes handle; returns 0 ok, -2 invalid handle. */
pub extern int fs_close(int handle);

/* Returns 1 if path exists, 0 otherwise. */
pub extern int fs_exists(string path);
