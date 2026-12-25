CC = cc
CPPFLAGS =
CFLAGS = -std=c11 -O2 -g -Wall -Wextra -Wpedantic -Werror
LDFLAGS =

SOURCES = bootstrap/stage0/common.c bootstrap/stage0/config.c \
          bootstrap/stage0/constants.c bootstrap/stage0/modules.c \
          bootstrap/stage0/lexer.c bootstrap/stage0/parser.c bootstrap/stage0/semantic.c \
          bootstrap/stage0/lir.c bootstrap/stage0/bytecode.c \
          bootstrap/stage0/vm.c bootstrap/stage0/main.c

.PHONY: all stage1 lpkg test fuzz coverage sanitize clean
all: build/l

build/l: $(SOURCES) bootstrap/stage0/l.h
	mkdir -p build
	$(CC) $(CPPFLAGS) $(CFLAGS) $(SOURCES) $(LDFLAGS) -o $@

STAGE1_TARGETS = build/stage1-lexer.lbc build/stage1-expression.lbc \
                 build/stage1-statement.lbc build/stage1-header.lbc \
                 build/stage1-function.lbc build/stage1-binding.lbc build/stage1-compiler.lbc \
                 build/stage1-compiler-driver.lbc build/stage1-project-driver.lbc
STAGE1_MANIFEST = bootstrap/stage1/package.json

stage1: $(STAGE1_TARGETS)

$(STAGE1_TARGETS): build/l $(STAGE1_MANIFEST) stdlib/io.l

build/stage1-lexer.lbc: bootstrap/stage1/main.l bootstrap/stage1/lexer.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-expression.lbc: bootstrap/stage1/expression_main.l \
                            bootstrap/stage1/lexer.l bootstrap/stage1/expressions.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-statement.lbc: bootstrap/stage1/statement_main.l \
                           bootstrap/stage1/lexer.l bootstrap/stage1/expressions.l bootstrap/stage1/statements.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-header.lbc: bootstrap/stage1/header_main.l \
                        bootstrap/stage1/lexer.l bootstrap/stage1/expressions.l bootstrap/stage1/headers.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-function.lbc: bootstrap/stage1/function_main.l \
                          bootstrap/stage1/lexer.l bootstrap/stage1/expressions.l bootstrap/stage1/statements.l \
                          bootstrap/stage1/headers.l bootstrap/stage1/functions.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-binding.lbc: bootstrap/stage1/binding_main.l \
                         bootstrap/stage1/lexer.l bootstrap/stage1/expressions.l bootstrap/stage1/statements.l \
                         bootstrap/stage1/headers.l bootstrap/stage1/bindings.l
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

STAGE1_COMPILER_SOURCES = bootstrap/stage1/compiler.l bootstrap/stage1/provisional/lexer.l \
                          bootstrap/stage1/provisional/expressions.l bootstrap/stage1/provisional/headers.l \
                          bootstrap/stage1/units.l \
                          bootstrap/stage1/diagnostics.l bootstrap/stage1/scalar.l bootstrap/stage1/strings.l bootstrap/stage1/symbols.l \
                          bootstrap/stage1/values.l bootstrap/stage1/intrinsics.l bootstrap/stage1/records.l bootstrap/stage1/types.l \
                          bootstrap/stage1/aliases.l bootstrap/stage1/project.l

build/stage1-compiler.lbc: $(STAGE1_COMPILER_SOURCES)
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-compiler-driver.lbc: bootstrap/stage1/compiler_main.l $(STAGE1_COMPILER_SOURCES)
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

build/stage1-project-driver.lbc: bootstrap/stage1/project_main.l bootstrap/stage1/compiler_main.l $(STAGE1_COMPILER_SOURCES)
	./build/l compile $< --manifest $(STAGE1_MANIFEST) -o $@

lpkg: build/lpkg build/lpkg.lbc build/lnix.lbc build/lpkg-native.lbc build/stage1-project-driver.lbc

build/lpkg: bootstrap/lpkg/lpkg.mjs Makefile
	mkdir -p build
	rm -f $@
	printf '#!/bin/sh\nexec node "$$(dirname "$$0")/../bootstrap/lpkg/lpkg.mjs" "$$@"\n' >$@
	chmod +x $@

build/lpkg.lbc: build/l bootstrap/lpkg/resolver.l bootstrap/lpkg/package.json stdlib/io.l
	./build/l compile bootstrap/lpkg/resolver.l --manifest bootstrap/lpkg/package.json -o $@

build/lnix.lbc: build/l bootstrap/lpkg/lnix.l bootstrap/lpkg/package.json stdlib/io.l
	./build/l compile bootstrap/lpkg/lnix.l --manifest bootstrap/lpkg/package.json -o $@

build/lpkg-native.lbc: build/l bootstrap/lpkg/local.l bootstrap/lpkg/local-package.json stdlib/io.l stdlib/fs.l stdlib/env.l stdlib/hash.l stdlib/http.l stdlib/strings.l stdlib/git.l
	./build/l compile bootstrap/lpkg/local.l --manifest bootstrap/lpkg/local-package.json -o $@

test: build/l lpkg
	sh tests/run.sh ./build/l
	node tests/modules.mjs ./build/l
	node tests/replacement.mjs ./build/l
	node tests/stage1.mjs ./build/l
	node tests/stage1-expressions.mjs ./build/l
	node tests/stage1-statements.mjs ./build/l
	node tests/stage1-headers.mjs ./build/l
	node tests/stage1-functions.mjs ./build/l
	node tests/stage1-bindings.mjs ./build/l
	node tests/stage1-compiler.mjs ./build/l
	node tests/stage1-project.mjs ./build/l
	node tests/lpkg.mjs ./build/lpkg ./build/l
	node tests/lpkg-git.mjs ./build/lpkg
	node tests/cli-examples.mjs ./build/lpkg ./build/l
	node tests/unit-lexer.mjs ./build/l
	node tests/unit-expressions.mjs ./build/l
	node tests/unit-statements.mjs ./build/l
	node tests/unit-modules.mjs ./build/l
	node tests/unit-executable.mjs ./build/l
	node tests/modes.mjs ./build/l
	node tests/lnix.mjs ./build/l
	node tests/lpkg-semver.mjs ./build/l
	node tests/lpkg-local.mjs ./build/l
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/frontend.c $(LDFLAGS) -o build/frontend-test
	./build/frontend-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/faults.c $(LDFLAGS) -Wl,--wrap=calloc,--wrap=fopen,--wrap=fread,--wrap=ferror,--wrap=fclose,--wrap=stat,--wrap=readlink,--wrap=tmpfile,--wrap=fwrite,--wrap=fork,--wrap=pipe,--wrap=waitpid -o build/faults-test
	./build/faults-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/verifier.c $(LDFLAGS) -o build/verifier-test
	./build/verifier-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/observer.c $(LDFLAGS) -o build/observer-test
	./build/observer-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/tasks.c $(LDFLAGS) -o build/tasks-test
	./build/tasks-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/hostcall.c $(LDFLAGS) -o build/hostcall-test
	./build/hostcall-test
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/hostfs.c $(LDFLAGS) -o build/hostfs-test
	./build/hostfs-test
	$(MAKE) fuzz

fuzz:
	mkdir -p build
	$(CC) $(CPPFLAGS) $(CFLAGS) -DL_NO_MAIN $(SOURCES) tests/fuzz.c $(LDFLAGS) -o build/fuzz-test
	./build/fuzz-test

sanitize:
	$(MAKE) clean
	$(MAKE) CFLAGS='-std=c11 -O1 -g -Wall -Wextra -Wpedantic -Werror -fsanitize=address,undefined -fno-omit-frame-pointer -fno-pie' LDFLAGS='-fsanitize=address,undefined -no-pie' test

coverage:
	CC='$(CC)' node tests/coverage.mjs

clean:
	rm -f build/l $(STAGE1_TARGETS)
	rm -f build/lpkg build/lpkg.lbc
