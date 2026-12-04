# Kwork multi-node images
#
# Control Plane:
#   docker build --target control-plane -t kwork-control-plane .
# Execution Node:
#   docker build --target execution-node -t kwork-execution-node .

ARG BASE_IMAGE=python:3.11-slim-bookworm
ARG NODE_BASE_IMAGE=node:22-bookworm-slim
# Admin UI 与执行节点 bundle 用 bun 装依赖。基础镜像里没有 bun，从 npm registry 装
# @oven/bun-linux-x64 比 curl install.sh 更可控（不依赖 GitHub 可达性，
# 走的是与其它依赖同一个 registry）。
ARG BUN_VERSION=1.3.14
ARG NPM_REGISTRY=https://registry.npmmirror.com

FROM ${NODE_BASE_IMAGE} AS bun-base
ARG BUN_VERSION
ARG NPM_REGISTRY
RUN npm install -g --registry "$NPM_REGISTRY" bun@${BUN_VERSION}

FROM bun-base AS admin-ui-build
WORKDIR /opt/awb/admin-ui
COPY server/control-plane/frontend/package.json server/control-plane/frontend/bun.lock ./
RUN bun install --frozen-lockfile
COPY server/control-plane/frontend/ ./
RUN bun run build -- --outDir /opt/awb/admin-ui/dist --emptyOutDir \
    && test -f /opt/awb/admin-ui/dist/index.html

# 用户使用文档（VitePress 静态站），控制面在 /help/ 下托管
FROM bun-base AS user-docs-build
WORKDIR /opt/awb/docs-site
COPY server/control-plane/docs-site/package.json server/control-plane/docs-site/bun.lock ./
RUN bun install --frozen-lockfile
COPY server/control-plane/docs-site/ ./
RUN bun run build && test -f .vitepress/dist/index.html

# 执行节点的 Node bundle（cc-mgr、kwork-ssh + file-service、kwork-helper、
# kwork-mcp-proxy、kwork-memory）源码在 client/ 的 bun workspace 里，在镜像里按 bun.lock 装依赖
# 并编译，构建机不用装 client 依赖、也不用事先备好 dist。
#
# 先只取 workspace 清单（bun --frozen-lockfile 要全部 package.json 才能校验
# lockfile），让「装依赖」这层只在清单变了时重跑；改源码只重跑下面的编译。
FROM ${NODE_BASE_IMAGE} AS maker-manifests
WORKDIR /src
COPY client/package.json client/bun.lock client/bunfig.toml ./
COPY client/dependency-patches ./dependency-patches
COPY client/apps/desktop/package.json ./apps/desktop/package.json
COPY client/packages ./packages
RUN find packages -type f ! -name package.json -delete

FROM bun-base AS maker-bundles-build
WORKDIR /opt/awb/client
COPY --from=maker-manifests /src ./
# 装全量而不是 --filter 这几个包：--filter 会改变依赖的嵌套布局（如 sdk 自带的 ajv
# 被换成根目录那份），编出的 bundle 与开发机不一致。--ignore-scripts 跳过 Electron
# 等原生包的下载 / 编译，bundle 用不到它们。
RUN bun install --frozen-lockfile --ignore-scripts
# 这几个包加上它们源码级引用的 workspace 包。
COPY client/packages/maker-shared ./packages/maker-shared
COPY client/packages/file-browser-core ./packages/file-browser-core
COPY client/packages/lizi-mcps ./packages/lizi-mcps
COPY client/packages/maker-core ./packages/maker-core
COPY client/packages/maker-cc-manager ./packages/maker-cc-manager
COPY client/packages/maker-kwork-ssh ./packages/maker-kwork-ssh
COPY client/packages/maker-kwork-helper ./packages/maker-kwork-helper
COPY client/packages/maker-kwork-mcp-proxy ./packages/maker-kwork-mcp-proxy
COPY client/packages/maker-kwork-memory ./packages/maker-kwork-memory
COPY client/packages/maker-kwork-docs ./packages/maker-kwork-docs
RUN for p in maker-cc-manager maker-kwork-ssh maker-kwork-helper maker-kwork-mcp-proxy maker-kwork-memory maker-kwork-docs; do \
      (cd packages/$p && node build.mjs) || exit 1; \
    done

FROM ${BASE_IMAGE} AS python-base

ARG DEBIAN_MIRROR=
RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      case "$DEBIAN_MIRROR" in https://*) ;; *) echo 'DEBIAN_MIRROR must use HTTPS' >&2; exit 1 ;; esac; \
      sed -i "s|http://deb.debian.org/debian-security|${DEBIAN_MIRROR%/}/debian-security|g; s|http://deb.debian.org/debian|${DEBIAN_MIRROR%/}/debian|g" \
        /etc/apt/sources.list.d/debian.sources; \
    fi

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    AWB_DATA_DIR=/data \
    PYTHONPATH=/opt/awb/server/shared:/opt/awb/server/control-plane:/opt/awb/server/execution-node

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl gosu \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /opt/awb \
    && useradd -m -u 1000 -s /bin/bash awb \
    && chown -R awb:awb /data /opt/awb

WORKDIR /opt/awb
COPY server/requirements.txt /opt/awb/server/requirements.txt
ARG PYTHON_PACKAGE_INDEX=
RUN if [ -n "$PYTHON_PACKAGE_INDEX" ]; then \
      case "$PYTHON_PACKAGE_INDEX" in https://*) ;; *) echo 'PYTHON_PACKAGE_INDEX must use HTTPS' >&2; exit 1 ;; esac; \
      pip install --no-cache-dir --index-url "$PYTHON_PACKAGE_INDEX" -r /opt/awb/server/requirements.txt; \
    else \
      pip install --no-cache-dir -r /opt/awb/server/requirements.txt; \
    fi
COPY server/shared/awb_common /opt/awb/server/shared/awb_common
# 沙箱包装脚本的 shebang 容不下 CRLF（内核会去找 "sh\r"），
# 无论构建机的 git 怎么配置都在这里兜一道。
# 这些包装脚本会被 bwrap 只读绑定到 /opt/awb/libexec 并由 operator 身份执行 /
# source（见 awb_common/isolation.py），必须全员可读可执行；Windows 检出经 tar
# 传到远程会带出 750 这类 mode，构建期统一归一化，不依赖构建机的文件权限。
RUN sed -i 's/\r$//' /opt/awb/server/shared/awb_common/libexec/*.sh \
    && chmod 0755 /opt/awb/server/shared/awb_common/libexec \
    && chmod 0755 /opt/awb/server/shared/awb_common/libexec/*
COPY deploy/docker/entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh \
    && chmod +x /entrypoint.sh \
    && chown -R awb:awb /opt/awb

FROM python-base AS control-plane
ENV AWB_ROLE=control-plane
# 同一镜像也跑 Node 升级执行器（AWB_ROLE=node-upgrader），它要 ssh 和 Ansible。
ARG ANSIBLE_CORE_VERSION=2.17.7
ARG PYTHON_PACKAGE_INDEX=
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && if [ -n "$PYTHON_PACKAGE_INDEX" ]; then \
         pip install --no-cache-dir --index-url "$PYTHON_PACKAGE_INDEX" "ansible-core==${ANSIBLE_CORE_VERSION}" "paramiko==3.5.1"; \
       else \
         pip install --no-cache-dir "ansible-core==${ANSIBLE_CORE_VERSION}" "paramiko==3.5.1"; \
       fi \
    && ansible-playbook --version
COPY deploy/ansible /opt/awb/ansible
COPY deploy/systemd/kwork-apparmor-guard deploy/systemd/kwork-apparmor-guard.service /opt/awb/ansible/
COPY deploy/production/sql/init-schema-node.sql /opt/awb/ansible/init-schema-node.sql
COPY deploy/release-signing.pub /opt/awb/release-signing.pub
COPY server/control-plane/awb_cp /opt/awb/server/control-plane/awb_cp
COPY --from=admin-ui-build /opt/awb/admin-ui/dist /opt/awb/server/control-plane/awb_cp/static/admin
COPY --from=user-docs-build /opt/awb/docs-site/.vitepress/dist /opt/awb/server/control-plane/awb_cp/static/help
RUN test -f /opt/awb/server/control-plane/awb_cp/static/admin/index.html \
    && test -f /opt/awb/server/control-plane/awb_cp/static/help/index.html \
    && chown -R awb:awb /opt/awb/server
ARG AWB_SERVER_VERSION=dev
ENV AWB_SERVER_VERSION=$AWB_SERVER_VERSION
EXPOSE 8788
USER root
ENTRYPOINT ["/entrypoint.sh"]

FROM ${NODE_BASE_IMAGE} AS node-runtime

FROM scratch AS obscura_source

FROM python-base AS execution-node

ENV AWB_ROLE=execution-node \
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1

# ripgrep backs fs_grep (the file tree's search box); fd-find backs fs_tree
# (the file tree's directory walk). Without either, the matching RPC raises
# fs_grep_unavailable / fs_tree_unavailable — there is no fallback.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         git procps sudo bubblewrap util-linux ripgrep fd-find \
    && rm -rf /var/lib/apt/lists/* \
    && rg --version \
    && fdfind --version \
    && echo 'awb ALL=(awb_*) NOPASSWD: ALL' > /etc/sudoers.d/awb-server \
    && chmod 0440 /etc/sudoers.d/awb-server

# Headless browser and Office tools are part of the signed node image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         fonts-noto-cjk fontconfig libreoffice-writer libreoffice-calc \
         libreoffice-impress poppler-utils \
    && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
ARG OBSCURA_RELEASE_BASE=https://github.com/h4ckf0r0day/obscura/releases/download
ARG OBSCURA_VERSION=0.2.7
ARG OBSCURA_SHA256=
ARG OBSCURA_SHA256_AMD64=11b53d27cd743e00e196e216920e7f3f794cf378e3f1792b8d25d3beabaf9cad
ARG OBSCURA_SHA256_ARM64=4ee0aeeb38fa8bb2cb004ba104abe1c79f1bdfd02f51672c694e8234a5ae0e5c
RUN --mount=type=bind,from=obscura_source,target=/obscura \
    case "${TARGETARCH:-amd64}" in \
      amd64) obscura_arch="x86_64"; obscura_sha="${OBSCURA_SHA256:-$OBSCURA_SHA256_AMD64}" ;; \
      arm64) obscura_arch="aarch64"; obscura_sha="${OBSCURA_SHA256:-$OBSCURA_SHA256_ARM64}" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && if [ -f /obscura/obscura.tar.gz ]; then \
      cp /obscura/obscura.tar.gz /tmp/obscura.tar.gz; \
    else \
      case "$OBSCURA_RELEASE_BASE" in https://*) ;; *) echo "OBSCURA_RELEASE_BASE must use HTTPS" >&2; exit 1 ;; esac \
      && curl -fsSL --connect-timeout 20 --max-time 600 --retry 2 -o /tmp/obscura.tar.gz \
           "${OBSCURA_RELEASE_BASE%/}/v${OBSCURA_VERSION}/obscura-${obscura_arch}-linux.tar.gz"; \
    fi \
    && echo "${obscura_sha}  /tmp/obscura.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/obscura.tar.gz -C /usr/local/bin obscura \
    && chmod 0755 /usr/local/bin/obscura \
    && rm -f /tmp/obscura.tar.gz \
    && obscura --version
COPY --chmod=0755 deploy/docker/kwork-office deploy/docker/kwork-node-browser /usr/local/bin/

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && node -v \
    && npm -v

ARG NPM_REGISTRY=https://registry.npmmirror.com
# Keep the driver aligned with the desktop browser runtime's Playwright version.
RUN npm install --registry "$NPM_REGISTRY" --global --ignore-scripts playwright-core@1.60.0 \
    && kwork-node-browser --help \
    && kwork-office --help
ARG CLAUDE_CODE_VERSION=2.1.280
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && claude --version

# codex 二进制取自 npm 平台包 @openai/codex@<ver>-linux-x64（与 GitHub release 是同一个
# 文件，npm 镜像比 GitHub 快得多），只解出 bin/ 下的 codex 和 codex-code-mode-host
# （code mode 的工具调用由它执行，必须与 codex 同目录）放到 codex-rs managed_install.rs
# 认的独立版路径；不 npm install -g，那样得不到这个布局。版本应跟
# client/tools/codex/latest.json（桌面自己的 pin）一致；CODEX_SHA256 是 npm 包 tgz 的
# sha256，换版本时一起换。
ARG CODEX_VERSION=0.158.0
ARG CODEX_SHA256=
ARG CODEX_SHA256_AMD64=3fe84106aaf2fbfc13299068510d34b3d0157eeb9af4b37be8cf5416f485a6bb
ARG CODEX_SHA256_ARM64=f4ce42757e10140e0b2f0c916e72941c707d3e5d7d90922465df99268cf53f22
RUN case "${TARGETARCH:-amd64}" in \
      amd64) codex_npm_plat="linux-x64"; codex_triple="x86_64-unknown-linux-musl"; codex_sha="${CODEX_SHA256:-$CODEX_SHA256_AMD64}" ;; \
      arm64) codex_npm_plat="linux-arm64"; codex_triple="aarch64-unknown-linux-musl"; codex_sha="${CODEX_SHA256:-$CODEX_SHA256_ARM64}" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && mkdir -p /opt/awb/codex/packages/standalone/current \
    && curl -fsSL -o /tmp/codex.tgz "${NPM_REGISTRY}/@openai/codex/-/codex-${CODEX_VERSION}-${codex_npm_plat}.tgz" \
    && echo "${codex_sha}  /tmp/codex.tgz" | sha256sum -c - \
    && tar -xzf /tmp/codex.tgz -C /opt/awb/codex/packages/standalone/current --strip-components=4 \
         "package/vendor/${codex_triple}/bin/codex" \
         "package/vendor/${codex_triple}/bin/codex-code-mode-host" \
    && chmod 0755 /opt/awb/codex/packages/standalone/current/codex /opt/awb/codex/packages/standalone/current/codex-code-mode-host \
    && rm -f /tmp/codex.tgz \
    && /opt/awb/codex/packages/standalone/current/codex --version

COPY --from=maker-bundles-build /opt/awb/client/packages/maker-cc-manager/dist/cc-mgr.mjs /opt/awb/cc-mgr/cc-mgr.mjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-ssh/dist/kwork-ssh.cjs /opt/awb/cc-mgr/kwork-ssh.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-ssh/dist/file-service.mjs /opt/awb/cc-mgr/file-service.mjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-helper/dist/kwork-helper.cjs /opt/awb/cc-mgr/kwork-helper.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-mcp-proxy/dist/kwork-mcp-proxy.cjs /opt/awb/cc-mgr/kwork-mcp-proxy.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-memory/dist/kwork-memory.cjs /opt/awb/cc-mgr/kwork-memory.cjs
COPY --from=maker-bundles-build /opt/awb/client/packages/maker-kwork-docs/dist/kwork-docs.cjs /opt/awb/cc-mgr/kwork-docs.cjs
COPY server/execution-node/awb_node /opt/awb/server/execution-node/awb_node
# 这批 bundle 是以 operator 身份（awb_marcus 这类，既非属主也不在 awb 组）用
# `node <file>` 读的，读不到就 EACCES 退出、Claude/SSH 会话全都起不来。下面的自检
# 以 root 跑，root 读得动 0640，拦不住，所以权限在这里钉死。
# kwork_docs 的运行期依赖装在 bundle 旁边的 /opt/awb/cc-mgr/node_modules：sharp 是原生模块，
# bundle 一加载就会 require；jszip / exceljs 由 read_sheet 的 worker 按绝对路径 require。版本与仓库 bun.lock 一致。
# 服务端代码也要人人可读：读写用户目录的 RPC 在线程里换成用户身份执行，期间按需 import 的模块
# 由这个身份去读；0640 / 0770 会让 import 报 ModuleNotFoundError。代码里没有秘密，沙箱里也看不到这棵树。
RUN npm install --prefix /opt/awb/cc-mgr --omit=dev --no-audit --no-fund --no-package-lock jszip@3.10.2 exceljs@4.4.0 sharp@0.35.4 \
    && chmod -R a+rX /opt/awb/server \
    && chmod 0755 /opt/awb/cc-mgr \
    && chmod 0644 /opt/awb/cc-mgr/* \
    && chmod -R a+rX /opt/awb/cc-mgr/node_modules \
    && node /opt/awb/cc-mgr/cc-mgr.mjs --version \
    && node /opt/awb/cc-mgr/kwork-ssh.cjs --version \
    && node /opt/awb/cc-mgr/file-service.mjs --version \
    && node /opt/awb/cc-mgr/kwork-helper.cjs --version \
    && node /opt/awb/cc-mgr/kwork-mcp-proxy.cjs --version \
    && node --no-warnings /opt/awb/cc-mgr/kwork-memory.cjs --version \
    && node --no-warnings /opt/awb/cc-mgr/kwork-docs.cjs --version \
    && chown -R awb:awb /opt/awb

ARG AWB_SERVER_VERSION=dev
ENV AWB_SERVER_VERSION=$AWB_SERVER_VERSION
EXPOSE 8788
USER root
ENTRYPOINT ["/entrypoint.sh"]
