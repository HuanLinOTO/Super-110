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

echo "[super110] dsh $(dsh --version 2>/dev/null || echo '?') / DSH_HOME=$DSH_HOME / profile=$PROFILE"
exec dsh --profile "$PROFILE" --no-open
