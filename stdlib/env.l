/*
 * Process arguments via host externs.
 *
 * env_argc returns the CLI argument count (including argv[0]).
 * env_arg(index) returns the argument as a string, or "" when index is
 * out of range. The CLI binds these hosts for `l run` executions;
 * embedders may bind the same names themselves via l_bind_host.
 * Stage1 mirror deferred: the Stage1 compiler has no general
 * hostcalls yet (Stage0 parity landed for its own externs).
 */
module std.env;

/* Total CLI argument count, including argv[0]. */
pub extern int env_argc();

/* Argument at index, or "" when out of range. */
pub extern string env_arg(int index);

/* Environment variable value, or "" when unset. */
pub extern string env_getenv(string name);
