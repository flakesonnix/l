module app.config;

import std.math as math;

let default_workers: int = 4;
let default_port: int = 8080;
let default_verbose: bool = false;

pub type Config = {
    workers: int;
    port: int;
    verbose: bool;
};

pub let defaults = fn(): Config => Config {
    workers = default_workers;
    port = default_port;
    verbose = default_verbose;
};

// Only the named development profile overrides the defaults.
pub let for_profile = fn(profile: string, requested_workers: int): Config =>
    let base: Config = defaults();
        development: bool = profile == "development";
    in Config {
        workers = if development then math::clamp(requested_workers, 1, 8) else base.workers;
        port = base.port;
        verbose = if development then true else base.verbose;
    };
