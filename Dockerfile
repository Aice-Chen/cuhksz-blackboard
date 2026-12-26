FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npx tsc --noEmit && node scripts/bundle.mjs --server-only

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime

RUN groupadd --gid 10001 mcp \
    && useradd --uid 10001 --gid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin mcp \
    && install -d -m 0755 -o root -g root /app \
    && install -d -m 0700 -o 10001 -g 10001 /data

WORKDIR /app

COPY --from=builder --chown=root:root /build/build/server/server.mjs /app/server.mjs

ENV NODE_ENV=production \
    BB_RUNTIME_MODE=server \
    BB_SYNC_HOME=/data \
    HOST=0.0.0.0 \
    PORT=8000

USER 10001:10001

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8000) + '/health').then(async r => { const t = await r.text(); process.exit(r.status === 200 && t === 'ok' ? 0 : 1); }).catch(() => process.exit(1))"]

CMD ["node", "/app/server.mjs"]
