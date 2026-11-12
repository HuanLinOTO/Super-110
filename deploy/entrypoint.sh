#!/bin/sh
# 容器入口：把 profile 种子搬进 DSH_HOME，然后交给 dsh。
#
# 只在 profile 目录不存在时复制。之后 profile 是卷里的东西，WebUI 设置页写回的
# cordis.patch.yml、票据、会话都留在那儿，升级镜像不动它。
#
# 改了 deploy/profile/ 想让它生效，就带 SUPER110_RESET_PROFILE=1 起一次：
# 那会删掉旧的 profile（会话与会话历史不在这里，在 $DSH_HOME/sessions）。

set -eu

DSH_HOME="${DSH_HOME:-/srv/super110-dsh}"
PROFILE="${SUPER110_PROFILE:-prod}"
TARGET="$DSH_HOME/profiles/$PROFILE"

if [ "${SUPER110_RESET_PROFILE:-0}" = "1" ] || [ ! -d "$TARGET" ]; then
  echo "[super110] seeding profile '$PROFILE' -> $TARGET"
  rm -rf "$TARGET"
  mkdir -p "$DSH_HOME/profiles"
  cp -a /opt/profile-seed "$TARGET"
fi

# 反代之后的浏览器送来的是公开域名，不是 127.0.0.1。dsh 的 /api 有一道 Host/Origin
# 栅栏，只认监听器绑定的那个地址；多出来的 authority 必须显式声明。不声明的症状
# 是页面照常打开、右下角一直「连接中断，正在重试」——看不出跟域名有关。
APP_ARGS=""
if [ -n "${SUPER110_PUBLIC_HOST:-}" ]; then
  APP_ARGS="--trusted-host $SUPER110_PUBLIC_HOST --public-url https://$SUPER110_PUBLIC_HOST"
fi

echo "[super110] dsh $(dsh --version 2>/dev/null || echo '?') / DSH_HOME=$DSH_HOME / profile=$PROFILE"
# shellcheck disable=SC2086
exec dsh --profile "$PROFILE" --no-open $APP_ARGS
