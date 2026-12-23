/*
 * HTTP/1.1 GET via host extern.
 *
 * http_get_file downloads url to path (created/truncated only after
 * response headers validate). Only Content-Length responses are
 * accepted; redirects are not followed. Result codes: 0 ok,
 * -1 transport/write failure, -2 malformed URL or response or
 * non-200 status, -3 body over 16 MiB, -4 TLS unavailable
 * (https:// without a loadable libssl; L_TLS_LIB overrides the
 * library path). The CLI binds this host for `l run` executions;
 * embedders may bind the same name via l_bind_host.
 * Stage1 mirror deferred (Stage1 hostcall parity exists; the
 * Stage1 stdlib tree is not yet updated).
 */
module std.http;

/* GET downloads url into path; see header for result codes. */
pub extern int http_get_file(string url, string path);
