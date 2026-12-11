#!/usr/bin/env bash
# Interactive load generator for an OpenAI-compatible endpoint (e.g. the Sardeenz proxy).
# Asks for the base URL, the model and the parallelism, then runs until Ctrl-C.
# Each request is logged as: <UTC time> <model> <HTTP code> <seconds>
# Optional environment: API_KEY (sent as a Bearer token), WORDS (prompt size, default 2000),
# MAX_TOKENS (default 1024), TIMEOUT (per-request seconds, default 300).
set -u

WORDS=${WORDS:-2000}
MAX_TOKENS=${MAX_TOKENS:-1024}
TIMEOUT=${TIMEOUT:-300}
DEFAULT_N=16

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

URL="$BASE/chat/completions"
LOG="load-$(printf '%s' "$MODEL" | tr -c 'A-Za-z0-9._-' '_')-$(date -u +%Y%m%dT%H%M%SZ).log"
echo
echo "  URL:       $URL"
echo "  Model:     $MODEL"
echo "  Parallel:  $N   (prompt ~$WORDS words, max_tokens $MAX_TOKENS)"
echo "  Log:       $LOG"
read -rp "Start? [Y/n] " OK
[[ ${OK:-y} =~ ^[Yy] ]] || exit 0

TMPD=$(mktemp -d)
PIDS=()
TICK=""

# One request loop. curl runs in the background and the loop waits on it, so a TERM from the
# main script interrupts the wait at once and the trap kills the in-flight curl.
worker() {
  local id=$1 cpid=""
  trap '[ -n "$cpid" ] && kill "$cpid" 2>/dev/null; exit 0' TERM
  while :; do
    # random numbers defeat prefix caching, so every request needs fresh KV cache
    local prompt body
    prompt="Request $id-$RANDOM-$RANDOM. Summarise these numbers in detail: $(
      awk -v n="$WORDS" -v s="$RANDOM$id" 'BEGIN{srand(s);for(i=0;i<n;i++)printf "%d ",int(rand()*99999)}')"
    body=$(jq -nc --arg m "$MODEL" --arg p "$prompt" --argjson t "$MAX_TOKENS" \
      '{model:$m,max_tokens:$t,messages:[{role:"user",content:$p}]}')
    curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time "$TIMEOUT" \
      -H "Content-Type: application/json" ${API_KEY:+-H "Authorization: Bearer $API_KEY"} \
      --data-binary "$body" "$URL" >"$TMPD/w$id" 2>/dev/null &
    cpid=$!
    wait "$cpid"
    cpid=""
    echo "$(date -u +%FT%T.%3NZ) $MODEL $(cat "$TMPD/w$id" 2>/dev/null || echo '000 0')" >>"$LOG"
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
