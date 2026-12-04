#!/bin/sh
# 本机 Kwork-dev 只有一份：重启它、跑桌面用例都经这把锁排队。
# 用法：sh acceptance/ci/dev_lock.sh <命令...>；ACC_LOCK_OWNER 写上自己是谁（会话标题），排队的一方会看到。
# 等满 ACC_LOCK_WAIT 秒（默认 1800）仍拿不到就 exit 75：这是「没跑」，不是失败。
# Git Bash 没有 flock，用 mkdir 抢锁；持有进程退出或被杀，按 pid 判死后收回，不会残留。
# 设了 ACC_LOCK_PREEMPT_AFTER=<秒>（验收轮用）时，持有超过这么久的锁视为残留：杀掉持有者进程树后收回。
set -u
lock=${ACC_DEV_LOCK_DIR:-/c/Temp/kwork-dev.lock}
preempt_s=${ACC_LOCK_PREEMPT_AFTER:-}
wait_s=${ACC_LOCK_WAIT:-1800}
mkdir -p "${lock%/*}"
deadline=$(($(date +%s) + wait_s))
said=
until mkdir "$lock" 2>/dev/null; do
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    # ponytail: 两个等待者同时收回同一把死锁，有极小窗口误删对方刚抢到的锁；真撞上再改成 rename 收回
    echo "上一个持有者（pid $pid）已退出，收回锁" >&2
    rm -rf "$lock"
    continue
  fi
  if [ -n "$preempt_s" ] && [ -n "$pid" ]; then
    age=$(($(date +%s) - $(stat -c %Y "$lock" 2>/dev/null || date +%s)))
    if [ "$age" -ge "$preempt_s" ]; then
      echo "Kwork-dev 已被占用 ${age} 秒（$(cat "$lock/owner" 2>/dev/null || echo 未知)），超过 ${preempt_s} 秒视为残留，强制收回" >&2
      winpid=$(cat "/proc/$pid/winpid" 2>/dev/null || echo "$pid")
      taskkill //PID "$winpid" //T //F >/dev/null 2>&1 || kill -9 "$pid" 2>/dev/null || true
      sleep 1
      continue
    fi
  fi
  if [ -z "$said" ]; then
    echo "Kwork-dev 正被占用：$(cat "$lock/owner" 2>/dev/null || echo 未知)；排队等待，最多 ${wait_s} 秒" >&2
    said=1
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "等了 ${wait_s} 秒 Kwork-dev 仍被占用，本次没跑" >&2
    exit 75
  fi
  sleep 5
done
echo $$ >"$lock/pid"
echo "${ACC_LOCK_OWNER:-${CI_JOB_URL:-未署名的手动运行}}（$(date '+%m-%d %H:%M') 起）" >"$lock/owner"
trap 'rm -rf "$lock"' EXIT
trap 'exit 130' INT TERM
export ACC_DEV_LOCK_HELD=1
"$@"
rc=$?
exit $rc
