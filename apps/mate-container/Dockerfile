ARG NODE_IMAGE=docker.io/library/node@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66
ARG BUN_IMAGE=docker.io/oven/bun@sha256:4f6e31d1a54d6a3dd312daef655fc998101b5043d52e12592ac293ef04b9bc73

FROM ${BUN_IMAGE} AS bun

FROM ${NODE_IMAGE} AS fetch

ARG TARGETARCH

ARG OPENCODE_VERSION
ARG OPENCODE_RELEASE_BASE_URL
ARG OPENCODE_SHA256_AMD64
ARG OPENCODE_SHA256_ARM64
ARG CLAUDE_VERSION
ARG CLAUDE_RELEASE_BASE_URL
ARG CLAUDE_SHA256_AMD64
ARG CLAUDE_SHA256_ARM64
ARG RTK_VERSION
ARG RTK_SHA256_AMD64
ARG RTK_SHA256_ARM64

ARG GIT_VERSION
ARG CA_CERTIFICATES_VERSION
ARG TAR_VERSION
ARG GZIP_VERSION
ARG XZ_UTILS_VERSION

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      "ca-certificates=${CA_CERTIFICATES_VERSION}" \
      "curl=$(apt-cache policy curl | sed -n 's/^  Candidate: //p')" \
      "tar=${TAR_VERSION}" \
      "gzip=${GZIP_VERSION}" \
      "xz-utils=${XZ_UTILS_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /fetch

COPY scripts/fetch-verified.sh /usr/local/bin/fetch-verified
RUN chmod +x /usr/local/bin/fetch-verified

# The project publishes a static musl build for x86_64 and a gnu build for
# aarch64; the musl binary runs on the glibc base image.
RUN case "${TARGETARCH}" in \
      amd64) RTK_FILE=rtk-x86_64-unknown-linux-musl.tar.gz; RTK_SHA="${RTK_SHA256_AMD64}" ;; \
      arm64) RTK_FILE=rtk-aarch64-unknown-linux-gnu.tar.gz; RTK_SHA="${RTK_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && fetch-verified "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/${RTK_FILE}" "${RTK_SHA}" /fetch/rtk.tar.gz \
 && mkdir -p /out/bin /fetch/rtk && tar -xzf /fetch/rtk.tar.gz -C /fetch/rtk \
 && find /fetch/rtk -type f -name rtk -perm -u+x -exec cp {} /out/bin/rtk \; \
 && /out/bin/rtk --version

RUN case "${TARGETARCH}" in \
      amd64) OC_PKG=cli-linux-x64; OC_SHA="${OPENCODE_SHA256_AMD64}" ;; \
      arm64) OC_PKG=cli-linux-arm64; OC_SHA="${OPENCODE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && fetch-verified "${OPENCODE_RELEASE_BASE_URL}/@opencode/${OC_PKG}/-/${OC_PKG}-${OPENCODE_VERSION}.tgz" "${OC_SHA}" /fetch/opencode.tgz \
 && mkdir -p /fetch/opencode && tar -xzf /fetch/opencode.tgz -C /fetch/opencode \
 && cp /fetch/opencode/package/bin/opencode /out/bin/opencode \
 && chmod 0755 /out/bin/opencode \
 && test "$(/out/bin/opencode --version | sed 's/^opencode v//')" = "${OPENCODE_VERSION}"

RUN case "${TARGETARCH}" in \
      amd64) CC_FILE=linux-x64/claude; CC_SHA="${CLAUDE_SHA256_AMD64}" ;; \
      arm64) CC_FILE=linux-arm64/claude; CC_SHA="${CLAUDE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && fetch-verified "${CLAUDE_RELEASE_BASE_URL}/${CLAUDE_VERSION}/${CC_FILE}" "${CC_SHA}" /out/bin/claude \
 && chmod 0755 /out/bin/claude \
 && /out/bin/claude --version | grep -q "^${CLAUDE_VERSION} "

FROM ${NODE_IMAGE} AS packages

ARG MATE_VERSION
ARG CA_CERTIFICATES_VERSION

ENV MATE_UPDATE_POLICY=pinned

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
 && apt-get install -y --no-install-recommends "ca-certificates=${CA_CERTIFICATES_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/mate/tools
COPY locks/global-tools.package.json ./package.json
COPY locks/global-tools.package-lock.json ./package-lock.json
RUN npm ci --omit=dev --no-audit --no-fund \
 && test "$(node -p 'require("/opt/mate/tools/node_modules/@uniqbit/mate/package.json").version')" = "${MATE_VERSION}" \
 && test -f /opt/mate/tools/node_modules/@uniqbit/mate-core/opencode-plugin/server.ts

WORKDIR /opt/mate/prebuilt
COPY locks/local-workspace.package.json ./package.json
COPY locks/local-workspace.package-lock.json ./package-lock.json
RUN npm ci --omit=dev --no-audit --no-fund \
 && test -f node_modules/context-mode/build/adapters/opencode/plugin.js \
 && test -f node_modules/context-mode/.claude-plugin/plugin.json \
 && test -f node_modules/context-mode/hooks/hooks.json \
 && test -f node_modules/context-mode/skills/context-mode/SKILL.md \
 && node -e "require('/opt/mate/prebuilt/node_modules/better-sqlite3')" \
 && node -e "require('/opt/mate/prebuilt/node_modules/context-mode/node_modules/better-sqlite3')"

FROM ${NODE_IMAGE} AS runtime

ARG TARGETARCH
ARG MATE_VERSION
ARG OPENCODE_VERSION
ARG CLAUDE_VERSION
ARG GIT_VERSION
ARG CA_CERTIFICATES_VERSION
ARG TAR_VERSION
ARG GZIP_VERSION
ARG XZ_UTILS_VERSION
ARG OPENSSH_CLIENT_VERSION
ARG MATE_UID=10001
ARG MATE_GID=10001

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      "git=${GIT_VERSION}" \
      "ca-certificates=${CA_CERTIFICATES_VERSION}" \
      "tar=${TAR_VERSION}" \
      "gzip=${GZIP_VERSION}" \
      "xz-utils=${XZ_UTILS_VERSION}" \
      "openssh-client=${OPENSSH_CLIENT_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -sf /usr/local/bin/bun /usr/local/bin/bunx

COPY --from=fetch /out/bin/ /usr/local/bin/
COPY --from=packages /opt/mate/tools /opt/mate/tools
COPY --from=packages /opt/mate/prebuilt /opt/mate/prebuilt

RUN ln -sf /opt/mate/tools/node_modules/.bin/mate /usr/local/bin/mate \
 && ln -sf /opt/mate/tools/node_modules/.bin/openspec /usr/local/bin/openspec

COPY scripts/write-bundle-manifest.ts /opt/mate/tools/startup/write-bundle-manifest.ts
RUN bun /opt/mate/tools/startup/write-bundle-manifest.ts /opt/mate/prebuilt "${MATE_VERSION}" \
 && test -f /opt/mate/prebuilt-manifest.json

ARG MATE_STUDIO_CHAT_BRIDGES=
COPY scripts/prepare-chat-bridges.sh /usr/local/bin/mate-prepare-chat-bridges
RUN chmod +x /usr/local/bin/mate-prepare-chat-bridges \
 && if [ -n "${MATE_STUDIO_CHAT_BRIDGES}" ]; then \
      mate-prepare-chat-bridges /opt/mate/tools "${MATE_STUDIO_CHAT_BRIDGES}"; \
    fi

RUN groupadd --gid "${MATE_GID}" mate \
 && useradd --uid "${MATE_UID}" --gid "${MATE_GID}" --create-home --home-dir /home/mate --shell /bin/bash mate \
 && mkdir -p /companions \
 && mkdir -p /home/mate/.claude /home/mate/.config/opencode \
 && chown -R "${MATE_UID}:${MATE_GID}" /companions /home/mate \
 && chmod 0755 /companions

COPY scripts/entrypoint.sh /usr/local/bin/mate-appliance
COPY scripts/xdg-open.sh /usr/local/bin/xdg-open
COPY src/config.ts src/discovery.ts src/startup.ts /opt/mate/tools/startup/
COPY scripts/setup.sh /opt/mate/tools/startup/setup.sh
RUN chmod +x /usr/local/bin/mate-appliance /usr/local/bin/xdg-open \
 && test -d /opt/mate/tools/node_modules/yaml

RUN set -e \
 && command -v bun \
 && command -v node \
 && command -v git \
 && command -v ssh \
 && command -v rtk \
 && command -v opencode \
 && command -v claude \
 && command -v xdg-open \
 && test "$(opencode --version | sed 's/^opencode v//')" = "${OPENCODE_VERSION}" \
 && claude --version | grep -q "^${CLAUDE_VERSION} " \
 && bun -e 'if (typeof Bun.Terminal !== "function") { console.error("this Bun has no native pseudo-terminal; the agent terminal needs 1.3.5 or later"); process.exit(1); }' \
 && scratch="$(mktemp -d)" \
 && test "$(HOME="${scratch}" MATE_UPDATE_POLICY=pinned mate --version | tail -1)" = "${MATE_VERSION}" \
 && rm -rf "${scratch}" \
 && { test ! -e /root/.mate || { echo "unexpected /root/.mate" >&2; exit 1; }; } \
 && { test ! -e /home/mate/.mate || { echo "unexpected /home/mate/.mate" >&2; exit 1; }; }

LABEL org.opencontainers.image.title="Mate appliance" \
      org.opencontainers.image.description="A single-tenant Mate appliance: Studio, with a browser terminal that starts Claude Code or OpenCode." \
      org.opencontainers.image.source="https://github.com/uniqbit-ag/mate-cli" \
      org.opencontainers.image.licenses="MIT" \
      ai.mate.version="${MATE_VERSION}" \
      ai.mate.opencode.version="${OPENCODE_VERSION}" \
      ai.mate.claude.version="${CLAUDE_VERSION}"

ENV MATE_VERSION=${MATE_VERSION} \
    MATE_OPENCODE_VERSION=${OPENCODE_VERSION} \
    MATE_CLAUDE_VERSION=${CLAUDE_VERSION} \
    MATE_PREBUILT_WORKSPACE=/opt/mate/prebuilt \
    MATE_STUDIO_CHAT_BRIDGES=${MATE_STUDIO_CHAT_BRIDGES} \
    MATE_COMPANIONS_DIR=/companions \
    MATE_UPDATE_POLICY=pinned \
    DISABLE_AUTOUPDATER=1 \
    HOME=/home/mate

USER mate
WORKDIR /home/mate

EXPOSE 4097

ENTRYPOINT ["/usr/local/bin/mate-appliance"]
