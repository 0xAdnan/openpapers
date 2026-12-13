# syntax=docker/dockerfile:1

# 1. Build React/Vite static frontend
FROM node:22-bookworm-slim AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY shared ./shared
COPY public ./public
RUN npm run build

# 2. Backend runtime (Node 22 + Python 3.12 + Graphify)
FROM node:22-bookworm-slim AS app
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    GRAPHIFY_PYTHON=/app/.venv/bin/python

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

RUN python3 -m venv /app/.venv \
  && /app/.venv/bin/pip install --no-cache-dir --upgrade pip \
  && /app/.venv/bin/pip install --no-cache-dir "graphifyy[leiden]" openai anthropic

COPY server ./server
COPY shared ./shared
COPY data ./data
COPY --from=frontend-build /app/dist ./dist

RUN mkdir -p /app/.cache && chown node:node /app /app/.cache
USER node
EXPOSE 3001
CMD ["node", "--import", "tsx", "server/index.ts"]

# 3. Caddy static frontend + reverse proxy (serves dist/ directly, proxies /api & /auth/v1)
FROM caddy:2-alpine AS web
COPY --from=frontend-build /app/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
EXPOSE 80 443
