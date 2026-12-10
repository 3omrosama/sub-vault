# Isolated PostgreSQL 16 validation runner image for SubVault Phase 2 verification.
# Does not contain any production secrets or runtime credentials.
FROM node:22-alpine

RUN apk add --no-cache postgresql17-client bash

WORKDIR /workspace/backend

# Copy read-only repo files inspected by phase2.bootstrap_env.integration.test.ts
COPY docker-compose.yml docker-compose.dev.yml /workspace/
COPY scripts/install.sh /workspace/scripts/install.sh

# Install backend dependencies (including vitest, tsx, drizzle-orm, pg)
COPY backend/package.json backend/package-lock.json ./
RUN npm ci

# Copy backend TypeScript sources, migrations, and configuration
COPY backend/tsconfig.json backend/drizzle.config.ts backend/vitest.config.ts ./
COPY backend/src ./src

RUN chown -R node:node /workspace

USER node

CMD ["sh", "-c", "set -e && npm run lint && npm run build && npx tsx src/db/verifyPg16Validation.ts && npm run test -- --fileParallelism=false"]
