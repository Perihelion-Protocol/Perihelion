# Contributing to Perihelion

Thanks for helping. Perihelion is a Stellar-only settlement protocol: a Soroban
contract, a TypeScript SDK, and a reference solver.

## Setup

Requirements: Node 22 or later (`.nvmrc`), and Rust at the version pinned in
`rust-toolchain.toml`.

```sh
npm ci
make build
make test
make lint
```

Install the git hooks once with `npx lefthook install`.

## Workflow

1. Open an issue for anything non-trivial, so the design can be agreed first.
2. Branch from `main`. Keep changes focused.
3. Add or update tests with the change. CI runs `make test` and `make lint`.
4. Open a pull request. The title must be a Conventional Commit, such as
   `feat(sdk): add cancel builder` or `fix(soroban): reject zero fills`.

### Scopes

| Scope | Covers |
| --- | --- |
| `soroban` | `contracts/soroban` |
| `sdk` | `sdk/` |
| `solver` | `solver/` |
| `scripts` | `scripts/` and tooling |
| `ci` | `.github/` |
| `deps`, `deps-dev` | Dependabot updates |

### Commit and PR rules

- Use Conventional Commit types: `feat`, `fix`, `docs`, `style`, `refactor`,
  `perf`, `test`, `chore`, `ci`.
- User-visible changes add an entry to `CHANGELOG.md`, unless the PR is labelled
  `no-changelog`.
- Keep the PR description accurate about what the change does and does not do.

## Checks

| Command | What it runs |
| --- | --- |
| `make test-ts` | SDK and solver tests (`node:test`) |
| `make test-soroban` | Soroban contract tests |
| `make lint` | ESLint, `tsc --noEmit`, and `cargo clippy -D warnings` |
| `make fmt` | Prettier and `cargo fmt` |

The pre-commit hooks in `.lefthook.yml` run clippy, typecheck, `cargo fmt`, the
SPDX header check, and guards against merge-conflict markers, build artefacts
and debug logging.

Every TypeScript and Rust source file must start with
`// SPDX-License-Identifier: MIT` within its first five lines.

## Security review policy

Some files move funds or define the intent format. A change to any of them
needs approval from `@Perihelion-Protocol/maintainers` (see `.github/CODEOWNERS`)
and a second reviewer.

| Path | Why it is sensitive |
| --- | --- |
| `contracts/soroban/settlement/src/lib.rs` | Every fund movement, authorisation check and pause control |
| `sdk/src/types.ts` | The intent and lock parameter shapes |
| `sdk/src/validate.ts` | Pre-submission checks that stop malformed intents |
| `sdk/src/settlement.ts` | Transaction construction for lock, fill and cancel |
| `.github/workflows/` | Required checks and permissions |

Report vulnerabilities privately. See [SECURITY.md](./SECURITY.md).

## Release process

Releases are tagged `vX.Y.Z` with a matching `CHANGELOG.md` section. See
[RELEASING.md](./RELEASING.md) for the steps and what is still manual.

## Code of conduct

Participation is governed by [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
