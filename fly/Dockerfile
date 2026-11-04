FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS node-runtime
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code \
      @anthropic-ai/claude-code@2.1.210 \
      @openai/codex@0.144.4

FROM debian:12-slim@sha256:7b140f374b289a7c2befc338f42ebe6441b7ea838a042bbd5acbfca6ec875818

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash coreutils findutils grep sed gawk \
      git curl wget jq unzip \
      nftables \
      python3 python3-venv python3-pip \
      ca-certificates gnupg \
  && rm -rf /var/lib/apt/lists/*

COPY --from=node-runtime /usr/local/ /usr/local/

ARG TARGETARCH
ARG GH_VERSION=2.93.0
RUN case "$TARGETARCH" in \
      amd64) GH_SHA=02d1290eba130e0b896f3709ffff22e1c75a51475ddb70476a85abc6b5807af0 ;; \
      arm64) GH_SHA=c55feb33684abba57e9909737340d5b39282257c0363e1edde6785ac4a413be7 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" -o /tmp/gh.tgz \
  && echo "$GH_SHA  /tmp/gh.tgz" | sha256sum -c - \
  && tar xzf /tmp/gh.tgz -C /tmp \
  && install "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh* \
  && gh --version \
  && rm -rf /root/.local/state/gh

ARG MISE_VERSION=2026.9.16
RUN case "$TARGETARCH" in \
      amd64) MISE_ARCH=x64; MISE_SHA=2e022482d62a3b9e6c0bc51d3e883401bfa7e4684b60f3b819b21eae4ebdb438 ;; \
      arm64) MISE_ARCH=arm64; MISE_SHA=a19097ac76225b3ebe78b1a93ad302f1fe3e6fa9f40edf724deb3b83244bb7ff ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-${MISE_ARCH}.tar.gz" -o /tmp/mise.tgz \
  && echo "$MISE_SHA  /tmp/mise.tgz" | sha256sum -c - \
  && tar xzf /tmp/mise.tgz -C /tmp \
  && install /tmp/mise/bin/mise /usr/local/bin/mise \
  && rm -rf /tmp/mise /tmp/mise.tgz \
  && mise --version

ARG ASDF_VERSION=0.20.2
RUN case "$TARGETARCH" in \
      amd64) ASDF_SHA=6d45e6fab12f50a259b5643adf06a2e77af30a87300b4402440eda09af467a6d ;; \
      arm64) ASDF_SHA=356e135a608bdfba34038c1f18c4b82434d7b6d546e30dbf372c61baaa2f442c ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://github.com/asdf-vm/asdf/releases/download/v${ASDF_VERSION}/asdf-v${ASDF_VERSION}-linux-${TARGETARCH}.tar.gz" -o /tmp/asdf.tgz \
  && echo "$ASDF_SHA  /tmp/asdf.tgz" | sha256sum -c - \
  && tar xzf /tmp/asdf.tgz -C /tmp asdf \
  && install /tmp/asdf /usr/local/bin/asdf \
  && rm -f /tmp/asdf /tmp/asdf.tgz \
  && asdf --version

ARG KSM_VERSION=1.5.0
RUN case "$TARGETARCH" in \
      amd64) KSM_SHA=be4c92756aa6e0e9dca30a525b54d1a8429aef51a431d74d88f9fea2bae9a45d ;; \
      arm64) KSM_SHA=2ab6fc8bebd66b4a64b48a74ecccf29371542352375aec8c653cc72c74e4ab6a ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://github.com/Keeper-Security/secrets-manager/releases/download/ksm-cli-v${KSM_VERSION}/keeper-secrets-manager-cli-linux-${TARGETARCH}-${KSM_VERSION}.tar.gz" -o /tmp/ksm.tgz \
  && echo "$KSM_SHA  /tmp/ksm.tgz" | sha256sum -c - \
  && mkdir -p /tmp/ksm /opt/ksm \
  && tar xzf /tmp/ksm.tgz -C /tmp/ksm ./ksm-base \
  && install /tmp/ksm/ksm-base /opt/ksm/ksm \
  && rm -rf /tmp/ksm /tmp/ksm.tgz
COPY fly/tools/ksm /usr/local/bin/ksm
RUN chmod +x /usr/local/bin/ksm && HOME=/tmp ksm version

RUN claude --version \
  && codex --version \
  && npm --version

ENV MISE_DATA_DIR=/root/.local/share/mise
ENV ASDF_DATA_DIR=/root/.asdf
ENV NPM_CONFIG_PREFIX=/root/.npm-global
ENV PATH="/root/.local/share/mise/shims:/root/.asdf/shims:/root/.npm-global/bin:/root/.local/bin:${PATH}"

ARG AWSCLI_VERSION=2.34.54
RUN case "$TARGETARCH" in \
      amd64) AWS_ARCH=x86_64; AWS_SHA=de278754dec97e0f6e9b4e8167d4bd1a27004c3e56e9c2da10002597f76ca35a ;; \
      arm64) AWS_ARCH=aarch64; AWS_SHA=f381be152a868ccfdd0cb7cb235916b1dd8024e388bdeef0c385fb33af131a60 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${AWS_ARCH}-${AWSCLI_VERSION}.zip" -o /tmp/awscliv2.zip \
  && echo "$AWS_SHA  /tmp/awscliv2.zip" | sha256sum -c - \
  && unzip -q /tmp/awscliv2.zip -d /tmp \
  && /tmp/aws/install \
  && rm -rf /tmp/aws /tmp/awscliv2.zip \
  && aws --version

RUN python3 -m venv /opt/agent-venv \
  && /opt/agent-venv/bin/pip install --no-cache-dir --upgrade pip
ENV PATH="/opt/agent-venv/bin:${PATH}"
ENV VIRTUAL_ENV=/opt/agent-venv

COPY fly/tools/x-api /usr/local/bin/x-api
RUN chmod +x /usr/local/bin/x-api
ARG INSTALL_BROWSER_ENGINE=0
COPY skills-seed/browse/install-runtime.sh /tmp/install-browse-runtime.sh
RUN if [ "$INSTALL_BROWSER_ENGINE" = "1" ]; then \
      set -eux; \
      apt-get update && apt-get install -y --no-install-recommends \
        chromium ca-certificates fontconfig \
        fonts-liberation fonts-noto-color-emoji fonts-noto-cjk fonts-freefont-ttf \
      && rm -rf /var/lib/apt/lists/*; \
      sh /tmp/install-browse-runtime.sh; \
      /usr/bin/chromium --version; \
      : > /etc/machine-id; \
      : > /var/lib/dbus/machine-id; \
    fi

ENV ANONYMIZED_TELEMETRY=false
ENV BROWSER_USE_CLOUD_SYNC=false

WORKDIR /workspace

CMD ["sh", "-c", "while true; do sleep 3600; done"]
