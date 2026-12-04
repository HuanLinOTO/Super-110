# Super-110 生产镜像。
#
# 两段。builder 里把整个 monorepo 编出来，并把 profile 种子（含 node_modules）
# 装好；runtime 里只留编译产物、profile 种子、全局 dsh 和 Playwright 的 Chromium。
#
# 镜像是自包含的：首次启动不联网。要联网的只有三处下载，它们都在 build 阶段。
#
# 镜像里不放任何凭据。cordis.patch.yml 只写 apiKeyEnv 的名字，值由 compose 的
# env_file 注入。

ARG NODE_IMAGE=node:24-bookworm-slim

# 这台机器到 deb.debian.org 拉一个 8.7MB 的索引要几分钟，换国内镜像后是几秒。
#
# 为什么是 http 而不是 https：slim 基础镜像里没有 ca-certificates，apt 走 https
# 会在「装 ca-certificates 之前」就证书校验失败。腾讯云和华为云的 http 入口都会
# 302 到 https，阿里云和中科大的不会 —— 所以默认这条。
#
# 下面四个都可以在 build 时覆盖：
#   docker compose build --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG APT_MIRROR=mirrors.aliyun.com
ARG NPM_REGISTRY=https://registry.npmmirror.com
# github.com 的 release 直连在这台机器上下载到 0 字节，走代理才拿得到。
ARG GH_PROXY=https://ghfast.top
# dsh-neartoken 0.28.0（适配 DSH 0.2.3-alpha.3）暂未发 npm，从 GitHub 分支拉取含 lib/ 的源码包。
ARG DSH_NEARTOKEN_REF=49071f145c9354fafe9b3189eeca0ebe9087504f
# Playwright 的 Chromium 也是同一个道理。
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright

# ---------------------------------------------------------------- builder ----
FROM ${NODE_IMAGE} AS builder

ARG APT_MIRROR
ARG NPM_REGISTRY
ARG GH_PROXY
ARG DSH_NEARTOKEN_REF

RUN set -eu; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      [ -f "$f" ] || continue; \
      sed -i -e "s#http://deb.debian.org/#http://${APT_MIRROR}/#g" \
             -e "s#http://security.debian.org/#http://${APT_MIRROR}/#g" "$f"; \
    done; \
    apt-get update; \
    apt-get install -y --no-install-recommends git ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*

RUN npm config set registry "${NPM_REGISTRY}" && npm install -g pnpm@12.5.1

WORKDIR /opt/super-110

# 依赖层单独一次 COPY：只改源码时这一层还能命中缓存。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile

# tsc -b + panel 的 client 半包（tsdown）
RUN pnpm run build

# dsh-neartoken 0.28.0（无运行时 dependencies，lib/ 已提交）：走 GH_PROXY 拉取并按绝对路径软链。
RUN mkdir -p /opt/dsh-neartoken \
 && curl -fsSL "${GH_PROXY}/https://github.com/HuanLinOTO/dsh-neartoken/archive/${DSH_NEARTOKEN_REF}.tar.gz" \
      | tar -xz --strip-components=1 -C /opt/dsh-neartoken \
 && test -f /opt/dsh-neartoken/lib/index.js

# profile 种子。
#
# package.json 里 @super110/* 与 dsh-neartoken 写的是 link:，因为 dsh 得从依赖清单里看到它们；
# 但 pnpm 会把那个绝对路径规范化成**相对路径**存进 node_modules，profile 被复制
# 进 DSH_HOME 之后相对关系就不存在了（符号链接指向一个空地址，dsh 报的是「包
# 解析不到」，看不出跟复制有关）。
#
# 所以装完之后用 ln -sfn 逐个换成绝对符号链接——复制到哪都还指向 /opt/super-110 与 /opt/dsh-neartoken。
COPY deploy/profile /opt/profile-seed
RUN cd /opt/profile-seed \
 && pnpm install \
 && mkdir -p node_modules/@super110 \
 && for d in /opt/super-110/packages/*; do \
      ln -sfn "$d" "node_modules/@super110/$(basename "$d")"; \
    done \
 && ln -sfn /opt/dsh-neartoken node_modules/dsh-neartoken \
 && ls -l node_modules/@super110 node_modules/dsh-neartoken

# ---------------------------------------------------------------- runtime ----
FROM ${NODE_IMAGE}

ARG APT_MIRROR
ARG NPM_REGISTRY
ARG DSH_VERSION=0.2.3-alpha.3
ARG GH_VERSION=2.79.0
ARG GH_PROXY
ARG PLAYWRIGHT_DOWNLOAD_HOST

ENV TZ=Asia/Shanghai \
    DSH_HOME=/srv/super110-dsh \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_ENV=production

RUN set -eu; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      [ -f "$f" ] || continue; \
      sed -i -e "s#http://deb.debian.org/#http://${APT_MIRROR}/#g" \
             -e "s#http://security.debian.org/#http://${APT_MIRROR}/#g" "$f"; \
    done; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl git tini tzdata fonts-noto-cjk; \
    rm -rf /var/lib/apt/lists/*

# alpha 版只挂在 alpha dist-tag 上，不在 latest 上；版本必须钉死：dsh 的版本门禁会拒绝
# 和它自己不一致的插件。
RUN npm config set registry "${NPM_REGISTRY}" \
 && npm install -g @deepseek-ai/dsh@${DSH_VERSION} pnpm@12.5.1

# gh：github 工具和 adaptor-github 的令牌回落都要它。官方 apt 源太重，取二进制。
RUN curl -fsSL "${GH_PROXY}/https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      | tar -xz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && rm -rf /tmp/gh_*

# md2img 的渲染后端。--with-deps 自己会 apt-get update，所以上面不能留半份 lists。
#
# 版本必须和 pnpm-lock.yaml 里的 playwright 一致。浏览器是按版本目录找的（现在落的
# 是 chromium-1254），对不上时报的是「Executable doesn't exist」，看不出是版本问题。
#
# 这里装一份全局 CLI 而不是借用 /opt/super-110 里那份，是为了让这一步排在 COPY 源码
# 之前。否则改一行提示词就作废这一层，每次都要多等三分钟的浏览器安装。
ARG PLAYWRIGHT_VERSION=1.65.0
RUN npm install -g playwright@${PLAYWRIGHT_VERSION} \
 && PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST}" playwright install --with-deps chromium

# Worker 桌面（computer_use 与桌面串流）：Xvfb 1600x900x24、matchbox 窗口管理器、
# 只监听回环的 x11vnc，以及 xdotool（输入）。截图直接读 Xvfb 的 -fbdir 帧缓冲，
# 不装截图工具：scrot 和 openbox 都会经 imlib2 拖进 ghostscript、python 等上百 MB
# 依赖。浏览器复用上面 Playwright 装的完整版 Chromium，不再装 Debian 的 chromium。
#
# 版本钉死。xvfb 走 bookworm-security，安全更新发布后旧版本会从镜像上消失，这时
# 构建会报版本找不到：用 apt-cache policy xvfb 查到新版本后改这里的默认值。
ARG XVFB_VERSION=2:21.1.7-3+deb12u13
ARG X11VNC_VERSION=0.9.16-9
ARG MATCHBOX_VERSION=1.2.2+git20200512-1
ARG XDOTOOL_VERSION=1:3.20160805.1-5
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      xvfb=${XVFB_VERSION} x11vnc=${X11VNC_VERSION} xdotool=${XDOTOOL_VERSION} \
      matchbox-window-manager=${MATCHBOX_VERSION}; \
    rm -rf /var/lib/apt/lists/*; \
    chrome="$(ls -d /opt/ms-playwright/chromium-*/chrome-linux*/chrome | head -n 1)"; \
    test -x "$chrome"; \
    ln -s "$(dirname "$chrome")" /opt/chromium

COPY deploy/desktop.sh /usr/local/bin/super110-desktop
COPY deploy/chromium.sh /usr/local/bin/chromium
RUN sed -i 's/\r$//' /usr/local/bin/super110-desktop /usr/local/bin/chromium \
 && chmod 0755 /usr/local/bin/super110-desktop /usr/local/bin/chromium

# 源码放最后：它是唯一每次提交都变的东西，前面每一层都应该命中缓存。
COPY --from=builder /opt/super-110 /opt/super-110
COPY --from=builder /opt/dsh-neartoken /opt/dsh-neartoken
COPY --from=builder /opt/profile-seed /opt/profile-seed

COPY deploy/entrypoint.sh /usr/local/bin/super110-entrypoint
COPY deploy/merge-profile-manifest.mjs /usr/local/bin/super110-merge-profile-manifest
# 仓库在 Windows 上开发，工作副本可能是 CRLF；shell 脚本第一行带 \r 时报的是
# 「not found」而不是语法错，看起来像文件没进去。
RUN sed -i 's/\r$//' /usr/local/bin/super110-entrypoint && chmod 0755 /usr/local/bin/super110-entrypoint

WORKDIR /opt/super-110
EXPOSE 3080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/super110-entrypoint"]
