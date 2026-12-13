.DEFAULT_GOAL := help

NPM ?= npm
NODE ?= node
VERCEL ?= npx --yes vercel@63.1.2
VERCEL_SCOPE ?= 0xadnans-projects
VERCEL_PROJECT ?= openpapers

# ── Self-Hosted VPS (set VPS_HOST and optional VPS_USER in gitignored .env) ──
VPS_HOST    ?= $(shell grep -E '^VPS_HOST=' .env 2>/dev/null | head -n1 | cut -d= -f2-)
VPS_USER    ?= $(or $(shell grep -E '^VPS_USER=' .env 2>/dev/null | head -n1 | cut -d= -f2-),ubuntu)
VPS_DIR     ?= /opt/openpapers
VPS_SSH_KEY ?= ~/.ssh/id_ed25519
SSH_CMD     := ssh -i $(VPS_SSH_KEY) -o BatchMode=yes $(VPS_USER)@$(VPS_HOST)
COMPOSE_VPS := docker compose -f docker-compose.yml -f docker-compose.vps.yml --env-file .env.docker
REQUIRE_VPS := @test -n "$(VPS_HOST)" || { echo "ERROR: Set VPS_HOST=<your-vps-host> in .env or environment" >&2; exit 1; }

RSYNC_EXCLUDES := \
	--exclude '.git' \
	--exclude 'node_modules' \
	--exclude '.venv' \
	--exclude 'dist' \
	--exclude '.cache' \
	--exclude 'rea' \
	--exclude 'test-results' \
	--exclude 'playwright-report' \
	--exclude '.vercel' \
	--exclude '.env' \
	--exclude '.env.local' \
	--exclude '.env.docker' \
	--exclude '.env.production'

.PHONY: help install dev frontend backend worker migrate build build-frontend build-backend test test-e2e check previews docker-up docker-down docker-logs vps-sync deploy deploy-vps deploy-frontend deploy-backend deploy-checked vps-status vps-logs vps-health vps-restart vps-down vps-ssh link deploy-vercel deploy-prebuilt preview vercel-logs vercel-status logs status push

help:
	@printf '%s\n' \
	  'make dev              Start frontend and backend with optional .env' \
	  'make frontend         Start Vite on port 5173' \
	  'make backend          Start the API on port 3001' \
	  'make worker           Run the durable graph worker' \
	  'make migrate          Apply graph migrations (requires DATABASE_URL)' \
	  'make build            Build frontend and Vercel API bundle' \
	  'make check            Run backend tests, build, and browser tests' \
	  'make docker-up        Start local Docker stack on http://127.0.0.1:8080' \
	  'make docker-down      Stop local Docker stack' \
	  'make deploy           Sync & deploy Open Papers Docker stack to VPS (/opt/openpapers)' \
	  'make deploy-checked   Run backend tests, then deploy to VPS' \
	  'make vps-sync         Sync code to VPS without restarting containers' \
	  'make vps-status       Show Open Papers VPS containers + live CPU/RAM usage' \
	  'make vps-logs         Tail Open Papers VPS logs (override service: SVC=app)' \
	  'make vps-health       Verify /api/health and /api/auth/config on VPS' \
	  'make vps-restart      Restart VPS containers without rebuilding (optional: SVC=app)' \
	  'make vps-down         Stop Open Papers containers on VPS' \
	  'make vps-ssh          Open an SSH shell on the VPS in /opt/openpapers' \
	  'make deploy-vercel    Legacy Vercel production deploy' \
	  'make push             Push committed changes to origin/main (no auto-commit)'

install:
	$(NPM) ci

dev:
	$(NODE) --env-file-if-exists=.env node_modules/concurrently/dist/bin/concurrently.js -k "$(MAKE) frontend" "$(MAKE) backend"

frontend:
	$(NPM) exec vite -- --host 0.0.0.0

backend:
	$(NODE) --env-file-if-exists=.env --watch --import tsx server/index.ts

worker:
	$(NPM) run graph:worker

migrate:
	$(NPM) run graph:migrate

build:
	$(NPM) run build:vercel

build-frontend:
	$(NPM) run build

build-backend:
	$(NODE) scripts/build-vercel.mjs

test:
	$(NPM) test

test-e2e:
	$(NPM) run test:e2e

# Serial execution keeps browser tests on the freshly built frontend, including with -j.
check:
	$(MAKE) test
	$(MAKE) build
	$(MAKE) test-e2e

previews:
	$(NODE) --import tsx scripts/build-featured.ts

# ── Local Docker ──────────────────────────────────────────────────────────────

docker-up:
	docker compose --env-file .env.docker up --build -d

docker-down:
	docker compose --env-file .env.docker down

docker-logs:
	docker compose --env-file .env.docker logs -f --tail=100 $(SVC)

# ── Self-Hosted VPS Deployment ────────────────────────────────────────────────

vps-sync:
	$(REQUIRE_VPS)
	$(SSH_CMD) "mkdir -p $(VPS_DIR)"
	rsync -az --delete $(RSYNC_EXCLUDES) -e "ssh -i $(VPS_SSH_KEY) -o BatchMode=yes" ./ $(VPS_USER)@$(VPS_HOST):$(VPS_DIR)/

deploy deploy-vps deploy-frontend deploy-backend: vps-sync
	$(REQUIRE_VPS)
	$(SSH_CMD) "set -euo pipefail; cd $(VPS_DIR); \
		if [ ! -f .env.docker ]; then echo 'ERROR: Missing $(VPS_DIR)/.env.docker on VPS (copy .env.docker.example and fill secrets)' >&2; exit 1; fi; \
		$(COMPOSE_VPS) up --build -d --remove-orphans; \
		echo '==> Waiting for Open Papers health check...'; \
		for i in \$$(seq 1 30); do \
			if $(COMPOSE_VPS) exec -T caddy wget -qO- http://127.0.0.1:80/api/health >/dev/null 2>&1; then \
				echo '==> Open Papers is healthy!'; \
				$(COMPOSE_VPS) ps; \
				exit 0; \
			fi; \
			sleep 2; \
		done; \
		echo 'ERROR: Open Papers health check timed out' >&2; \
		$(COMPOSE_VPS) logs --tail=50 app caddy postgres; \
		exit 1"

deploy-checked:
	$(MAKE) test
	$(MAKE) deploy

vps-status status:
	$(REQUIRE_VPS)
	$(SSH_CMD) "cd $(VPS_DIR) && $(COMPOSE_VPS) ps && docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}' \$$($(COMPOSE_VPS) ps -q)"

vps-logs logs:
	$(REQUIRE_VPS)
	$(SSH_CMD) "cd $(VPS_DIR) && $(COMPOSE_VPS) logs -f --tail=100 $(SVC)"

vps-health:
	$(REQUIRE_VPS)
	$(SSH_CMD) "cd $(VPS_DIR) && $(COMPOSE_VPS) exec -T caddy wget -qO- http://127.0.0.1:80/api/health && echo '' && $(COMPOSE_VPS) exec -T caddy wget -qO- http://127.0.0.1:80/api/auth/config && echo ''"

vps-restart:
	$(REQUIRE_VPS)
	$(SSH_CMD) "cd $(VPS_DIR) && $(COMPOSE_VPS) restart $(SVC)"

vps-down:
	$(REQUIRE_VPS)
	$(SSH_CMD) "cd $(VPS_DIR) && $(COMPOSE_VPS) down"

vps-ssh:
	$(REQUIRE_VPS)
	ssh -i $(VPS_SSH_KEY) -t $(VPS_USER)@$(VPS_HOST) "cd $(VPS_DIR) && exec \$$SHELL -l"

# ── Legacy Vercel Targets ─────────────────────────────────────────────────────

link:
	$(VERCEL) link --project $(VERCEL_PROJECT) --scope $(VERCEL_SCOPE) --yes

deploy-vercel:
	$(VERCEL) deploy --prod --yes --scope $(VERCEL_SCOPE)

deploy-prebuilt:
	$(VERCEL) pull --yes --environment=production --scope $(VERCEL_SCOPE)
	$(VERCEL) build --prod
	$(VERCEL) deploy --prebuilt --prod --yes --scope $(VERCEL_SCOPE)

preview:
	$(VERCEL) deploy --yes --scope $(VERCEL_SCOPE)

vercel-logs:
	$(VERCEL) logs https://openpapers-psi.vercel.app --no-follow --scope $(VERCEL_SCOPE)

vercel-status:
	$(VERCEL) project inspect $(VERCEL_PROJECT) --scope $(VERCEL_SCOPE)

push:
	git push origin main
