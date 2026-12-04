#!/usr/bin/env bash
# 在受限环境里运行 VS Code 集成测试。
#
# 需要绕开的几个环境限制（与本机沙箱有关，与扩展代码无关）：
#   - /run/user/1000 只读 → 重定向 XDG_RUNTIME_DIR 等目录到工作区
#   - XDG_SESSION_TYPE=wayland 但无 Wayland 显示 → 强制走 X11 (xcb)
#   - 默认用户数据目录不可写 → 通过 .vscode-test.mjs 的 launchArgs 指定
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

mkdir -p tmp/xdg tmp/xdgconfig tmp/xdgcache tmp/xdgdata tmp/user-data tmp/extensions

export XDG_RUNTIME_DIR="$ROOT/tmp/xdg"
export XDG_CONFIG_HOME="$ROOT/tmp/xdgconfig"
export XDG_CACHE_HOME="$ROOT/tmp/xdgcache"
export XDG_DATA_HOME="$ROOT/tmp/xdgdata"
unset XDG_SESSION_TYPE WAYLAND_DISPLAY DESKTOP_SESSION QT_WAYLAND_RECONNECT
export QT_QPA_PLATFORM=xcb
export DISPLAY="${DISPLAY:-:0}"

exec npx vscode-test "$@"
