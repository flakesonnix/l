/*
Draft native-package layout. This file is real L today; the mapping
below is to today's lpkg.l (see examples/cli/rot13/lpkg.l shape and
README.md in this directory):
  package.lnix name = "native-package"  -> lpkg.l name
  package.lnix prefix = "app"           -> lpkg.l prefix (module app.main, in src/)
  package.lnix source = "src"           -> lpkg.l source
  package.lnix entry = "app.main"       -> lpkg default entry <prefix>.main
  package.lnix dependencies = []        -> lpkg.l dependencies
  package.lnix version = "0.1.0-draft"  -> no lpkg.l counterpart; lpkg.l
                                           version = 1 is its schema version
  package.lnix description, license     -> no lpkg.l counterpart (draft only)
Manifest adaptation alone does not make today's `lpkg build` accept
this file, for two independent reasons: lpkg.l needs exactly the
mapped fields (version = 1, name, prefix, source, dependencies) --
do not rename package.lnix verbatim, lpkg rejects its extra fields
and string version -- and lpkg's Stage1 driver requires the modern
`pub let main = fn(): int => ...;` entry form, rejecting Stage0
entry/helper declarations. This file uses Stage0 syntax and is
verified with `build/l check`; README.md shows the equivalent
modern entry that `lpkg build` accepts today.
*/

module app.main;

int triangular(int limit) {
    int sum = 0;
    for (int index = 1; index <= limit; index++) {
        sum = sum + index;
    }
    return sum;
}

pub int main() {
    if (triangular(8) == 36) {
        return 42;
    }
    return 0;
}
