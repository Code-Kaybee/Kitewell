# syntax=docker/dockerfile:1
#
# Kitewell backend image. The build context is the repository root because the
# backend is an npm workspace and needs the root lockfile.
#
# Build: docker build -f backend/Dockerfile -t kitewell-backend .
# Run:   docker run --rm -p 8787:8787 --env-file backend/.env kitewell-backend

# Base image pinned by digest. Update the tag and digest together.
FROM node:22.13-bookworm-slim@sha256:83fdfa2a4de32d7f8d79829ea259bd6a4821f8b2d123204ac467fbe3966450fc AS deps
WORKDIR /app

# Workspace manifests only, so dependency layers cache without source changes.
COPY package.json package-lock.json ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json

# Production dependencies for the backend workspace only. Lifecycle scripts are
# skipped so no dependency install hook runs during the image build.
RUN npm ci --omit=dev -w backend --ignore-scripts \
    && npm cache clean --force


FROM node:22.13-bookworm-slim@sha256:83fdfa2a4de32d7f8d79829ea259bd6a4821f8b2d123204ac467fbe3966450fc AS runtime
WORKDIR /app/backend

# Fixed runtime settings: UTC keeps log timestamps and dates independent of the
# host locale, and PORT matches the exposed port and health check.
ENV NODE_ENV=production \
    TZ=UTC \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PORT=8787 \
    STORE_PATH=/data/kitewell-store.json

# Only production dependencies, the backend manifest and backend/src are copied.
# Secrets never enter a layer; pass them at runtime through the environment.
COPY --from=deps /app/node_modules /app/node_modules
COPY backend/package.json ./package.json
COPY backend/src ./src

# The only writable path at runtime is /data (the store directory).
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM
CMD ["node", "src/index.js"]
