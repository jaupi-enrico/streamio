# Multi-stage build: the toolchain (tsc, vite, react, ffmpeg.wasm, ...) is
# needed only to *produce* dist/, so it stays in the build stage and never
# reaches the image that runs.

# ── build: compile the backend and the React frontend into dist/ ──────────────
FROM node:24-alpine AS build
WORKDIR /app

COPY package*.json ./
# package.json links a local package (file:vendor/...), so npm ci needs it.
COPY vendor ./vendor
RUN npm ci

COPY . .
RUN npm run build

# ── deps: production-only node_modules ────────────────────────────────────────
FROM node:24-alpine AS deps
WORKDIR /app

COPY package*.json ./
COPY vendor ./vendor
# bcrypt ships prebuilt binaries; if a platform lacks one, node-gyp needs a
# toolchain — it lives only in this stage, so it never reaches the final image.
RUN apk add --no-cache python3 make g++ \
 && npm ci --omit=dev \
 && npm cache clean --force

# ── runtime ───────────────────────────────────────────────────────────────────
FROM node:24-alpine

# ffmpeg: transcodes local-provider uploads to HLS
# (services/transcode.service.ts) — a non-Docker dev run needs ffmpeg/ffprobe
# on PATH too.
RUN apk add --no-cache ffmpeg

WORKDIR /app

# Everything the server reads at runtime is resolved from the working
# directory: package.json (version.ts), database/migrations (migrator.ts) and
# dist/ (compiled server + dist/frontend). Nothing else is needed.
COPY package.json ./
# node_modules/domutils is a symlink into it.
COPY vendor ./vendor
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY database/migrations ./database/migrations

# Build stamp. The image has no .git to inspect at runtime, so the commit is
# baked in here and read by version.ts; "unknown" is fine for a local build.
ARG GIT_SHA=unknown
ARG BUILD_TIME=
ENV GIT_SHA=$GIT_SHA
ENV BUILD_TIME=$BUILD_TIME

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "dist/index.js"]
