# Perihelion task runner — Stellar-only (TypeScript SDK + solver, Rust/Soroban settlement contract).

.PHONY: help build build-ts build-soroban test test-ts test-soroban lint lint-ts lint-soroban fmt fmt-ts fmt-soroban deploy clean

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-16s %s\n", $$1, $$2}'

build: build-ts build-soroban ## Build every stack

build-ts: ## Build the TypeScript SDK and solver
	npm run build

build-soroban: ## Build the Soroban settlement contract for wasm
	cd contracts/soroban && cargo build --release --target wasm32-unknown-unknown -p perihelion-settlement

test: test-ts test-soroban ## Run every test suite

test-ts: ## Run SDK and solver tests
	npm test

test-soroban: ## Run Soroban contract tests
	cd contracts/soroban && cargo test

lint: lint-ts lint-soroban ## Lint every stack

lint-ts: ## Lint and type-check TypeScript
	npm run lint
	npm run typecheck

lint-soroban: ## Clippy on the Soroban contract, warnings are errors
	cd contracts/soroban && cargo clippy --all-targets -- -D warnings

fmt: fmt-ts fmt-soroban ## Format every stack

fmt-ts: ## Format TypeScript with Prettier
	npm run fmt

fmt-soroban: ## Format Rust
	cd contracts/soroban && cargo fmt

deploy: ## Build, deploy and configure the settlement contract (see scripts/deploy-settlement.sh)
	./scripts/deploy-settlement.sh

clean: ## Remove build artefacts
	npm run clean
	cd contracts/soroban && cargo clean
