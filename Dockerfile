# syntax=docker/dockerfile:1
#
# Stages:
#   deps     — dependencies from bun.lock only (frozen; no re-resolution)
#   test     — source + deps; `bun test` (needs REDIS_URL and DATABASE_URL, see deploy/compose.test.yaml)
#   build    — compiles the standalone binary
#   runtime  — the binary plus its SQL migrations on distroless: non-root, no shell, no package manager
#
# No secrets are baked in: every *_RPC_URL, REDIS_URL and DATABASE_URL is
# supplied at container start. The image is safe to publish.

ARG BUN_VERSION=1.4.5

FROM oven/bun:${BUN_VERSION} AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

FROM deps AS test
COPY tsconfig.json ./
COPY src ./src
COPY drizzle ./drizzle
CMD ["bun", "test"]

FROM test AS build
# --sourcemap embeds a source map, so the error log's stack frames name
# src/… file:line instead of offsets into the bundle (the source is public).
RUN bun build --compile --minify-whitespace --minify-syntax --sourcemap --target bun \
      --outfile /out/zxstim-rpc src/index.ts

FROM gcr.io/distroless/base-debian12:nonroot AS runtime
# The commit this image was built from, shown by the ops view (GET /stats).
ARG REVISION=""
ENV REVISION=${REVISION}
COPY --from=build /out/zxstim-rpc /zxstim-rpc
# Applied by the app at startup (src/db/index.ts → migrateDb).
COPY --from=build /app/drizzle /app/drizzle
ENV MIGRATIONS_DIR=/app/drizzle
USER nonroot
# 8000: the public app (behind nginx). 8100: the ops view, never public.
EXPOSE 8000 8100
ENTRYPOINT ["/zxstim-rpc"]
