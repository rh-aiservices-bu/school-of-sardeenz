#!/usr/bin/env bash
# Tests for scripts/publish-runner-sif.sh — no cluster, no network.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$TEST_DIR"; }
trap cleanup EXIT

export FAKE_OC_CREATE="$TEST_DIR/create.stdin"
export FAKE_OC_LOG="$TEST_DIR/log"
BUILDER="quay.io/rh-aiservices-bu/sardeenz-worker-base@sha256:$(printf 'a%.0s' {1..64})"
SHA_LOGGED="$(printf 'b%.0s' {1..40})"

mkdir -p "$TEST_DIR/bin"

# Fake oc: process echoes its parameters, create records stdin, get reports a completed Job,
# logs prints the provenance line the real publish stage prints.
cat >"$TEST_DIR/bin/oc" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  process) printf '%s\n' "$@" ;;
  create)
    cat >"$FAKE_OC_CREATE"
    printf '%s\n' "$*" >>"$FAKE_OC_LOG"
    ;;
  get) printf 'Complete=True ' ;;
  logs)
    case "$*" in *publish-sif*) printf 'Source commit: %s\n' "$FAKE_SOURCE_COMMIT" ;; esac
    ;;
  describe) : ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$TEST_DIR/bin/oc"

run() {
  PATH="$TEST_DIR/bin:$PATH" \
    QUAY_API_BASE="http://127.0.0.1:1" \
    FAKE_SOURCE_COMMIT="$SHA_LOGGED" \
    "$ROOT_DIR/scripts/publish-runner-sif.sh" "$@"
}

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# 1. vLLM 0.26 maps to its Containerfile, SIF name and tag.
out="$(run vllm 0.26 --allow-unpushed --dry-run --tag 0.26-ci-test --builder-image "$BUILDER")"
[[ "$out" == *"CONTAINERFILE=containers/runners/vllm/0.26.0/Containerfile"* ]] || fail "0.26 Containerfile"
[[ "$out" == *"SIF_NAME=vllm-0.26"* ]] || fail "0.26 SIF name"
[[ "$out" == *"OCI_TAG=0.26-ci-test"* ]] || fail "0.26 tag"
[[ "$out" == *"SIF_BUILDER_IMAGE=$BUILDER"* ]] || fail "builder image"
[[ "$out" == *"GIT_REF=$(git -C "$ROOT_DIR" rev-parse HEAD)"* ]] || fail "default ref is HEAD"

# 2. MLServer maps to its own repositories and SIF name.
out="$(run mlserver 1.7.1 --allow-unpushed --dry-run --tag 1.7.1-ci-test --builder-image "$BUILDER")"
[[ "$out" == *"CONTAINERFILE=containers/runners/mlserver/1.7.1/Containerfile"* ]] || fail "mlserver Containerfile"
[[ "$out" == *"ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/mlserver"* ]] || fail "mlserver ORAS repo"
[[ "$out" == *"SIF_NAME=mlserver-1.7.1"* ]] || fail "mlserver SIF name"

# 3. Unknown runner/version and unknown option are usage errors.
set +e
run vllm 9.9 --allow-unpushed >/dev/null 2>"$TEST_DIR/err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "unknown version exit code ($rc)"
grep -q "unknown runner/version" "$TEST_DIR/err" || fail "unknown version message"

set +e
run vllm 0.26 --bogus >/dev/null 2>"$TEST_DIR/err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "unknown option exit code ($rc)"

# 4. --no-follow submits the Job with the resolved parameters and stops.
run mlserver 1.7.1 --allow-unpushed --no-follow --tag 1.7.1-ci-test --builder-image "$BUILDER" >/dev/null
grep -q "ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/mlserver" "$FAKE_OC_CREATE" ||
  fail "--no-follow submitted parameters"
grep -q "OCI_TAG=1.7.1-ci-test" "$FAKE_OC_CREATE" || fail "--no-follow tag"

# 5. The follow path prints provenance and the catalog snippet when the Job completes.
out="$(run vllm 0.26 --allow-unpushed --tag 0.26-ci-test --builder-image "$BUILDER")"
[[ "$out" == *"Source commit: $SHA_LOGGED"* ]] || fail "follow source commit"
[[ "$out" == *"oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.26-ci-test"* ]] || fail "follow SIF ref"
[[ "$out" == *"shimSource: $SHA_LOGGED"* ]] || fail "catalog snippet"
[[ "$out" == *"id: vllm-0.26"* ]] || fail "catalog id"

# 6. --help documents the invocation.
out="$(run --help)"
[[ "$out" == *"publish-runner-sif.sh <runner> <version>"* ]] || fail "help usage"
[[ "$out" == *"--dry-run"* ]] || fail "help options"

echo "publish-runner-sif tests passed"
