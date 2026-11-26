#!/bin/sh
# Worker 桌面：Xvfb + openbox + x11vnc。
#
# computer_use 工具在这块屏上操作，x11vnc 把它经 Worker 的桌面中继推给 NearBot
# 会话页。x11vnc 只监听回环、只读、无密码——能连上它的只有沙盒里的中继进程，
# 写操作在 Control 那侧也会被过滤掉。
#
# 每个进程挂在一个重启循环里：崩了一秒后拉起来，不让一次崩溃永久黑屏。
# 本脚本等 X 就绪后返回，调用方随后 exec 主进程。

set -eu

DISPLAY_NAME="${SUPER110_DISPLAY:-:99}"
GEOMETRY="${SUPER110_DESKTOP_GEOMETRY:-1600x900x24}"
VNC_PORT="${SUPER110_VNC_PORT:-5900}"
LOG_DIR="${SUPER110_DESKTOP_LOG_DIR:-/tmp/super110-desktop}"
SOCKET="/tmp/.X11-unix/X${DISPLAY_NAME#:}"

mkdir -p "$LOG_DIR"

keep() {
  name="$1"
  shift
  (
    while :; do
      "$@" >>"$LOG_DIR/$name.log" 2>&1 || true
      sleep 1
    done
  ) &
}

# Xvfb 崩溃后会留下锁文件，不清掉的话重启会报 "Server is already active"。
keep xvfb sh -c 'rm -f "/tmp/.X$1-lock" "$2"; exec Xvfb ":$1" -screen 0 "$3" -nolisten tcp -dpi 96' \
  xvfb "${DISPLAY_NAME#:}" "$SOCKET" "$GEOMETRY"

i=0
while [ ! -S "$SOCKET" ]; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then
    echo "[super110] desktop: Xvfb did not start; see $LOG_DIR/xvfb.log" >&2
    exit 1
  fi
  sleep 0.1
done

export DISPLAY="$DISPLAY_NAME"
keep openbox openbox
keep x11vnc x11vnc -display "$DISPLAY_NAME" -rfbport "$VNC_PORT" -localhost -nopw -viewonly \
  -shared -forever -noipv6 -quiet -noxrecord -cursor arrow
