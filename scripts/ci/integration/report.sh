# shellcheck shell=bash
# The integration gate's report (sourced by run.sh; kept apart so its output
# contract is unit-tested without starting PostgreSQL:
# tests/unit/ci/integrationReport.test.ts).
#
# stdout is all there is on GitHub: the job uploads nothing. So the report is
# compact for a passing database and specific for a failing one:
#   - every database: vitest's totals, its failing files (result-lines.ts, the
#     reader shard.sh uses), vitest's failure section (capped, masked) and the
#     gate's own [integration] notes (report_shard_results);
#   - a failed shard: named, always; then the bounded tail of each of its
#     databases' logs that did not pass (a hang, or an error before vitest's
#     summary, is in no excerpt), and a database with no log or no summary
#     line named as such (report_integration_failure_logs).
# Successful shard logs are deliberately quiet: they can exceed 20 MB, and a
# burst that large made the GitHub runner's stdout return EAGAIN.
#
# The report is written to a file and printed in one go (print_report), after
# stdout is made blocking again; a failed print never changes the verdict.

# report_shard_results <work dir> <shard count>
report_shard_results() {
  local work=$1 shards=$2 i db log
  for i in $(seq 1 "$shards"); do
    for db in isaflow_schema_fixture isaflow_test; do
      log="$work/c$i/$db.log"
      [ -f "$log" ] || continue
      echo ""
      echo "----- [integration] shard $i/$shards, $db -----"
      print_masked "shard $i/$shards $db: the totals" 100000 masked_lines '^ +(Test Files|Tests) ' "$log"
      bun scripts/ci/integration/result-lines.ts failed "$log" "$work/c$i/$db.started"
      print_masked "shard $i/$shards $db: the failure excerpt" 100000 masked_excerpt "$log"
      print_masked "shard $i/$shards $db: the gate's notes" 100000 masked_lines '^\[integration\]' "$log"
    done
  done
  return 0
}

# masker <script> [args]: a masking script under a time limit (CI_INT_MASK_SECONDS, default 60); past it, a failure.
masker() {
  timeout -k 5 "$(bound_from_env CI_INT_MASK_SECONDS 60)" bun "$@"
}

# masked_lines <pattern> <log>: the log's matching lines, masked. No match is not a failure.
masked_lines() {
  { grep -E "$1" "$2" || true; } | masker scripts/ci/integration/mask-log.ts
}

# masked_excerpt <log>: vitest's failure section (capped at 300 lines), masked.
masked_excerpt() {
  awk '/⎯ Failed (Tests|Suites) /{on=1} on && n < 300 {print; n++} /^ +Test Files /{on=0}' "$1" | masker scripts/ci/integration/mask-log.ts
}

# database_logs <work dir> <shard count>: each database's vitest log, as
# shard.sh names it (c<i>/<db>.log), one per line; never the clusters' own
# server.log or initdb.log.
database_logs() {
  local work=$1 shards=$2 i db
  for i in $(seq 1 "$shards"); do
    for db in isaflow_schema_fixture isaflow_test; do
      [ -f "$work/c$i/$db.log" ] && echo "$work/c$i/$db.log"
    done
  done
  return 0
}

# report_skips <work dir> <shard count>: the skip report
# (report-skipped-integration.ts) over every database log; non-zero when it
# fails, or when no database left a log at all (said by name).
report_skips() {
  local logs=()
  mapfile -t logs < <(database_logs "$1" "$2")
  if [ "${#logs[@]}" -eq 0 ]; then
    echo "[skip] FAIL: no database log in $1/c*/: no shard left a vitest log, so no suite can be checked"
    return 1
  fi
  bun scripts/ci/report-skipped-integration.ts "${logs[@]}"
}

# wait_shards <pid>...: waits for each shard (pid k is shard k) and sets
# FAILED=1 and FAILED_SHARDS (" 2 5") from their exit statuses: the input of
# report_integration_failure_logs. Run in the current shell (a subshell cannot
# wait for run.sh's children).
wait_shards() {
  local k=0 pid
  FAILED_SHARDS=""
  for pid in "$@"; do
    k=$((k + 1))
    if ! wait "$pid"; then
      FAILED=1
      FAILED_SHARDS+=" $k"
    fi
  done
  return 0
}

# cut_columns <n>: each line cut to n CHARACTERS (cut -c counts bytes and
# would split a ✓); bytes that are not UTF-8 become U+FFFD. n reaches perl as
# an argument, never as source.
cut_columns() {
  perl -MEncode -e 'my $n = shift; binmode STDOUT, ":encoding(UTF-8)";
    while (<STDIN>) { chomp; print substr(decode("UTF-8", $_), 0, $n), "\n" }' "$1"
}

# bound_from_env <variable name> <default>: the variable's value when it is a
# positive integer of 1-9 ASCII digits without a leading zero; the default when
# the variable is unset; otherwise the default, with a note on stderr (set but
# empty included). The check is a case pattern listing the ten ASCII digits, not
# a regex class or range: under a UTF-8 locale [0-9] also takes digits such as
# U+0663, which tail rejects. The note quotes the value with %q (at most 40
# characters), so a value holding a newline cannot start a line of its own (a
# GitHub "::error::" command, say).
bound_from_env() {
  local name=$1 default=$2 value
  [ -n "${!name+set}" ] || { echo "$default"; return 0; }
  value=${!name}
  case $value in
    "" | 0* | *[!0123456789]*) ;;
    *) if [ "${#value}" -le 9 ]; then echo "$value"; return 0; fi ;;
  esac
  printf '[integration] %s=%q is not a positive integer; using %s\n' "$name" "${value:0:40}" "$default" >&2
  echo "$default"
}

# print_masked <what> <columns> <command...>: the output of a command that
# masks what it reads (mask.ts), each line cut to width, and only when it ends
# well. When it fails, nothing it wrote on either stream is printed, and that is
# said: never the raw text. The verdict is the shards' and does not change.
print_masked() {
  local what=$1 columns=$2 out
  shift 2
  if out=$("$@" 2> /dev/null); then
    [ -z "$out" ] || printf '%s\n' "$out" | cut_columns "$columns"
  else
    echo "[integration] $what NOT PRINTED: the masker failed"
  fi
  return 0
}

# masked_tail <lines> <log>: the log's last lines, masked.
masked_tail() {
  tail -n "$1" "$2" | masker scripts/ci/integration/mask-log.ts
}

# report_integration_failure_logs <work dir> <shard count> <failed shard ids>
# Every failed shard is named, even one that left nothing behind. For each of
# its databases: the last CI_INT_FAILURE_LOG_LINES lines (default 400) of its
# log, masked (mask.ts), each cut to CI_INT_FAILURE_LOG_COLUMNS characters
# (default 400; a JSON log line can be far longer), then the server's
# error-level lines, masked and capped (error-lines.ts). A database stays quiet only when its shard
# summary says it passed (exit 0); one with no log, or no summary line, is
# named as such.
report_integration_failure_logs() {
  local work=$1 shards=$2 failed_shards=$3 i db log status planned
  local lines columns
  lines=$(bound_from_env CI_INT_FAILURE_LOG_LINES 400)
  columns=$(bound_from_env CI_INT_FAILURE_LOG_COLUMNS 400)
  for i in $failed_shards; do
    echo ""
    echo "[integration] shard $i/$shards FAILED"
    for db in isaflow_schema_fixture isaflow_test; do
      log="$work/c$i/$db.log"
      status=$(grep -E "^\[integration\] shard $i/$shards $db: " "$work/c$i/summary" 2> /dev/null | tail -n 1)
      if [ ! -f "$log" ]; then
        planned=unknown
        [ -f "$work/plan.tsv" ] && planned=$(awk -F'\t' -v s="$i" -v d="$db" '$1 == s && $2 == d { n++ } END { print n + 0 }' "$work/plan.tsv")
        case $planned in
          unknown) echo "[integration] shard $i/$shards $db: NO LOG" ;;
          0) echo "[integration] shard $i/$shards $db: NO LOG (no files planned)" ;;
          1) echo "[integration] shard $i/$shards $db: NO LOG (1 file planned)" ;;
          *) echo "[integration] shard $i/$shards $db: NO LOG ($planned files planned)" ;;
        esac
        continue
      fi
      case $status in
        *", exit 0") echo "[integration] shard $i/$shards $db: passed (exit 0), log not printed"; continue ;;
        "") echo "[integration] shard $i/$shards $db: NO SUMMARY LINE" ;;
      esac
      echo "----- [integration] shard $i/$shards, $db (failed; last $lines lines, $columns columns max) -----"
      if [ -s "$log" ]; then
        print_masked "shard $i/$shards $db: the log tail" "$columns" masked_tail "$lines" "$log"
      else
        echo "(log empty)"
      fi
      echo "----- [integration] shard $i/$shards, $db: error lines, masked -----"
      print_masked "shard $i/$shards $db: the error lines" "$columns" masker scripts/ci/integration/error-lines.ts "$log"
    done
  done
  return 0
}

# unblock_stdio: bun leaves stdout/stderr O_NONBLOCK (one open file
# description, shared with this shell). On a pipe read slowly (the GitHub
# runner's) a write from this shell can then fail with EAGAIN; under set -e a
# failed echo would end the step.
# No redirect on perl: its fd 2 must be the caller's stderr (a separate pipe on
# a runner), which a `2> /dev/null` would replace. Perl prints no warnings here
# (no -w, `no warnings`), and a failure on either fd is skipped.
unblock_stdio() {
  command -v perl > /dev/null || return 0
  perl -MFcntl -e 'no warnings; for my $fd (1, 2) { open(my $h, ">&=", $fd) or next;
    my $f = fcntl($h, F_GETFL, 0) or next; fcntl($h, F_SETFL, $f & ~O_NONBLOCK) }' || true
}

# print_report <report file> <where a local run keeps the full logs>
print_report() {
  unblock_stdio
  if ! cat "$1"; then
    echo "[integration] could not print the whole report (stdout write failed); the verdict stands; a local run keeps the full logs in $2" >&2 || true
  fi
  return 0
}

# local_log_name <database log>: its name in the local copy, shard<i>-<db>.log
# (c3/isaflow_test.log -> shard3-isaflow_test.log).
local_log_name() {
  local shard
  shard=$(basename "$(dirname "$1")")
  echo "shard${shard#c}-$(basename "$1")"
}

# finish_run <work dir> <shard count> <failed shard ids> <start epoch> <local log dir>
# run.sh's whole last stage, once the shards have exited (wait_shards has set
# FAILED and FAILED_SHARDS): the local copy of the databases' logs (replaced
# each run; GitHub has only stdout), the skip report (a failure sets FAILED=1),
# and the report, printed in one go. The verdict ($FAILED) comes only from the
# shards and the skip rule; printing never changes it, so nothing here may end
# the run early (set +e inside). The caller's shell options are given back on
# return: `set +o` lists them all, but a command substitution runs with errexit
# off, so errexit is read from $- and added. Nothing here changes a shopt.
finish_run() {
  local work=$1 shards=$2 failed_shards=$3 start=$4 log_dir=$5 log i _opts
  _opts=$(set +o)
  [[ $- == *e* ]] && _opts+=$'\nset -o errexit'
  set +e
  rm -rf "$log_dir"
  mkdir -p "$log_dir"
  while read -r log; do
    cp "$log" "$log_dir/$(local_log_name "$log")"
  done < <(database_logs "$work" "$shards")
  report_skips "$work" "$shards" > "$work/skips.txt" 2>&1 || FAILED=1
  {
    report_shard_results "$work" "$shards"
    report_integration_failure_logs "$work" "$shards" "$failed_shards"
    echo ""
    cat "$work/skips.txt"
    echo ""
    for i in $(seq 1 "$shards"); do
      [ -f "$work/c$i/summary" ] && cat "$work/c$i/summary"
    done
    echo "[integration] $(wc -l < "$work/plan.tsv") suites on $shards shards in $(( $(date +%s) - start ))s"
  } > "$work/report.txt" 2>&1
  print_report "$work/report.txt" "$log_dir"
  eval "$_opts"
  return 0
}
