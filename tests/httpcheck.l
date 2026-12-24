module app.httpcheck;

import std.http as http;
import std.env as env;

int main() {
    int r = http::http_get_file(env::env_arg(1), env::env_arg(2));
    return 50 + r;
}
