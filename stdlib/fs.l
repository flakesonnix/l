/*
 * File I/O via host externs.
 *
 * Handles are opaque ints (0/-1 invalid). Strings are borrowed during the
 * call only. Errors: fs_open returns -1 on failure; fs_read_byte returns
 * -1 at EOF, -2 for an invalid handle, -3 on read error; fs_write_string returns 0 on
 * success, -1 on error, and -2 for an invalid handle; fs_close returns 0
 * on success and -2 for an invalid handle; fs_exists returns 1 or 0.
 * CLI note: `l run` binds these five hosts for Core/bytecode programs
 * (embedders may bind the same names themselves via l_bind_host), but
 * its read_byte maps EOF and read error alike to -1; a reference or
 * embedder host may distinguish them (-3 on read error). Its
 * write_string fflushes after every call, so a flush failure surfaces
 * on that call as -1. Stage1 mirror deferred: the Stage1 compiler has
 * no general hostcalls yet.
 */
module std.fs;

/* Opens a file at path; returns an opaque handle, or -1 on failure. */
pub extern int fs_open(string path);

/* Reads one byte (0..255), or -1 at EOF (CLI bindings: also on read
   error) / -2 for an invalid handle / -3 on read error (reference host). */
pub extern int fs_read_byte(int handle);

/* Writes data to handle (CLI bindings fflush per call); returns 0 ok,
   -1 error, -2 invalid handle. */
pub extern int fs_write_string(int handle, string data);

/* Closes handle; returns 0 ok, -2 invalid handle. */
pub extern int fs_close(int handle);

/* Returns 1 if path exists, 0 otherwise. */
pub extern int fs_exists(string path);

/* Creates one directory (no parents); returns 0 ok, -1 on failure. */
pub extern int fs_mkdir(string path);

/* Returns 1 when path is an existing directory, otherwise 0. */
pub extern int fs_is_dir(string path);

/* Returns the index-th entry name of path (sorted among the first
   256 directory entries, "." and ".." excluded) as a string, or ""
   when index is out of range or the directory cannot be opened. */
pub extern string fs_list(string path, int index);

/* Joins two path strings with a single '/', or "" when the result
   would exceed 2047 bytes. Empty first part yields the second. */
pub extern string fs_join(string first, string second);

/* Opens path truncated to zero length (created if needed) for writing;
   returns an opaque handle, or -1 on failure. */
pub extern int fs_open_write(string path);

/* Canonical absolute path of path, or "" when it cannot be resolved. */
pub extern string fs_realpath(string path);

/* Atomically replaces to with from (same filesystem); 0 ok, -1 error. */
pub extern int fs_rename(string from, string to);

/* Reads up to count bytes (max 65535) at offset as a string, or ""
   on failure. Negative offset/count also yield "". */
pub extern string fs_read_at(string path, int offset, int count);
