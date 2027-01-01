# ── deps ────────────────────────────────────────────────────────────────────
# Install all npm dependencies once. Copy only manifests so this layer is
# cached as long as package-lock.json doesn't change.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ libvips-dev && \
    rm -rf /var/lib/apt/lists/*
# Root workspace manifest + all workspace manifests (needed by npm workspaces ci)
COPY package*.json ./
COPY packages/bot/package*.json packages/bot/
COPY packages/ws/package*.json packages/ws/
COPY packages/web/package*.json packages/web/
COPY packages/vision/package*.json packages/vision/
COPY packages/shared/package*.json packages/shared/
COPY packages/duel-server/package*.json packages/duel-server/
COPY packages/e2e/package*.json packages/e2e/
COPY packages/worker/package*.json packages/worker/
COPY patches/ patches/
RUN npm ci && find /app -type f -name '*.map' -delete

# ── build ────────────────────────────────────────────────────────────────────
# Build non-web packages via turbo (respects dependency order).
# Prune without lifecycle scripts so native addons and patch-package edits are not
# re-extracted from the registry. Re-apply patches afterward (postinstall would
# not run under --ignore-scripts).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx turbo run build --filter='!@yugioh-discord-bot/web' \
    && find /app -type f -name '*.map' -delete

# Web only needs shared and vision. Service sources never enter this stage.
FROM deps AS shared-build
COPY tsconfig.json ./
COPY packages/shared packages/shared
RUN npm run build --workspace=packages/shared && find /app/packages/shared -type f -name '*.map' -delete

FROM shared-build AS web-source
COPY packages/vision packages/vision
COPY packages/web packages/web

FROM web-source AS web-build
# Turbo's strict env filter would drop an undeclared Clerk key.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_Y2xlcmsuZXhhbXBsZS5jb20k
ARG NEXT_PUBLIC_SENTRY_DSN=
ARG NEXT_PUBLIC_POSTHOG_KEY=
ARG SENTRY_ENVIRONMENT=
ARG SENTRY_RELEASE=
ARG SENTRY_ORG=
ARG SENTRY_PROJECT=
ARG SENTRY_GENERATE_SOURCEMAPS=0
ARG SKIP_NEXT_TYPECHECK=0
# No upload credentials in Test builds. Export exact maps privately, then remove
# maps and Turbopack data before copying any public runtime/cache content.
RUN mkdir -p packages/web/.next/cache \
    && rm -rf packages/web/.next/cache/turbopack \
    && SKIP_NEXT_TYPECHECK="$SKIP_NEXT_TYPECHECK" NEXT_BUILD_FS_CACHE=0 SENTRY_GENERATE_SOURCEMAPS="$SENTRY_GENERATE_SOURCEMAPS" \
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY" \
    NEXT_PUBLIC_SENTRY_DSN="$NEXT_PUBLIC_SENTRY_DSN" \
    NEXT_PUBLIC_POSTHOG_KEY="$NEXT_PUBLIC_POSTHOG_KEY" \
    SENTRY_ENVIRONMENT="$SENTRY_ENVIRONMENT" SENTRY_RELEASE="$SENTRY_RELEASE" \
    SENTRY_ORG="$SENTRY_ORG" SENTRY_PROJECT="$SENTRY_PROJECT" npm run build --workspace=packages/web \
    && mkdir /sentry \
    && if [ "$SENTRY_GENERATE_SOURCEMAPS" = 1 ]; then \
         cd /app/packages/web/.next \
         && find server static -type f \( -name '*.js' -o -name '*.map' \) -print0 \
           | tar --null -T - -czf /sentry/web-sourcemaps.tar.gz \
         && cd /app; \
       fi \
    && find /app -type f -name '*.map' -delete \
    && rm -rf packages/web/.next/cache/turbopack \
    && test -z "$(find packages/web/.next/cache -type d -name turbopack -print -quit)"
# Only the builder-local web-build stage holds private maps. Never export its
# intermediate layers to a public mode=max registry cache.
FROM scratch AS web-sourcemaps
COPY --from=web-build /sentry/ /

FROM build AS runtime-deps
RUN npm prune --omit=dev --ignore-scripts && npx patch-package --error-on-fail \
    && find /app -type f -name '*.map' -delete

# ── bot ──────────────────────────────────────────────────────────────────────
# Compile only the bot and shared package; no duel engine build is required.
FROM deps AS bot-build
COPY tsconfig.json ./
COPY packages/shared packages/shared
COPY packages/bot packages/bot
RUN npm run build --workspace=packages/bot && find /app -type f -name '*.map' -delete

# Install only this service's production dependencies. Native SQLite is rebuilt
# with the compiler toolchain from deps; build tools stay outside the final image.
FROM deps AS bot-runtime-deps
RUN npm ci --omit=dev --include=optional --ignore-scripts --workspace=packages/bot --workspace=packages/shared --include-workspace-root=false \
    && npm rebuild better-sqlite3 \
    && find /app -type f -name '*.map' -delete

FROM node:22-bookworm-slim AS bot
WORKDIR /app
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=160
COPY --from=bot-build /app/package*.json ./
COPY --from=bot-runtime-deps /app/node_modules ./node_modules
COPY --from=bot-build /app/packages/shared/package*.json packages/shared/
COPY --from=bot-build /app/packages/shared/dist packages/shared/dist
COPY --from=bot-build /app/packages/shared/data/effects packages/shared/data/effects
COPY --from=bot-build /app/packages/shared/data/staples/usage.json packages/shared/data/staples/usage.json
COPY --from=bot-build /app/packages/shared/data/staples/bridge-observations.json packages/shared/data/staples/bridge-observations.json
COPY --from=bot-build /app/packages/bot/package*.json packages/bot/
COPY --from=bot-build /app/packages/bot/dist packages/bot/dist
COPY --from=bot-build /app/packages/bot/assets packages/bot/assets
# Fail the image build if npm omitted the native package for this libc/arch.
RUN node -e "require('@resvg/resvg-js')"
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 CMD ["node", "packages/bot/dist/healthcheck.js"]
CMD ["sh", "-c", "node packages/bot/dist/deploy-commands.js && exec node --import ./packages/bot/dist/instrument.js packages/bot/dist/index.js"]

# ── ws ───────────────────────────────────────────────────────────────────────
# Production stage for the Socket.IO WebSocket server.
FROM node:22-bookworm-slim AS ws
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
COPY --from=runtime-deps /app/node_modules ./node_modules
# Shared package (symlink target for @yugidraft/shared; ws duel auth imports it)
COPY --from=build /app/packages/shared/package*.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/shared/data/effects packages/shared/data/effects
COPY --from=build /app/packages/shared/data/staples/usage.json packages/shared/data/staples/usage.json
COPY --from=build /app/packages/shared/data/staples/bridge-observations.json packages/shared/data/staples/bridge-observations.json
COPY --from=build /app/packages/ws/package*.json packages/ws/
COPY --from=build /app/packages/ws/dist packages/ws/dist
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]
USER node
CMD ["node", "--import", "./packages/ws/dist/instrument.js", "packages/ws/dist/server.js"]

# ── duel ─────────────────────────────────────────────────────────────────────
# Private automated duel engine. Browsers use authenticated Next routes.
FROM node:22-bookworm-slim AS duel
WORKDIR /app
# Bound allocator retention; four arenas preserved measured live-action latency.
ENV NODE_ENV=production MALLOC_ARENA_MAX=4
# The bundle installer reads the sibling SQLite database to protect active duels.
RUN apt-get update && apt-get install -y --no-install-recommends python3 && \
    rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package*.json ./
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/packages/shared/package*.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/shared/data/effects packages/shared/data/effects
COPY --from=build /app/packages/shared/data/staples/usage.json packages/shared/data/staples/usage.json
COPY --from=build /app/packages/shared/data/staples/bridge-observations.json packages/shared/data/staples/bridge-observations.json
COPY --from=build /app/packages/duel-server/package*.json packages/duel-server/
COPY --from=build /app/packages/duel-server/card-block-list.json packages/duel-server/card-block-list.json
COPY --from=build /app/packages/duel-server/duelingbook-alt-passcodes.json packages/duel-server/duelingbook-alt-passcodes.json
COPY --from=build /app/packages/duel-server/duelingbook-alt-passcode-names.json packages/duel-server/duelingbook-alt-passcode-names.json
COPY --from=build /app/packages/duel-server/dist packages/duel-server/dist
COPY --from=build /app/packages/duel-server/scripts/install-engine-bundle.sh packages/duel-server/scripts/install-engine-bundle.sh
COPY --from=build /app/packages/duel-server/scripts/verify-effect-artifact.py packages/duel-server/scripts/verify-effect-artifact.py
COPY --from=build /app/packages/duel-server/scripts/verify-deploy-multi-cores.mjs packages/duel-server/scripts/verify-deploy-multi-cores.mjs
RUN mkdir -p /app/data && chown node:node /app/data
USER node
HEALTHCHECK --interval=10s --timeout=5s --start-period=5m --start-interval=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4003/healthz',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["sh", "-c", "sh packages/duel-server/scripts/install-engine-bundle.sh && exec node --import ./packages/duel-server/dist/instrument.js packages/duel-server/dist/server.js"]

# CI compiles the pinned engine bundle before it reaches the VM. The deploy
# scripts pass the verified tarball contents as the named engine build context.
# Keep a source outside /app/data: the Compose bind mount hides image data there.
FROM duel AS duel-bundled
ENV DUEL_BUNDLE_SRC=/opt/duel-engine
ENV DUEL_DATA_DIR=/app/data/duel-engine
COPY --from=engine --chmod=0755 . /opt/duel-engine/
RUN DUEL_DATA_DIR=/opt/duel-engine node packages/duel-server/scripts/verify-deploy-multi-cores.mjs

# ── web ──────────────────────────────────────────────────────────────────────
# Web delegates bridge discovery to the duel host. Filter before COPY so the
# full tags and duel-only mechanic facts never enter the web runtime layer.
FROM shared-build AS web-runtime-data
RUN mkdir /web-effects && cp -a packages/shared/data/effects/. /web-effects/ \
    && rm /web-effects/tags.jsonl.gz /web-effects/bridge-mechanic-facts.json

# Remote Duels card recognition runs in a browser Web Worker. Its code (worker.js)
# and the ONNX Runtime WASM files it loads are version-locked to each other and to
# the web bundle, so they ship in this image. Current's models stay in the
# volume. prepare.ts --code-only is offline: esbuild + file copies.
# The files are staged as /stage/app/vision-code with every mtime fixed at the epoch,
# and the web stage copies /stage/app over /app. That gives the layer the same digest
# on every build while the runtime is unchanged, so deploys do not pull ~41 MB of
# WASM again. (Copying only /app/vision-code would also write a fresh-mtime /app
# entry into the layer.) The route hashes contents for its ETags.
FROM shared-build AS vision-code
COPY NOTICE ./
COPY scripts/vision scripts/vision
COPY packages/vision packages/vision
RUN mkdir -p /stage/app \
    && VISION_DATA_DIR=/stage/app/vision-code npx tsx scripts/vision/prepare.ts --code-only \
    && test -s /stage/app/vision-code/worker.js && test -s /stage/app/vision-code/ort/ort-wasm-simd-threaded.wasm \
    && chmod -R a+rX,go-w /stage/app \
    && find /stage/app -exec touch -h -d @0 {} +

# Prepare pinned Hybrid models and indexes. Only the checked output, including
# notices, is copied into the runtime image.
FROM deps AS vision-hybrid
COPY scripts/vision/prepare-hybrid.ts scripts/vision/prepare-hybrid.mts
COPY packages/vision/src packages/vision/src
RUN VISION_DATA_DIR=/tmp/vision node --import tsx scripts/vision/prepare-hybrid.mts \
    && mkdir -p /stage/app/vision-code \
    && mv /tmp/vision/hybrid /stage/app/vision-code/ \
    && chmod -R a+rX,go-w /stage/app \
    && find /stage/app -exec touch -h -d @0 {} +

# CI prepares only pinned models + sherpa WASM in data/voice-assets. The bind
# mount avoids a separate input layer in this stage. Assembly is offline.
# This stage shares deps, but does not compile the app or any engine core.
FROM deps AS voice-assets
ARG VOICE_ASSETS=1
COPY scripts/voice scripts/voice
COPY packages/web/src/components/remote/ui/voice packages/web/src/components/remote/ui/voice
COPY packages/vision/src/licenses packages/vision/src/licenses
RUN --mount=type=bind,source=.,target=/context \
    mkdir -p /stage/app/vision-code \
    && if [ "$VOICE_ASSETS" = 1 ]; then \
         npx tsx scripts/voice/assemble.mts --from /context/data/voice-assets --out /stage/app/vision-code; \
       fi \
    && chmod -R a+rX,go-w /stage/app \
    && find /stage/app -exec touch -h -d @0 {} +

# PR smoke exports only the assembled files, reusing the bot build's deps layer.
FROM scratch AS voice-assets-check
COPY --from=voice-assets /stage/app /app

# Production builds override this context with the verified release files.
# An empty directory lets local Docker builds use the volume assets.
FROM node:22-bookworm-slim AS vision-index-input
RUN mkdir -p /app/vision-index && find /app -exec touch -h -d @0 {} +

# Production stage for the Next.js web dashboard.
# Standalone output is traced from the worktree root (next.config outputFileTracingRoot).
FROM node:22-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production
COPY --from=web-build /app/packages/web/.next/standalone ./
COPY --from=web-source /app/packages/shared/package*.json packages/shared/
COPY --from=web-source /app/packages/shared/dist packages/shared/dist
COPY --from=web-runtime-data /web-effects packages/shared/data/effects
COPY --from=web-source /app/packages/shared/data/staples/usage.json packages/shared/data/staples/usage.json
# Root-owned and read-only to the node user. The vision-assets route reads it first (VISION_CODE_DIR).
COPY --from=vision-code /stage/app /app
COPY --from=vision-hybrid /stage/app /app
COPY --from=voice-assets /stage/app /app
RUN mkdir -p /app/data /app/packages/web/.next/cache && \
    chown node:node /app/data && chown -R node:node /app/packages/web/.next/cache
# Copy the staged /app directory too so its mtime stays deterministic.
COPY --from=vision-index-input /app /app
VOLUME ["/app/data"]
USER node
EXPOSE 3000
CMD ["node", "packages/web/server.js"]

# ── worker ───────────────────────────────────────────────────────────────────
# One scheduling process per SQLite file; no public port.
FROM node:22-bookworm-slim AS worker
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/packages/shared/package*.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/shared/data/effects packages/shared/data/effects
COPY --from=build /app/packages/shared/data/staples/usage.json packages/shared/data/staples/usage.json
COPY --from=build /app/packages/shared/data/staples/bridge-observations.json packages/shared/data/staples/bridge-observations.json
COPY --from=build /app/packages/worker/package*.json packages/worker/
COPY --from=build /app/packages/worker/dist packages/worker/dist
# The SMTP provider lives in shared and must survive production dependency pruning.
RUN node -e "require('nodemailer')"
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "packages/worker/dist/healthcheck.js"]
CMD ["node", "--import", "./packages/worker/dist/instrument.js", "packages/worker/dist/index.js"]

# ── web-dev ──────────────────────────────────────────────────────────────────
# Development stage: runs `next dev` with HMR.
# Source directories are bind-mounted by docker-compose.override.yml at runtime.
FROM node:22-bookworm-slim AS web-dev
WORKDIR /app
ENV NODE_ENV=development
# Install build tools for any native addons rebuilt in dev
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ libvips-dev && \
    rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY package*.json ./
COPY packages/bot/package*.json packages/bot/
COPY packages/ws/package*.json packages/ws/
COPY packages/web/package*.json packages/web/
COPY packages/shared/package*.json packages/shared/
COPY packages/duel-server/package*.json packages/duel-server/
COPY packages/e2e/package*.json packages/e2e/
COPY packages/worker/package*.json packages/worker/
# Copy full source — bind mounts in docker-compose.override.yml overlay these at runtime
COPY . .
# Next dev regenerates next-env.d.ts and writes .next/.turbo at runtime, but
# the container runs as UID 1000 while `COPY . .` baked these as root. Make
# the whole web package writable by the runtime user (skip the large,
# read-only node_modules tree). Covers the .next anonymous-volume mount too.
RUN mkdir -p /app/packages/web/.next \
 && find /app/packages/web -maxdepth 1 -mindepth 1 ! -name node_modules \
      -exec chown -R 1000:1000 {} +
EXPOSE 3000
WORKDIR /app/packages/web
CMD ["/app/node_modules/.bin/next", "dev"]
