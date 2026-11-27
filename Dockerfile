# syntax=docker/dockerfile:1
# Zuneio API image. Targets:
#   runtime (default)  the API; the same image runs the worker with `node src/jobs/worker.js`
#   migrate            one-off release step: applies migrations, then syncs roles, permissions and
#                      catalogues (prisma/seed.js is idempotent and never overwrites existing data)
# Configuration comes only from the environment; no .env file is ever copied into the image.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS base
WORKDIR /app
# Prisma's engines link against OpenSSL.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci && npx prisma generate
COPY src ./src

FROM build AS migrate
ENV NODE_ENV=production
USER node
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && node prisma/seed.js"]

FROM build AS prune
# `npm prune --omit=dev` keeps the Prisma CLI because @prisma/client lists it as an optional peer.
# The running API never uses it, so packages the lockfile marks devOptional (needed only by dev
# tooling or that optional peer: the CLI and its dependencies) are removed too.
RUN npm prune --omit=dev \
  && node -e "const fs = require('fs'); for (const [path, p] of Object.entries(require('./package-lock.json').packages)) if (path && p.devOptional) fs.rmSync(path, { recursive: true, force: true })" \
  && rm -f node_modules/.bin/prisma

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prune /app/node_modules ./node_modules
COPY package.json ./
COPY prisma ./prisma
COPY src ./src
# Files stay root-owned and read-only for the app user.
USER node
EXPOSE 4000
# Liveness only. Readiness (/health/ready) is for the load balancer, which also stops routing
# traffic while the server drains on SIGTERM.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/server.js"]
