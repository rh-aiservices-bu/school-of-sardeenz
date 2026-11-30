#!/usr/bin/env bash
# Reproducible benchmark of the proxy's added forwarding latency (issue #186).
#
# Measures client -> MockRunner directly against client -> proxy -> MockRunner
# on loopback, for POST /openai/v1/chat/completions and
# POST /oip/v2/models/{model}/infer. The benchmark prints its own 5-round
# median/range; the header below records the hardware, date and commit those
# numbers belong to.
#
# Heavy command: the whole run (release build + 5 rounds) is one CPU-lock hold,
# per docs/development/parallel-sessions.md. Override the lock with
# SARDEENZ_CPU_LOCK, the log with SARDEENZ_BENCH_LOG. Exit 1 means the lock wait
# expired; retry. A missing CPU lock path is created.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
proxy_dir="$repo_root/proxy"
lock="${SARDEENZ_CPU_LOCK:-/workspace/logs/cpu.lock}"
log="${SARDEENZ_BENCH_LOG:-$repo_root/logs/proxy-overhead-benchmark.log}"

mkdir -p "$(dirname "$lock")" "$(dirname "$log")"

{
  echo "# proxy forwarding overhead benchmark (issue #186)"
  echo "date=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "sha=$(git -C "$repo_root" rev-parse --short HEAD)"
  echo "repo=$repo_root"
  echo "rustc=$(rustc --version)"
  echo "kernel=$(uname -srm)"
  lscpu 2>/dev/null || sed -n '1,40p' /proc/cpuinfo
  echo "# command: (cd proxy && flock -w 1800 $lock nice -n 15 cargo test --release \\"
  echo "#   --test integration bench_proxy_forwarding_overhead -- --ignored --nocapture)"
  echo
} | tee "$log"

set +e
(
  cd "$proxy_dir"
  flock -w 1800 "$lock" nice -n 15 cargo test --release --test integration \
    bench_proxy_forwarding_overhead -- --ignored --nocapture
) 2>&1 | tee -a "$log"
status=${PIPESTATUS[0]}
set -e

echo
echo "benchmark exit status: $status (1 = CPU-lock wait expired, retry)"
echo "log: $log"
exit "$status"
