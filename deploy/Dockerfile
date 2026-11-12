# Super-110 生产镜像。
#
# 两段。builder 里把整个 monorepo 编出来，并把 profile 种子（含 node_modules）
# 装好；runtime 里只留编译产物、profile 种子、全局 dsh 和 Playwright 的 Chromium。
#
# 镜像是自包含的：首次启动不联网。要联网的只有 pnpm install 这两个不动点，
# 它们都在 build 阶段。
#
# 镜像里不放任何凭据。cordis.patch.yml 只写环境变量名（apiKeyEnv），
# 具体值由 compose 的 env_file 注入。

ARG NODE_IMAGE=node:24-bookworm-slim

# ---------------------------------------------------------------- builder ----
FROM ${NODE_IMAGE} AS builder

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.5.1

WORKDIR /opt/super-110

# 依赖层单独一次 COPY：只改源码时这一层还能命中缓存。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile

# tsc -b + panel 的 client 半包（tsdown）
RUN pnpm run build

# profile 种子。link: 到上面的 workspace，所以这里装出来的 node_modules 只有
# 一层符号链接和几个 registry 包 —— 运行时被整个复制进 DSH_HOME，靠的就是这份。
COPY deploy/profile /opt/profile-seed
RUN cd /opt/profile-seed && pnpm install

# ---------------------------------------------------------------- runtime ----
FROM ${NODE_IMAGE}

ARG DSH_VERSION=0.2.2-rc.1
ARG GH_VERSION=2.79.0

ENV TZ=Asia/Shanghai \
    DSH_HOME=/srv/super110-dsh \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git tini tzdata fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/*

# dsh 的 latest 是 0.2.2-rc.1 这条线；版本必须钉死，dsh 的版本门禁会拒绝别的。
RUN npm install -g @deepseek-ai/dsh@${DSH_VERSION} pnpm@12.5.1

# gh：github 工具与 adaptor-github 的令牌回落都要它。官方 apt 源太重，取二进制。
RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      | tar -xz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && rm -rf /tmp/gh_*

COPY --from=builder /opt/super-110 /opt/super-110
COPY --from=builder /opt/profile-seed /opt/profile-seed

# md2img 的渲染后端。--with-deps 自己会 apt-get update，所以上面不能留半份 lists。
RUN cd /opt/super-110 && ./node_modules/.bin/playwright install --with-deps chromium

COPY deploy/entrypoint.sh /usr/local/bin/super110-entrypoint
# 仓库在 Windows 上开发，工作副本可能是 CRLF；shell 脚本第一行带 \r 会直接
# 报「/usr/local/bin/super110-entrypoint: not found」而不是语法错。
RUN sed -i 's/\r$//' /usr/local/bin/super110-entrypoint && chmod 0755 /usr/local/bin/super110-entrypoint

WORKDIR /opt/super-110
EXPOSE 3080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/super110-entrypoint"]
