/*
 * Pinned Git dependencies via host externs.
 *
 * git_fetch(url, rev, dest) creates a bare repo at dest holding exactly
 * rev (40 lowercase hex) at refs/lpkg/pinned and verifies the pin;
 * returns 0 ok, -1 on any failure. Public HTTPS URLs only (no
 * credentials, no loopback/private hosts). git_verify(bare, rev)
 * returns 1 when the bare repo's pin equals rev, else 0.
 * git_materialize(bare, rev, dest) validates the tree (regular .l
 * files only, bounded sizes/counts, lpkg.l required, no escaping
 * paths) and checks it out into dest; 0 ok, -1 on failure.
 * The CLI binds these hosts for `l run`; embedders may bind the
 * same names via l_bind_cli_git. Stage1 mirror deferred.
 */
module std.git;

/* Fetches rev from url into bare repo dest; 0 ok, -1 failure. */
pub extern int git_fetch(string url, string rev, string dest);

/* Validates the tree (regular files only, bounded, lpkg.l required,
   no escaping paths), then checks rev out into dest; 0/-1. */
pub extern int git_materialize(string bare, string rev, string dest);

/* 1 when bare's pin equals rev, else 0. */
pub extern int git_verify(string bare, string rev);
