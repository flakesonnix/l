module app.httpcheck2;
import std.http as http;
import std.env as env;
int main() {
    int first = http::http_get_file(env::env_arg(1), env::env_arg(2));
    int second = http::http_get_file(env::env_arg(1), env::env_arg(2));
    if (first != second) return 60;
    return 50 + second;
}
