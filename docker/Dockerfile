FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder

WORKDIR /workspace

COPY package.json package-lock.json ./

# better-sqlite3 is compiled against the headers the base image carries, so nothing but npm packages,
# which package-lock.json pins by hash, and signed Alpine packages is downloaded here.
RUN set -eux; \
    apk add --no-cache --virtual .build-deps \
        build-base \
        python3 \
        python3-dev \
        py3-pip \
        py3-setuptools \
        sqlite-dev \
        linux-headers; \
    ln -sf /usr/bin/python3 /usr/bin/python || true; \
    test -f /usr/local/include/node/node.h; \
    npm_config_build_from_source=true npm_config_nodedir=/usr/local npm ci --no-fund --no-audit

COPY tsconfig*.json ./
# `npm run build` runs scripts/tsc-build.js and scripts/copy-build-assets.js; without them the
# builder stage dies at its first build step with MODULE_NOT_FOUND.
COPY scripts/ ./scripts/
COPY src/ ./src/
COPY plugins/ ./plugins/
COPY docs/ ./docs/
COPY tools/plugins/ ./tools/plugins/

# Build the typed runtime AND the built-in plugins (plugins/src/*/dist) inside the image,
# so the image does not depend on plugin dist/ being present in the build context.
RUN npm run build

# The files scripts/lib/pins.env lists, each checked against its SHA-256. One that cannot be
# downloaded is left out and the build goes on; one with other content ends it.
RUN sh scripts/lib/fetch_mibs.sh /mibs

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

LABEL org.opencontainers.image.title="MCP Open Discovery Server" \
    org.opencontainers.image.description="TypeScript-first MCP server and typed plugin platform from VibeForge Systems" \
    org.opencontainers.image.vendor="VibeForge Systems" \
    org.opencontainers.image.url="https://vibeforgesystems.com/" \
    org.opencontainers.image.source="https://github.com/VibeForge-Systems/mcp-open-discovery" \
    org.opencontainers.image.version="1.0.0-beta.1" \
    org.opencontainers.image.licenses="MPL-2.0 AND MIT"

RUN set -eux; \
    for i in 1 2 3; do \
        apk add --no-cache \
            bash \
            ca-certificates \
            curl \
            libcap \
            net-snmp \
            net-snmp-tools \
            wget \
        && break \
        || (echo 'apk add failed, retrying...' && apk update && sleep 3); \
    done; \
    command -v snmpget

# Nmap goes only into an image that stays on the machine that builds it, as docker/compose.yml asks.
# The published image has none: Nmap's licence sets terms for distributing it together with software
# made to run it and read its output (docs/INSTALL.md, "The published image").
ARG WITH_NMAP=false
RUN set -eux; \
    [ "$WITH_NMAP" = true ] || exit 0; \
    for i in 1 2 3; do \
        apk add --no-cache nmap && break \
        || (echo 'apk add failed, retrying...' && apk update && sleep 3); \
    done; \
    setcap cap_net_raw,cap_net_admin,cap_net_bind_service+eip /usr/bin/nmap

RUN mkdir -p /etc/snmp /usr/share/snmp/mibs \
    && echo 'mibs +ALL' > /etc/snmp/snmp.conf

COPY --from=builder /mibs/ /usr/share/snmp/mibs/

ENV NMAPDIR=/usr/share/nmap

RUN adduser -D -h /home/mcpuser mcpuser

WORKDIR /home/mcpuser/app

COPY --from=builder /workspace/package.json ./
COPY --from=builder /workspace/node_modules ./node_modules
COPY --from=builder /workspace/dist-ts ./dist-ts
COPY --from=builder /workspace/src ./src
COPY --from=builder /workspace/plugins ./plugins
COPY --from=builder /workspace/docs ./docs
COPY --from=builder /workspace/tools/plugins ./tools/plugins
# The one script an operator runs inside the container: the credential store is in its volume.
COPY --from=builder /workspace/scripts/creds-store.js ./scripts/creds-store.js
# The image redistributes this project's source and the built-in plugin bundles,
# so the licence texts and NOTICE travel with it (REUSE.toml: MPL-2.0, and MIT
# for the dependencies bundled in plugins/builtin/*.zip).
COPY LICENSE NOTICE ./
COPY LICENSES/ ./LICENSES/

RUN npm prune --omit=dev \
    && mkdir -p /home/mcpuser/app/data /home/mcpuser/app/logs /home/mcpuser/plugins \
    && chown -R mcpuser:mcpuser /home/mcpuser/app /home/mcpuser/plugins

ENV DOCKER_CONTAINER=true
ENV HTTP_PORT=6270
# Every interface, because a published port reaches nothing else. With OAuth off
# the server refuses to start on it until HTTP_ALLOW_UNAUTHENTICATED=true, which
# is left to whoever runs the image: only they know where the port is published.
ENV HTTP_HOST=0.0.0.0
ENV TRANSPORT_MODE=http
ENV PLUGINS_ROOT=/home/mcpuser/plugins
ENV SCHEMA_PATH=/home/mcpuser/app/docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json

EXPOSE 6270

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://localhost:6270/health || exit 1

USER mcpuser

CMD ["node", "--use-system-ca", "--disable-sigusr1", "dist-ts/src/main.js"]