# Multi-stage non-root Node.js 22 image for SubVault API, Migrations, and Worker
FROM node:22-alpine AS builder

ARG APP_VERSION=0.0.0-dev
ARG APP_GIT_SHA=unknown

WORKDIR /app/backend

COPY backend/package.json backend/package-lock.json ./
RUN npm ci

COPY backend/tsconfig.json backend/drizzle.config.ts ./
COPY backend/src ./src

RUN npm run build && cp -r src/db/migrations dist/db/migrations

FROM node:22-alpine AS production

ARG APP_VERSION=0.0.0-dev
ARG APP_GIT_SHA=unknown

ENV NODE_ENV=production
WORKDIR /app/backend

COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=node:node /app/backend/dist ./dist

ENV APP_VERSION=${APP_VERSION} APP_GIT_SHA=${APP_GIT_SHA}

USER node

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/v1/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]
