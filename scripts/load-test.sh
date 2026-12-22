#!/usr/bin/env bash
# Interactive load generator for an OpenAI-compatible endpoint (e.g. the Sardeenz proxy).
# Asks for the base URL, the model, the parallelism, the prompt size, max_tokens and the
# per-request timeout, then runs until Ctrl-C. `--help` prints the options.
# Each request is logged as: <UTC time> <model> <HTTP code> <seconds> [response body on failure]
# Non-2xx bodies (e.g. the engine's "maximum context length" error) are appended to the log
# line, truncated, and each new one is echoed to the terminal as it happens.
# Environment defaults: API_KEY (sent as a Bearer token), WORDS (prompt size, default 2000),
# MAX_TOKENS (default 1024), TIMEOUT (per-request seconds, default 300). The last three are
# also asked interactively, with the environment value as the default answer.
set -u

WORDS=${WORDS:-2000}
MAX_TOKENS=${MAX_TOKENS:-1024}
TIMEOUT=${TIMEOUT:-300}
DEFAULT_N=16

usage() {
  cat <<'EOF'
Interactive load generator for an OpenAI-compatible endpoint (e.g. the Sardeenz proxy).

Usage: scripts/load-test.sh [--help]

Takes no command-line options. It asks for the endpoint, the model, the parallelism and the
request shape, then sends requests until Ctrl-C. Values come from the environment when set,
and every prompt shows the current value as the default: press Enter to keep it.

Environment:
  API_KEY      Bearer token sent with every request (default: none)
  WORDS        Numbers in the prompt (default: 2000; asked interactively)
  MAX_TOKENS   max_tokens per request (default: 1024; asked interactively)
  TIMEOUT      Per-request timeout in seconds (default: 300; asked interactively)

Prompts:
  Base URL     Must end with /v1 (e.g. http://localhost:8080/v1)
  Model name   Served model name sent in "model"
  Parallel     Number of concurrent request loops (default: 16)
  Prompt words, max_tokens, timeout
               Must be positive integers; Enter keeps the shown default

Output:
  One line per request in load-<model>-<UTC>.log:
    <UTC time> <model> <HTTP code> <seconds> [response body on failure]
  Non-2xx bodies are truncated to 400 characters and appended to the log line; each new one
  is also echoed to the terminal. Ctrl-C stops the loops and prints a per-code summary.

Examples:
  scripts/load-test.sh
  WORDS=1000 MAX_TOKENS=256 TIMEOUT=120 scripts/load-test.sh
  API_KEY=secret scripts/load-test.sh
EOF
}

case ${1:-} in
  -h | --help)
    usage
    exit 0
    ;;
  '') ;;
  *)
    echo "Unknown argument: $1" >&2
    usage >&2
    exit 2
    ;;
esac

command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

read -rp "Base URL (ending with /v1): " BASE
BASE=${BASE%/}
[[ $BASE == */v1 ]] || { echo "The URL must end with /v1" >&2; exit 1; }
read -rp "Model name: " MODEL
[ -n "$MODEL" ] || { echo "A model name is required" >&2; exit 1; }
read -rp "Parallel requests [$DEFAULT_N]: " N
N=${N:-$DEFAULT_N}
[[ $N =~ ^[1-9][0-9]*$ ]] || { echo "Not a positive number: $N" >&2; exit 1; }
# The request shape is asked too, not only the parallelism; the environment sets the default.
read -rp "Prompt words [$WORDS]: " ans
WORDS=${ans:-$WORDS}
[[ $WORDS =~ ^[1-9][0-9]*$ ]] || { echo "Not a positive number: $WORDS" >&2; exit 1; }
read -rp "max_tokens [$MAX_TOKENS]: " ans
MAX_TOKENS=${ans:-$MAX_TOKENS}
[[ $MAX_TOKENS =~ ^[1-9][0-9]*$ ]] || { echo "Not a positive number: $MAX_TOKENS" >&2; exit 1; }
read -rp "Request timeout seconds [$TIMEOUT]: " ans
TIMEOUT=${ans:-$TIMEOUT}
[[ $TIMEOUT =~ ^[1-9][0-9]*$ ]] || { echo "Not a positive number: $TIMEOUT" >&2; exit 1; }

URL="$BASE/chat/completions"
LOG="load-$(printf '%s' "$MODEL" | tr -c 'A-Za-z0-9._-' '_')-$(date -u +%Y%m%dT%H%M%SZ).log"
echo
echo "  URL:       $URL"
echo "  Model:     $MODEL"
echo "  Parallel:  $N   (prompt ~$WORDS words, max_tokens $MAX_TOKENS, timeout ${TIMEOUT}s)"
echo "  Log:       $LOG"
read -rp "Start? [Y/n] " OK
[[ ${OK:-y} =~ ^[Yy] ]] || exit 0

TMPD=$(mktemp -d)
PIDS=()
TICK=""

# One request loop. curl runs in the background and the loop waits on it, so a TERM from the
# main script interrupts the wait at once and the trap kills the in-flight curl.
worker() {
  local id=$1 cpid="" line code err prev="__none__"
  trap '[ -n "$cpid" ] && kill "$cpid" 2>/dev/null; exit 0' TERM
  while :; do
    # random numbers defeat prefix caching, so every request needs fresh KV cache
    local prompt body
    prompt="Request $id-$RANDOM-$RANDOM. Summarise these numbers in detail: $(
      awk -v n="$WORDS" -v s="$RANDOM$id" 'BEGIN{srand(s);for(i=0;i<n;i++)printf "%d ",int(rand()*99999)}')"
    body=$(jq -nc --arg m "$MODEL" --arg p "$prompt" --argjson t "$MAX_TOKENS" \
      '{model:$m,max_tokens:$t,messages:[{role:"user",content:$p}]}')
    curl -s -o "$TMPD/b$id" -w '%{http_code} %{time_total}' --max-time "$TIMEOUT" \
      -H "Content-Type: application/json" ${API_KEY:+-H "Authorization: Bearer $API_KEY"} \
      --data-binary "$body" "$URL" >"$TMPD/w$id" 2>/dev/null &
    cpid=$!
    wait "$cpid"
    cpid=""
    line=$(cat "$TMPD/w$id" 2>/dev/null || echo '000 0')
    code=${line%% *}
    # A 4xx/5xx body names the real cause (context length, unknown field, ...); keep it.
    if [[ $code != 2* ]]; then
      err=""
      # curl may never create the file (connection refused, timeout): no redirect error either.
      [ -s "$TMPD/b$id" ] && err=$(tr -s '[:space:]' ' ' <"$TMPD/b$id" | cut -c1-400)
      err=${err:-<empty body>}
      line="$line $err"
      if [ "$err" != "$prev" ]; then
        printf '%s %s %s\n' "$(date -u +%FT%T.%3NZ)" "$code" "$err" >&2
        prev=$err
      fi
    fi
    echo "$(date -u +%FT%T.%3NZ) $MODEL $line" >>"$LOG"
  done
}

summary() {
  [ -s "$LOG" ] || { echo "no requests completed yet"; return; }
  awk '{n++; c[$3]++; t+=$4} END{printf "%d requests, avg %.2fs |", n, t/n; for(k in c) printf " %s:%d", k, c[k]; print ""}' "$LOG"
}

stop() {
  trap - INT TERM
  echo
  echo "Stopping $N loops..."
  [ -n "$TICK" ] && kill "$TICK" 2>/dev/null
  for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done
  wait "${PIDS[@]}" 2>/dev/null
  # safety net: any curl still alive whose parent was one of our loops
  for p in "${PIDS[@]}"; do pkill -KILL -P "$p" 2>/dev/null; done
  rm -rf "$TMPD"
  summary
  echo "Log: $LOG"
  exit 0
}
trap stop INT TERM

: >"$LOG"
for i in $(seq "$N"); do
  worker "$i" &
  PIDS+=($!)
done
echo "Running. Status every 10 s; Ctrl-C to stop."
while :; do
  sleep 10 &
  TICK=$!
  wait "$TICK"
  printf '%s  ' "$(date +%T)"
  summary
done
