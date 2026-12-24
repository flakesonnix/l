{
  description = "Language L C11 Stage 0 bootstrap";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      lib = nixpkgs.lib;
      source = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./Makefile
          ./README.md
          ./bootstrap
          ./docs
          ./examples
          ./spec
          ./stdlib
          ./tests
        ];
      };
      environments = lib.genAttrs systems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          compiler = pkgs.stdenv.mkDerivation {
            pname = "language-l-stage0";
            version = "0.1.0-stage0";
            src = source;
            strictDeps = true;
            nativeBuildInputs = [
              pkgs.git
              pkgs.nodejs_22
              pkgs.openssl.bin
            ];
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              make test
              runHook postCheck
            '';
            installPhase = ''
              runHook preInstall
              install -Dm755 build/l "$out/bin/l"
              mkdir -p "$out/libexec/lpkg"
              cp build/lpkg-native.lbc "$out/libexec/lpkg/"
              mkdir -p "$out/share/l"
              mkdir -p "$out/share/l/bootstrap"
              cp -r README.md docs examples spec stdlib "$out/share/l/"
              cp -r bootstrap/stage1 "$out/share/l/bootstrap/"
              runHook postInstall
            '';
            doInstallCheck = true;
            installCheckPhase = ''
              runHook preInstallCheck
              "$out/bin/l" check "$out/share/l/examples/answer.l" --manifest "$out/share/l/examples/package.json"
              "$out/bin/l" check "$out/share/l/examples/io_demo.l" --manifest "$out/share/l/examples/package.json"
              for example in answer choose constants aliases namespaces enums records scalars aggregates functions bindings ranges condition; do
                "$out/bin/l" compile "$out/share/l/examples/replacement/$example.l" --manifest "$out/share/l/examples/replacement/package.json" -o "replacement-$example.lbc"
                "$out/bin/l" check "replacement-$example.lbc"
                status=0
                "$out/bin/l" run "$out/share/l/examples/replacement/$example.l" --manifest "$out/share/l/examples/replacement/package.json" || status=$?
                test "$status" -eq 42
                status=0
                "$out/bin/l" run "replacement-$example.lbc" || status=$?
                test "$status" -eq 42
              done
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/expression_main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/statement_main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/header_main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/function_main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              "$out/bin/l" check "$out/share/l/bootstrap/stage1/binding_main.l" --manifest "$out/share/l/bootstrap/stage1/package.json"
              runHook postInstallCheck
            '';
            meta = {
              description = "Verified C11 bootstrap compiler and bytecode VM for Language L";
              mainProgram = "l";
              platforms = systems;
            };
          };
          lpkg = pkgs.stdenv.mkDerivation {
            pname = "language-l-lpkg";
            version = lib.trim (builtins.readFile ./bootstrap/lpkg/VERSION);
            src = source;
            strictDeps = true;
            nativeBuildInputs = [
              pkgs.git
              pkgs.nodejs_22
              pkgs.makeWrapper
            ];
            buildPhase = ''
              runHook preBuild
              make lpkg
              runHook postBuild
            '';
            # The default stage0 derivation runs the full `make test` suite;
            # skip it here so tests are not run twice. The packaged tool is
            # exercised by installCheckPhase instead.
            doCheck = false;
            installPhase = ''
              runHook preInstall
              install -Dm755 build/l "$out/bin/l"
              mkdir -p "$out/libexec/lpkg"
              cp bootstrap/lpkg/*.mjs bootstrap/lpkg/VERSION "$out/libexec/lpkg/"
              cp build/lpkg.lbc build/lnix.lbc build/lpkg-native.lbc build/stage1-project-driver.lbc "$out/libexec/lpkg/"
              cp bootstrap/stage1/compile_project.mjs "$out/libexec/lpkg/"
              mkdir -p "$out/share/l/stdlib"
              cp -r stdlib/stage1 "$out/share/l/stdlib/"
              makeWrapper ${pkgs.nodejs_22}/bin/node "$out/bin/lpkg" \
                --add-flags "$out/libexec/lpkg/lpkg.mjs" \
                --prefix PATH : ${lib.makeBinPath [ pkgs.git ]}
              runHook postInstall
            '';
            doInstallCheck = true;
            installCheckPhase = ''
              runHook preInstallCheck
              bash tests/lpkg-installed.sh "$out"
              runHook postInstallCheck
            '';
            meta = {
              description = "Language L package manager with pinned Node.js and Git";
              mainProgram = "lpkg";
              platforms = systems;
            };
          };
          check =
            name: command:
            pkgs.stdenv.mkDerivation {
              pname = "language-l-${name}";
              version = "0.1.0-stage0";
              src = source;
              strictDeps = true;
              nativeBuildInputs = [
                pkgs.git
                pkgs.nodejs_22
                pkgs.openssl.bin
              ];
              # Coverage compiles at -O0; glibc fortification requires optimization.
              hardeningDisable = lib.optional (name == "coverage") "fortify";
              buildPhase = ''
                runHook preBuild
                ${command}
                runHook postBuild
              '';
              installPhase = ''
                mkdir -p "$out"
                if test -f build/coverage/report.json; then
                  cp build/coverage/report.json "$out/report.json"
                fi
                touch "$out/passed"
              '';
            };
        in
        {
          inherit pkgs compiler lpkg;
          checks = {
            test = compiler;
            lpkg = lpkg;
            coverage = check "coverage" "make coverage";
            sanitize = check "sanitize" "make sanitize";
            format = pkgs.runCommand "language-l-nix-format" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
              nixfmt --check ${./flake.nix}
              touch "$out"
            '';
            workflow =
              pkgs.runCommand "language-l-workflow-lint"
                {
                  nativeBuildInputs = [
                    pkgs.actionlint
                    pkgs.nodejs_22
                  ];
                }
                ''
                  actionlint ${./.github/workflows/ci.yml}
                  node ${./tests/workflow.mjs} ${./.github/workflows/ci.yml}
                  touch "$out"
                '';
          };
          shell = pkgs.mkShell {
            inputsFrom = [ compiler ];
            # Keep direct `make coverage` compatible with its -O0 instrumentation.
            hardeningDisable = [ "fortify" ];
            packages = [
              pkgs.gnumake
              pkgs.nodejs_22
              pkgs.git
              pkgs.gh
              pkgs.nixfmt
              pkgs.actionlint
            ];
          };
        }
      );
    in
    {
      packages = lib.mapAttrs (_: env: {
        default = env.compiler;
        l-stage0 = env.compiler;
        lpkg = env.lpkg;
      }) environments;
      apps = lib.mapAttrs (_: env: {
        default = {
          type = "app";
          program = "${env.compiler}/bin/l";
        };
        lpkg = {
          type = "app";
          program = "${env.lpkg}/bin/lpkg";
        };
      }) environments;
      checks = lib.mapAttrs (_: env: env.checks) environments;
      devShells = lib.mapAttrs (_: env: { default = env.shell; }) environments;
      formatter = lib.mapAttrs (_: env: env.pkgs.nixfmt) environments;
    };
}
