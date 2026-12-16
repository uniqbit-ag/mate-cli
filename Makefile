# Developer shortcuts for the mate workspace. Every target wraps a Bun command;
# the root package.json scripts stay the source of truth. Run `make help`.
#
# Targets are namespaced as group:action, e.g. `make studio:dev`. Make needs the
# colon escaped where a target is defined (`studio\:dev:`), but not on the
# command line. Make does not resolve escaped names in a prerequisite list, so a
# target that runs other targets calls each one with
# `$(MAKE) --no-print-directory <target>` in its recipe instead.

BUN       ?= bun
MATE      := $(BUN) apps/mate-cli/src/cli.ts
STUDIO    := packages/mate-studio

# Studio: `make studio:dev PORT=4200 COMPANION=../my-companion STUDIO_FLAGS=`
# STUDIO_FLAGS is passed to `studio serve` as given; `--terminal` needs
# `--writable`, and an empty value serves Studio read-only.
PORT         ?= 4180
COMPANION    ?=
STUDIO_FLAGS ?= --writable --terminal
SERVE_ARGS   := --port $(PORT) $(STUDIO_FLAGS) $(if $(COMPANION),--companion $(COMPANION))

# Appliance: `make appliance:up COMPANION=../my-companion`
APPLIANCE_ARGS := $(if $(COMPANION),--companion $(COMPANION))

.DEFAULT_GOAL := help

.PHONY: help

help: ## List the targets
	@awk '/^## / { printf "\n\033[1m%s\033[0m\n", substr($$0, 4); next } \
	/^[a-zA-Z_-]+(\\:[a-zA-Z_-]+)*:.*## / { \
		desc = $$0; sub(/.*## /, "", desc); \
		name = $$0; gsub(/\\:/, "\001", name); sub(/:.*/, "", name); gsub(/\001/, ":", name); \
		printf "  \033[36m%-18s\033[0m %s\n", name, desc }' $(MAKEFILE_LIST)

## Repo

repo\:install: ## Install workspace dependencies
	$(BUN) install

## Studio

studio\:build: ## Build Studio's browser app once
	cd $(STUDIO) && $(BUN) run build

studio\:serve: ## Serve Studio from source with the current build
	$(MATE) studio serve $(SERVE_ARGS)

studio\:start: ## Build Studio, then serve it
	@$(MAKE) --no-print-directory studio:build
	@$(MAKE) --no-print-directory studio:serve

# The watch build runs in the background. On exit, whether from Ctrl-C or the
# server stopping, stop_tree stops it and every process below it (bun run
# starts vite as a child).
studio\:dev: ## Rebuild Studio on change and serve it (Ctrl-C stops both)
	@$(MAKE) --no-print-directory studio:build
	@(cd $(STUDIO) && exec $(BUN) run build --watch) & watch_pid=$$!; \
	stop_tree() { for child in $$(pgrep -P "$$1"); do stop_tree "$$child"; done; kill "$$1" 2>/dev/null; }; \
	trap 'status=$$?; stop_tree "$$watch_pid"; exit $$status' EXIT; \
	trap 'exit 130' INT TERM; \
	$(MATE) studio serve $(SERVE_ARGS)

## Appliance (container built from this working tree)

appliance\:up: ## Start the local appliance
	$(BUN) run appliance:local $(APPLIANCE_ARGS)

appliance\:down: ## Stop the local appliance
	$(BUN) run appliance:local:down

appliance\:reset: ## Stop the local appliance and delete its volumes
	$(BUN) run appliance:local:reset

appliance\:logs: ## Follow the local appliance's logs
	$(BUN) run appliance:local:logs

## Docs

docs\:dev: ## Run the docs site in dev mode
	$(BUN) run docs

docs\:build: ## Build the docs site
	$(BUN) run docs:build

## Quality

test\:all: ## Run all package tests
	$(BUN) run test

test\:unit: ## Run unit tests
	$(BUN) run test:unit

test\:integration: ## Run integration tests
	$(BUN) run test:integration

types\:check: ## Typecheck the CLI and VS Code extension
	$(BUN) run typecheck

lint\:check: ## Lint
	$(BUN) run lint

lint\:fix: ## Lint and apply fixes
	$(BUN) run lint:fix

format\:write: ## Format the code
	$(BUN) run format

format\:check: ## Check formatting
	$(BUN) run format:check

check\:all: ## Run lint, format check, typecheck and tests
	@$(MAKE) --no-print-directory lint:check
	@$(MAKE) --no-print-directory format:check
	@$(MAKE) --no-print-directory types:check
	@$(MAKE) --no-print-directory test:all
