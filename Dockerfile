# Control plane and native helpers build from source. Slot payloads are pinned in deploy/payload.json.
# Multi-arch OCI index digest (linux/amd64 + linux/arm64), verified against Docker Hub.
ARG RUST_IMAGE=rust:1.98-bookworm@sha256:93ce27a88655056a51dbdd8f5f2d7ddc071c7b0070fb288a37b5a285fc83971e

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS web
RUN npm install -g pnpm@10
WORKDIR /src/web
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
COPY legacy/node/src/lib/protocol/model-audit.* legacy/node/src/lib/protocol/log-fields.mjs /src/legacy/node/src/lib/protocol/
RUN pnpm build && node scripts/compress-dist.mjs

FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS helpers
ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64
WORKDIR /src
COPY legacy/go/api-kernel/go.mod legacy/go/api-kernel/go.sum ./api-kernel/
COPY legacy/go/redact/go.mod legacy/go/redact/go.sum ./redact/
COPY worker/go.mod worker/go.sum ./worker/
RUN cd api-kernel && go mod download && cd ../redact && go mod download \
  && cd ../worker && go mod download
COPY legacy/go/api-kernel/ ./api-kernel/
COPY legacy/go/redact/ ./redact/
COPY worker/ ./worker/
RUN cd api-kernel && go build -buildvcs=false -trimpath -o /out/kin-api-kernel ./cmd/kin-api-kernel \
  && cd ../redact && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-redact ./cmd/kin-redact \
  && cd ../worker && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-egress ./cmd/kin-egress

FROM --platform=linux/amd64 ${RUST_IMAGE} AS scheduler
RUN apt-get update \
  && apt-get install -y --no-install-recommends musl-tools \
  && rm -rf /var/lib/apt/lists/* \
  && rustup target add --toolchain "${RUST_VERSION}" x86_64-unknown-linux-musl
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml mise.toml ./
COPY crates/ ./crates/
COPY config/claude-code-spec.json ./config/claude-code-spec.json
COPY migrations/ ./migrations/
COPY config/codex-kernel-updates.json ./config/codex-kernel-updates.json
RUN RUSTUP_TOOLCHAIN="${RUST_VERSION}" cargo build --release --locked --bin kin-scheduler --bin kin-gateway \
  && CC_x86_64_unknown_linux_musl=musl-gcc \
     RUSTFLAGS="-C target-feature=+crt-static" \
     RUSTUP_TOOLCHAIN="${RUST_VERSION}" \
     cargo build --release --locked --target x86_64-unknown-linux-musl --bin kin-proxy \
  && mkdir -p /out \
  && cp target/release/kin-scheduler /out/kin-scheduler \
  && cp target/release/kin-gateway /out/kin-gateway \
  && cp target/x86_64-unknown-linux-musl/release/kin-proxy /out/kin-proxy

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS payload
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY legacy/node/src ./legacy/node/src
COPY config ./config
COPY deploy/payload.json deploy/payload.json
COPY scripts/fetch-payload.mjs scripts/fetch-payload.mjs
COPY scripts/panel-upgrade.sh scripts/panel-upgrade.sh
RUN node scripts/fetch-payload.mjs --dest /payload --skip-os --crag-arch all

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS browser-helper
WORKDIR /src
COPY scripts/shard-helper/package.json scripts/shard-helper/package-lock.json ./scripts/shard-helper/
RUN npm ci --prefix scripts/shard-helper --ignore-scripts --no-audit --no-fund
COPY scripts/build-shard-helper.mjs scripts/shard-helper-entry.mjs scripts/shard-helper-NOTICE ./scripts/
RUN node scripts/build-shard-helper.mjs

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates iptables iproute2 python3 postgresql-client tzdata \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
    libdbus-1-3 libdrm2 libexpat1 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxkbcommon0 libxrandr2 libxshmfence1 libxss1 \
    fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
    xvfb openbox x11-utils x11-xserver-utils unzip \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /opt/vm2api
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# Installers and browser data stay separate: only the independent helper enters
# the public image. Shard is downloaded to the data volume at deployment time.
COPY --from=browser-helper /src/generated/shardbrowser ./generated/shardbrowser
COPY legacy/node/src ./legacy/node/src
COPY legacy/scripts ./legacy/scripts
COPY crates/control-plane/vm2-slot/data/slotdrv/*-seccomp.json ./crates/control-plane/vm2-slot/data/slotdrv/
COPY config/ /opt/vm2api/config/
COPY migrations/ /opt/vm2api/migrations/
COPY scripts ./scripts
RUN rm -rf scripts/shard-helper
RUN node scripts/check-browser-image.mjs
COPY VERSION CHANGELOG.md ./
COPY deploy/payload.json ./deploy/payload.json
COPY docker/kin-os ./docker/kin-os
COPY docker/kin-kvm ./docker/kin-kvm
COPY --from=web /src/web/dist ./web/dist
COPY --from=payload /payload/bin/ /opt/vm2api/image-bin/
COPY --from=helpers /out/ /opt/vm2api/image-bin/
COPY --from=scheduler /out/kin-scheduler /opt/vm2api/image-bin/kin-scheduler
COPY --from=scheduler /out/kin-gateway /opt/vm2api/image-bin/kin-gateway
COPY --from=scheduler /out/kin-proxy /opt/vm2api/image-bin/kin-proxy
RUN test -x /opt/vm2api/image-bin/kin-redact && test -x /opt/vm2api/image-bin/kin-egress && test -x /opt/vm2api/image-bin/kin-scheduler
COPY share/wrap-cli /opt/vm2api/image-wrap-cli
COPY --from=payload /payload/share/wrap-cli/ /opt/vm2api/image-wrap-cli/
COPY --from=payload /payload/share/crag/ /opt/vm2api/image-crag/
COPY scripts/docker-entrypoint.sh /usr/local/bin/vm2api-entrypoint
RUN chmod 755 /usr/local/bin/vm2api-entrypoint /opt/vm2api/image-bin/* \
  && /opt/vm2api/image-bin/kin-proxy --version \
  && rm -f /opt/vm2api/legacy/node/src/lib/oauth/auth.js \
  && cp -a /opt/vm2api/config /opt/vm2api/image-config \
  && touch /opt/vm2api/config/.image-defaults \
  && mkdir -p /opt/vm2api/src/lib/db/pg \
  && ln -s /opt/vm2api/migrations /opt/vm2api/src/lib/db/pg/pg-migrations \
  && mkdir -p /opt/vm2api/vms /opt/vm2api/data /opt/vm2api/bin /opt/vm2api/share
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    KIN_PROJECT_ROOT=/opt/vm2api \
    KIN_DATA_DIR=/opt/vm2api/data \
    KIN_KERNEL_BIN=/opt/vm2api/bin/kin-kernel \
    KIN_WORKER_BIN=/opt/vm2api/bin/kin-worker \
    KIN_CODEX_KERNEL_BIN=/opt/vm2api/bin/kin-codex-kernel \
    KIN_OAUTH_AUTH_BIN=/opt/vm2api/bin/kin-oauth-auth \
    KIN_COMPUTER_BIN=/opt/vm2api/bin/kin-computer \
    KIN_API_KERNEL_BIN=/opt/vm2api/bin/kin-api-kernel \
    KIN_REDACT_BIN=/opt/vm2api/bin/kin-redact \
    KIN_SCHEDULER_BIN=/opt/vm2api/bin/kin-scheduler \
    KIN_GATEWAY_BIN=/opt/vm2api/bin/kin-gateway
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/vm2api-entrypoint"]
