# StellarLend developer entry points.
# Thin wrappers around the existing `justfile` and npm workspace scripts:
# build logic stays in one place only.

.DEFAULT_GOAL := help
.PHONY: help dev fmt check lint test ci devnet local-net local-net-down clean \
	accrual-index accrual-index-check accrual-index-test

# Runs TypeScript tooling without a build step (Node >= 22.18).
TS_NODE := node --no-warnings --experimental-strip-types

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
