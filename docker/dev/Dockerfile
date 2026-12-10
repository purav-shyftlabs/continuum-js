# Dev/test image for continuum-js: Node 22 + Node 24, pnpm (corepack), Bun, Deno, Python 3.13 + uv,
# pre-commit. The repo is bind-mounted at /repo at run time (see CONTRIBUTING.md); nothing is copied.
#
#   docker build -t continuum-dev:local docker/dev
#   NODE_VERSION=22|24 selects the default node; node22 / node24 call a version directly.
FROM debian:trixie-slim

ARG NODE22=22.23.5
ARG NODE24=24.22.3
ARG PNPM=10.28.2
ARG BUN=1.4.5
ARG DENO=2.9.8
ARG PRE_COMMIT=4.7.0
ARG TARGETARCH

# trixie ships Python 3.13 as the system python3.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git unzip xz-utils python3 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /uvx /usr/local/bin/

ENV COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    UV_TOOL_DIR=/opt/uv-tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_CACHE_DIR=/tmp/uv-cache \
    NODE_VERSION=22 \
    npm_config_store_dir=/pnpm-store

RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) node_arch=x64; bun_arch=x64; deno_arch=x86_64 ;; \
      arm64) node_arch=arm64; bun_arch=aarch64; deno_arch=aarch64 ;; \
      *) echo "unsupported arch $TARGETARCH"; exit 1 ;; \
    esac; \
    for v in "$NODE22" "$NODE24"; do \
      major="${v%%.*}"; mkdir -p "/opt/node$major"; \
      curl -fsSL "https://nodejs.org/dist/v$v/node-v$v-linux-$node_arch.tar.xz" \
        | tar -xJ -C "/opt/node$major" --strip-components=1; \
      PATH="/opt/node$major/bin:$PATH" corepack enable --install-directory "/opt/node$major/bin" pnpm; \
      printf '#!/bin/sh\nPATH="/opt/node%s/bin:$PATH" exec node "$@"\n' "$major" > "/usr/local/bin/node$major"; \
      chmod +x "/usr/local/bin/node$major"; \
    done; \
    PATH="/opt/node22/bin:$PATH" corepack prepare "pnpm@$PNPM" --activate; \
    curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-$bun_arch.zip"; \
    unzip -j -d /usr/local/bin /tmp/bun.zip "*/bun"; \
    ln -s bun /usr/local/bin/bunx; \
    curl -fsSL -o /tmp/deno.zip "https://github.com/denoland/deno/releases/download/v$DENO/deno-$deno_arch-unknown-linux-gnu.zip"; \
    unzip -d /usr/local/bin /tmp/deno.zip; \
    rm /tmp/*.zip; \
    uv tool install --python /usr/bin/python3 "pre-commit==$PRE_COMMIT"; \
    rm -rf /tmp/uv-cache; \
    git config --system --add safe.directory '*'

# Puts the selected node (NODE_VERSION) first on PATH for every command.
RUN printf '#!/bin/sh\nexport PATH="/opt/node${NODE_VERSION}/bin:$PATH"\nexec "$@"\n' > /usr/local/bin/entrypoint \
 && chmod +x /usr/local/bin/entrypoint

WORKDIR /repo
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["bash"]
