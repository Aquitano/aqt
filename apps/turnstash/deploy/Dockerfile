# Build context is the workspace root (aqt/), not this directory: the lockfile is resolved
# against every workspace manifest. Dockerfile.dockerignore limits the context to those
# manifests, turnstash and the shared TypeScript packages the web UI builds from.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS web
WORKDIR /app
COPY . .
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --filter aqt-turnstash --filter @aqt/turnstash-web
RUN bun run --cwd apps/turnstash/apps/web build

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4320
ENV WEB_DIST=/app/apps/turnstash/apps/web/dist
COPY . .
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production --filter @aqt/turnstash-server
COPY --from=web /app/apps/turnstash/apps/web/dist ./apps/turnstash/apps/web/dist
# One bundled file idles at about two thirds of the memory that loading every module from source takes.
RUN bun run --cwd apps/turnstash/apps/server build
EXPOSE 4320
CMD ["bun", "apps/turnstash/apps/server/dist/server/main.js"]
