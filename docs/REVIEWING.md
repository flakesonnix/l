# Reviewing stacked PRs

## Merge procedure

1. Record the exact PR head, read the diff and review conversations, and
   post review comments. Resolve blocking findings before merging.
   Self-review is not independent approval.
2. Wait for dependencies to reach `main`, then retarget the next PR to
   `main`. Review the new diff and check results for the current head.
3. Compare `git merge-tree --write-tree origin/main <head>` with
   `git rev-parse '<head>^{tree}'`. If the trees differ, test the merge
   tree; passing checks on the PR head do not cover the combined tree.
4. Create a merge commit from the reviewed head. Don't bypass branch
   protection or auto-merge without review.
5. Fetch the result. Verify the parents and tree, then check CI on the
   resulting `main` commit separately from the PR checks.

Don't merge a stacked PR into its feature-branch base. Preserve the
original commits and review branches. Squash and rebase merges require
deliberate restacking and don't retain the original commit IDs on `main`.

## What to check

- Preserve the [module rules](../spec/module-system-v0.1.1.md), exact typing
  and left-to-right evaluation. Specification examples need not be runnable
  in the bootstrap. Keep Stage 0 compilation, Stage 1 syntax checking and
  Stage 1 compilation distinct.
- For I/O, check EOF, byte preservation and stream failures. For static
  arrays, check identity across imports, bounds, limits and fresh storage
  after success or trap.
- For the observer API, check event order, arm identities, null callbacks
  and unchanged execution budgets.
- For Stage 1 parsers, check arena ownership, first-error rollback, shared
  budgets and agreement between source and bytecode execution.
- For tooling, check pinned inputs, installed manifest paths, test isolation,
  sanitizer runs and the Stage 0 C coverage gate.

Use the [targeted checks](DEVELOPMENT.md#targeted-checks) for the area being
changed. For docs, also check relative links and example commands. Review
the eventual [syntax replacement](../README.md#source-syntax-status) as a
source migration, separately from provisional parser changes.

## Original stack

These are historical review bases and commits, not current branch or
check status. The stack started on `e081fb3` (literal-backed strings,
bytecode 1.7); the earlier array reference `f9284b1` remains in history.
Each initial PR was based on the preceding branch, starting at `main`.

| Review | Branch | Implementation |
| --- | --- | --- |
| [CI #1](https://github.com/flakesonnix/l/pull/1) | `review/ci` | `42bbba8`, `b11fd3d` |
| [Byte I/O #2](https://github.com/flakesonnix/l/pull/2) | `review/byte-io` | `c8b2ea4` |
| [Static buffers #3](https://github.com/flakesonnix/l/pull/3) | `review/static-buffers` | `e6e264f` |
| [Buffer models #4](https://github.com/flakesonnix/l/pull/4) | `review/buffer-models` | `3183c5a` |
| [VM observer #5](https://github.com/flakesonnix/l/pull/5) | `review/vm-observer` | `a9fb490` |
| [Nix flake #6](https://github.com/flakesonnix/l/pull/6) | `review/nix-flake` | `9287094`, `80b802b` |
| [Docs #8](https://github.com/flakesonnix/l/pull/8) | `review/docs` | `a1c639f` |

Review-only merge commits carried CI forward without rewriting the
implementation commits. The follow-up PRs through #18 also merged:

| Review | Branch | Merge |
| --- | --- | --- |
| [CI concurrency #9](https://github.com/flakesonnix/l/pull/9) | `review/ci-concurrency` | `850f008` |
| [Lexer #10](https://github.com/flakesonnix/l/pull/10) | `review/stage1-lexer` | `530f7af` |
| [Expressions #11](https://github.com/flakesonnix/l/pull/11) | `review/stage1-expressions` | `bc8f343` |
| [Statements #12](https://github.com/flakesonnix/l/pull/12) | `review/stage1-statements` | `c1d9508` |
| [Local declarations #13](https://github.com/flakesonnix/l/pull/13) | `review/stage1-local-declarations` | `be0a777` |
| [Module/import headers #14](https://github.com/flakesonnix/l/pull/14) | `review/stage1-module-headers` | `6ab20be` |
| [Function files #15](https://github.com/flakesonnix/l/pull/15) | `review/stage1-functions` | `4ce64b8` |
| [Namespaces #16](https://github.com/flakesonnix/l/pull/16) | `review/stage1-namespaces` | `562fcad` |
| [Type aliases #17](https://github.com/flakesonnix/l/pull/17) | `review/stage1-type-aliases` | `45493c6` |
| [Global storage #18](https://github.com/flakesonnix/l/pull/18) | `review/stage1-global-storage` | `20881dc` |

PRs #13–#18 received self-review comments before merging in dependency
order. The proposed and actual merge trees matched their tested PR heads.
At #18, `make test`, `make coverage` and the PR-head CI jobs passed.
The [resulting `main` run](https://github.com/flakesonnix/l/actions/runs/43041429246)
is separate from those checks.
