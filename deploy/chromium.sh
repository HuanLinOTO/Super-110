#!/bin/sh
# Worker 桌面上的 Chromium：复用 Playwright 装好的那份完整浏览器，不再另装一份。
#
# --no-sandbox：Worker 以普通用户跑在 E2B 微虚拟机里，Chromium 自己的沙盒需要
# 的 user namespace 未必可用；隔离边界是整台沙盒。--test-type 去掉随之出现的
# 警告条，免得它挡住页面、干扰 computer_use 的截图。
exec /opt/chromium/chrome \
  --no-sandbox --test-type --no-first-run --no-default-browser-check \
  --disable-dev-shm-usage --password-store=basic --disable-gpu \
  --user-data-dir="${HOME:-/tmp}/.config/super110-chromium" \
  --window-position=0,0 --window-size=1600,900 --start-maximized \
  "$@"
