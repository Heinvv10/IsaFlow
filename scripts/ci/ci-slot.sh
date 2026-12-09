# shellcheck shell=bash
# Box-wide cap on concurrent LOCAL CI gates; sourced by run-ci.sh, which calls
# ci_slot_take before its first gate. Velo ran at load 55-110 when ~5 agent
# sessions each ran `bun run ci` at once.
#
# A run takes one of CI_SLOTS (default 3) slots and keeps it until it exits: an
# flock on an open fd, never a pidfile, so exit, a crash or SIGKILL frees it.
# Every process the run starts inherits that fd, so the slot frees when the last
# of them has exited too (a gate left running still counts against the box).
# `fuser -v $CI_SLOT_DIR/slot-*` names the holders.
#
# Slot files live in CI_SLOT_DIR (default /tmp/isaflow-ci-slots), shared by every
# local user: the dir is created 1777 and each file 0666. A file is opened
# read-only, which is all flock needs and the only open fs.protected_regular=2
# allows on another user's file in a sticky world-writable dir.
#
# With no slot free, a run prints "waiting for CI slot (N busy)" at once and
# every CI_SLOT_WAIT_SECS (default 60) seconds, and starts when one frees.
#
# No slot is taken, and none waited for, when:
#   ISAFLOW_CI_SLOT is set  a run-ci.sh above this one (a test that spawns
#                           run-ci.sh, a gate inside a gate) already took or
#                           skipped one. ci_slot_take exports it on every path,
#                           so a run never waits on its own parent's slot. Not
#                           CI_-prefixed: tests that spawn run-ci.sh drop CI_*.
#   GITHUB_ACTIONS=true     a runner job; the runner count is its cap.
#   CI_RELEASE=1            set by scripts/deploy.sh only: a release never waits.
#   CI_NO_SLOTS=1           emergency off switch.
# The pre-push hook's `prepush` group counts like any other local run.
# If the slot dir or every slot file is unusable, the run warns and goes ahead.

# Opens $1 read-only on fd CI_SLOT_FD, creating it (0666) first if absent.
ci_slot_open() {
  [ -L "$1" ] && return 1
  [ -e "$1" ] || (umask 000 && : >>"$1") 2>/dev/null
  { exec {CI_SLOT_FD}<"$1"; } 2>/dev/null
}

ci_slot_take() {
  if [ -n "${ISAFLOW_CI_SLOT:-}" ]; then
    echo "[ci] CI slot: none taken, a parent run has it ($ISAFLOW_CI_SLOT)"
    return 0
  fi
  local why=""
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then why="GITHUB_ACTIONS=true"
  elif [ "${CI_RELEASE:-}" = "1" ]; then why="CI_RELEASE=1 (release)"
  elif [ "${CI_NO_SLOTS:-}" = "1" ]; then why="CI_NO_SLOTS=1"
  fi
  local dir="${CI_SLOT_DIR:-/tmp/isaflow-ci-slots}" n="${CI_SLOTS:-3}" every="${CI_SLOT_WAIT_SECS:-60}"
  if [ -z "$why" ] && ! { [ -d "$dir" ] && [ ! -L "$dir" ]; } && ! mkdir -m 1777 "$dir" 2>/dev/null && [ ! -d "$dir" ]; then
    why="cannot create $dir"
    echo "[ci] WARNING: $why; running without the box-wide CI slot cap" >&2
  fi
  if [ -n "$why" ]; then
    export ISAFLOW_CI_SLOT="none: $why"
    echo "[ci] CI slot: none taken, $why"
    return 0
  fi
  [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "[ci] WARNING: CI_SLOTS=$n is not a positive integer; using 3" >&2; n=3; }
  [[ "$every" =~ ^[1-9][0-9]*$ ]] || every=60
  local start=$SECONDS next=0 i busy
  while :; do
    busy=0
    for ((i = 1; i <= n; i++)); do
      ci_slot_open "$dir/slot-$i" || continue
      if flock -n "$CI_SLOT_FD"; then
        export ISAFLOW_CI_SLOT="slot $i/$n"
        echo "[ci] CI slot: took slot $i of $n ($dir)"
        return 0
      fi
      exec {CI_SLOT_FD}<&-
      busy=$((busy + 1))
    done
    if [ "$busy" -eq 0 ]; then
      echo "[ci] WARNING: no slot file in $dir can be opened; running without the box-wide CI slot cap" >&2
      export ISAFLOW_CI_SLOT="none: slot files unusable"
      return 0
    fi
    if [ $((SECONDS - start)) -ge "$next" ]; then
      echo "[ci] waiting for CI slot ($busy busy, $((SECONDS - start))s so far; holders: fuser -v $dir/slot-*)"
      next=$((next + every))
    fi
    sleep 1
  done
}
