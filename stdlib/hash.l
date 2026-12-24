/*
 * SHA-256 via host externs (incremental).
 *
 * hash_new returns an opaque handle >= 1, or -1 when no slot is free.
 * hash_update returns 0 on success, -1 for an invalid handle.
 * hash_final returns the lowercase hex digest (64 chars) and frees the
 * handle; an invalid handle yields "". Strings are borrowed during
 * the call only. The CLI binds these hosts for `l run` executions;
 * embedders may bind the same names themselves via l_bind_host.
 * Stage1 mirror deferred: the Stage1 compiler has no general
 * hostcalls yet (Stage0 parity landed for its own externs).
 */
module std.hash;

/* Starts a new SHA-256 state; returns a handle >= 1 or -1. */
pub extern int hash_new();

/* Absorbs data into the state; returns 0 ok, -1 invalid handle. */
pub extern int hash_update(int handle, string data);

/* Returns the hex digest and frees the handle; "" if invalid. */
pub extern string hash_final(int handle);

/* SHA-256 hex digest of a file's contents; "" on failure. */
pub extern string hash_file(string path);
