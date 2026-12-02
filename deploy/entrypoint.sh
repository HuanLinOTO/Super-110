#!/bin/sh
# 容器入口：把 profile 种子搬进 DSH_HOME，然后交给 dsh。
#
# 只在 profile 目录不存在时复制。之后 profile 是卷里的东西，WebUI 设置页写回的
# cordis.patch.yml、票据、会话都留在那儿，升级镜像不动它。

set -eu

DSH_HOME="${DSH_HOME:-/srv/super110-dsh}"
export DSH_HOME
PROFILE="${SUPER110_PROFILE:-prod}"
WORKER_PATCH=""
if [ "${1:-}" = "--worker" ]; then
  : "${NEARBOT_URL:?NEARBOT_URL is required}"
  : "${NEARBOT_WORKER_TOKEN:?NEARBOT_WORKER_TOKEN is required}"
  : "${NEARBOT_SESSION_ID:?NEARBOT_SESSION_ID is required}"
  PROFILE="${SUPER110_PROFILE:-worker}"
  WORKER_PATCH="/opt/profile-seed/nearbot-worker.patch.yml"
  # computer_use 操作、会话页观看的那块屏。起不来也不拦 Worker：没有桌面只是
  # computer_use 报错、观看端显示桌面未运行，其余工作照常。
  if [ "${SUPER110_DESKTOP:-1}" = "1" ]; then
    if /usr/local/bin/super110-desktop; then
      export DISPLAY="${SUPER110_DISPLAY:-:99}"
    else
      echo "[super110] desktop unavailable; continuing without it" >&2
    fi
  fi
fi
TARGET="$DSH_HOME/profiles/$PROFILE"

if [ "${SUPER110_RESET_PROFILE:-0}" = "1" ] || [ ! -d "$TARGET" ]; then
  echo "[super110] seeding profile '$PROFILE' -> $TARGET"
  rm -rf "$TARGET"
  mkdir -p "$DSH_HOME/profiles"
  cp -a /opt/profile-seed "$TARGET"
  sha256sum /opt/profile-seed/package.json | cut -d' ' -f1 | tr -d '\n' > "$TARGET/.super110-seed-mark"
else
  echo "[super110] profile '$PROFILE' already exists; not reseeding"
  echo "[super110]   (deploy/profile/ 改过想让它生效：SUPER110_RESET_PROFILE=1 docker compose up -d --force-recreate)"
fi

# 升级镜像时只刷新运行时依赖，不动操作员改过的 cordis.patch.yml。已有卷里的
# package.json 若仍写着旧 dsh-web-app，新 launcher 会因版本门禁跳过整个 WebUI。
# 先复制 node_modules、最后原子替换 manifest；中途停止只会下次重试，不会留下
# 「manifest 是新的、依赖还是旧的」的半个 profile。marker 记录完成的是哪份种子。
SEED_MARK="$(sha256sum /opt/profile-seed/package.json | cut -d' ' -f1)"
if [ "$(cat "$TARGET/.super110-seed-mark" 2>/dev/null || true)" != "$SEED_MARK" ]; then
  echo "[super110] refreshing profile runtime dependencies"
  mkdir -p "$TARGET/node_modules"
  cp -a /opt/profile-seed/node_modules/. "$TARGET/node_modules/"
  cp /opt/profile-seed/pnpm-workspace.yaml "$TARGET/pnpm-workspace.yaml"
  node /usr/local/bin/super110-merge-profile-manifest     /opt/profile-seed/package.json "$TARGET/package.json" "$TARGET/package.json.tmp"
  mv "$TARGET/package.json.tmp" "$TARGET/package.json"
  printf '%s' "$SEED_MARK" > "$TARGET/.super110-seed-mark"
fi

# 反代之后的浏览器送来的是公开域名，不是 127.0.0.1。dsh 的 /api 有一道 Host/Origin
# 栅栏，只认监听器绑定的那个地址；多出来的 authority 必须显式声明。不声明的症状
# 是页面照常打开、右下角一直「连接中断，正在重试」——看不出跟域名有关。
APP_ARGS=""
if [ -n "${SUPER110_PUBLIC_HOST:-}" ]; then
  APP_ARGS="--trusted-host $SUPER110_PUBLIC_HOST --public-url https://$SUPER110_PUBLIC_HOST"
fi

# 凭据不进仓库，也不进镜像：它们在 $DSH_HOME/local.patch.yml 里，作为额外一层
# patch 叠在 profile 之上。放在 DSH_HOME 根下而不是 profiles/ 里，是为了让
# SUPER110_RESET_PROFILE=1 重建 profile 时不把凭据一起冲掉。
#
# 这一层的规矩和 profile patch 一样：按 id 覆写会整块替换 config，要重述全部键。
PATCH_ARGS=""
LOCAL_PATCH="${SUPER110_LOCAL_PATCH:-$DSH_HOME/local.patch.yml}"
if [ -f "$LOCAL_PATCH" ]; then
  echo "[super110] local overlay: $LOCAL_PATCH"
  PATCH_ARGS="--patch $LOCAL_PATCH"
fi
if [ -n "$WORKER_PATCH" ]; then
  PATCH_ARGS="$PATCH_ARGS --patch $WORKER_PATCH"
fi

echo "[super110] dsh $(dsh --version 2>/dev/null || echo '?') / DSH_HOME=$DSH_HOME / profile=$PROFILE"

# 顺序要紧：--patch 是 launcher 的参数，必须排在第一个 app 参数（--no-open）之前。
# launcher 遇到不认识的参数就把剩下的全交给 app，--patch 落到 app 手里就是
# 「unknown option '--patch'」——一行错误、进程立刻退出，restart 策略把它拉起来再
# 退一次，容器看上去在「反复重启」而不是「参数写错了」。
# shellcheck disable=SC2086
exec dsh --profile "$PROFILE" $PATCH_ARGS --no-open $APP_ARGS
