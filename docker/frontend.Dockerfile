# Multi-stage build for SubVault React SPA served via Nginx on internal port 80
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src

RUN npm run build

FROM nginx:1.27-alpine AS production

COPY docker/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY docker/nginx/15-configure-trusted-proxies.sh /docker-entrypoint.d/15-configure-trusted-proxies.sh
RUN chmod +x /docker-entrypoint.d/15-configure-trusted-proxies.sh
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:80/ >/dev/null || exit 1
