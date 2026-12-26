ARG BASE_IMAGE=mate-appliance:local-base
FROM ${BASE_IMAGE}

ARG LOCAL_VERSION
ARG CORE_TARBALL
ARG CLI_TARBALL

USER root
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

COPY ${CORE_TARBALL} ${CLI_TARBALL} /opt/mate/local/

WORKDIR /opt/mate/tools
RUN test -n "${LOCAL_VERSION}" \
 && npm install --omit=dev --no-audit --no-fund \
      "/opt/mate/local/${CORE_TARBALL}" "/opt/mate/local/${CLI_TARBALL}" \
 && test -f /opt/mate/tools/node_modules/@uniqbit/mate-core/opencode-plugin/server.ts \
 && scratch="$(mktemp -d)" \
 && test "$(HOME="${scratch}" MATE_UPDATE_POLICY=pinned mate --version | tail -1)" = "${LOCAL_VERSION}" \
 && rm -rf "${scratch}" \
 && { test ! -e /root/.mate || { echo "unexpected /root/.mate" >&2; exit 1; }; } \
 && if [ -n "${MATE_STUDIO_CHAT_BRIDGES:-}" ]; then \
      mate-prepare-chat-bridges /opt/mate/tools "${MATE_STUDIO_CHAT_BRIDGES}"; \
    fi

LABEL ai.mate.version="${LOCAL_VERSION}" \
      ai.mate.local-build="working tree; local only, do not publish"

ENV MATE_VERSION=${LOCAL_VERSION}

USER mate
WORKDIR /home/mate
