# StellarLend developer entry points.
# Thin wrappers around the existing `justfile` and npm workspace scripts:
# build logic stays in one place only.

.DEFAULT_GOAL := help
.PHONY: help dev fmt check lint test ci devnet local-net local-net-down clean \
	accrual-index accrual-index-check accrual-index-test

# Runs TypeScript tooling without a build step (Node >= 22.18).
TS_NODE := node --no-warnings --experimental-strip-types
.PHONY: help dev fmt check lint test ci devnet local-net local-net-down clean position-nft-check position-nft-test position-nft-docs volatility-replay-check volatility-replay-test volatility-replay-docs reserve-factor-check reserve-factor-test reserve-factor-docs

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-18s %s\n", $$1, $$2}'

dev: ## Bootstrap dev environment (prereqs + workspace install)
	@bash scripts/dev.sh

fmt: ## Format Rust and check TypeScript formatting
	@just fmt
	@npx prettier --check "test/**/*.ts"

check: ## Type-check Rust workspace and TypeScript packages
	@just check
	@npm run typecheck

lint: ## Lint Rust with clippy and all npm workspaces
	@just clippy
	@npm run lint:all

test: ## Run Rust workspace tests and all npm workspace tests
	@just test
	@npm run test:all

ci: ## Run the full local CI suite
	@just ci

devnet: ## Bootstrap the local Stellar devnet
	@bash scripts/devnet/bootstrap.sh

local-net: ## Start local docker network
	@just local-net

local-net-down: ## Stop local docker network
	@just local-net-down

accrual-index: ## Recompute and publish the pool accrual index (contracts/migration/accrual_index)
	@$(TS_NODE) contracts/pool/accrual_index.ts publish

accrual-index-check: ## Fail if the published accrual index is out of date with rates.json
	@$(TS_NODE) contracts/pool/accrual_index.ts check

accrual-index-test: ## Run the accrual index tests
	@$(TS_NODE) --test contracts/migration/accrual_index/accrual_index.test.ts

clean: ## Remove build artifacts
	@cargo clean --manifest-path stellar-lend/Cargo.toml
	@rm -rf node_modules test-results coverage

position-nft-check: ## Type-check Position NFT Rust crate and backend module
	@cargo clippy --manifest-path contracts/risk/position_NFT/Cargo.toml --all-targets -- -D warnings
	@npx tsc --noEmit --strict backend/src/lib/position_NFT.ts

position-nft-test: ## Run Position NFT Rust and TypeScript unit tests
	@cargo test --manifest-path contracts/risk/position_NFT/Cargo.toml
	@npx vitest run backend/src/lib/__tests__/position_NFT.test.ts

position-nft-docs: ## Verify Position NFT documentation files exist
	@test -s contracts/risk/position_NFT/README.md
	@echo "Position NFT docs verified: contracts/risk/position_NFT/README.md"

volatility-replay-check: ## Type-check Volatility Replay Rust crate and TypeScript module
	@cargo clippy --manifest-path contracts/flashloan/volatility_replay/Cargo.toml --all-targets -- -D warnings
	@npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext packages/stellarlend-math/volatility_replay.ts

volatility-replay-test: ## Run Volatility Replay Rust and TypeScript unit tests
	@cargo test --manifest-path contracts/flashloan/volatility_replay/Cargo.toml
	@node --test packages/stellarlend-math/volatility_replay.test.ts

volatility-replay-docs: ## Verify Volatility Replay documentation files exist
	@test -s contracts/flashloan/volatility_replay/README.md
	@test -s packages/stellarlend-math/README.md
	@echo "Volatility Replay docs verified: contracts/flashloan/volatility_replay/README.md, packages/stellarlend-math/README.md"
reserve-factor-check: ## Type-check the governance reserve factor Rust crate and TypeScript module
	@cargo clippy --manifest-path contracts/governance/reserve_factor/Cargo.toml --all-targets -- -D warnings
	@npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext contracts/governance/reserve_factor/index.ts fuzz/reserve_factor.ts
reserve-factor-test: ## Run governance reserve factor Rust and TypeScript tests plus the fuzz harness
	@cargo test --manifest-path contracts/governance/reserve_factor/Cargo.toml
	@npx vitest run contracts/governance/reserve_factor/index.test.ts fuzz/reserve_factor.test.ts
reserve-factor-docs: ## Verify governance reserve factor documentation files exist
	@test -s contracts/governance/reserve_factor/README.md
	@test -s docs/reserve.md
	@echo "Reserve factor docs verified: contracts/governance/reserve_factor/README.md, docs/reserve.md"
