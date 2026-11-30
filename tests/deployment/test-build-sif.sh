#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$TEST_DIR"; }
trap cleanup EXIT

mkdir -p "$TEST_DIR/bin" "$TEST_DIR/tmp" "$TEST_DIR/cache" "$TEST_DIR/modules"
export FAKE_APPTAINER_LOG="$TEST_DIR/apptainer.log"

# shellcheck disable=SC2016 # The single-quoted strings are the generated fake executable.
printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' \
  'printf "%s\n" "$*" >>"$FAKE_APPTAINER_LOG"' \
  'if [[ "$1" == build ]]; then touch "${@: -2:1}"; fi' >"$TEST_DIR/bin/apptainer"
chmod +x "$TEST_DIR/bin/apptainer"
printf '{"auths":{}}\n' >"$TEST_DIR/auth.json"

PATH="$TEST_DIR/bin:$PATH" \
APPTAINER_TMPDIR="$TEST_DIR/tmp" \
APPTAINER_CACHEDIR="$TEST_DIR/cache" \
APPTAINER_AUTH_FILE="$TEST_DIR/auth.json" \
  "$ROOT_DIR/scripts/build-sif.sh" \
    --image quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    --name runner-1 \
    --oras-ref oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:1 \
    --sign false \
    --modules-dir "$TEST_DIR/modules"

grep -Eq '^build --force --authfile .+/auth.json .+/runner-1.sif docker://' \
  "$FAKE_APPTAINER_LOG"
grep -Eq '^push --allow-unsigned --authfile .+/auth.json .+ oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:1$' \
  "$FAKE_APPTAINER_LOG"
if grep -Eq '^(sign|verify|key import)' "$FAKE_APPTAINER_LOG"; then
  echo 'unsigned build unexpectedly used signing commands' >&2
  exit 1
fi

: >"$FAKE_APPTAINER_LOG"
printf 'private key fixture\n' >"$TEST_DIR/private.asc"
PATH="$TEST_DIR/bin:$PATH" \
APPTAINER_TMPDIR="$TEST_DIR/tmp" \
APPTAINER_CACHEDIR="$TEST_DIR/cache" \
SIF_SIGNING_KEY="$TEST_DIR/private.asc" \
  "$ROOT_DIR/scripts/build-sif.sh" \
    --image quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
    --name runner-1 \
    --sign true \
    --modules-dir "$TEST_DIR/modules"

grep -Eq '^key import .+/private.asc$' "$FAKE_APPTAINER_LOG"
grep -Eq '^sign --keyidx 0 .+/runner-1.sif$' "$FAKE_APPTAINER_LOG"
grep -Eq '^verify .+/runner-1.sif$' "$FAKE_APPTAINER_LOG"

if PATH="$TEST_DIR/bin:$PATH" \
  APPTAINER_TMPDIR="$TEST_DIR/tmp" \
  APPTAINER_CACHEDIR="$TEST_DIR/cache" \
    "$ROOT_DIR/scripts/build-sif.sh" \
      --image quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
      --name runner-1 \
      --sign false \
      --modules-dir "$TEST_DIR/modules" >/dev/null 2>&1; then
  echo 'tag-plus-digest image reference was accepted' >&2
  exit 1
fi

# --- Source-image verification (#138, ADR-040) -----------------------------------------------
# The fake cosign writes into the same log as the fake apptainer so the test can prove the order:
# verify before any build.
mkdir -p "$TEST_DIR/bin-keys" "$TEST_DIR/bin-no-cosign"
cp "$TEST_DIR/bin/apptainer" "$TEST_DIR/bin-no-cosign/apptainer"
# shellcheck disable=SC2016 # The single-quoted strings are the generated fake executable.
printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' \
  'printf "cosign %s\n" "$*" >>"$FAKE_APPTAINER_LOG"' \
  'if [[ "${FAKE_COSIGN_FAIL:-}" == "1" ]]; then' \
  '  echo "Error: no matching signatures" >&2' \
  '  exit 1' \
  'fi' >"$TEST_DIR/bin-keys/cosign"
chmod +x "$TEST_DIR/bin-keys/cosign"
# Both dirs on PATH would let the no-cosign case find it, so each case adds exactly one.
cp "$TEST_DIR/bin/apptainer" "$TEST_DIR/bin-keys/apptainer"
printf 'public key fixture\n' >"$TEST_DIR/cosign.pub"
IMAGE_REF='quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
IDENTITY='^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$'
ISSUER='https://token.actions.githubusercontent.com'

: >"$FAKE_APPTAINER_LOG"
PATH="$TEST_DIR/bin-keys:$PATH" \
APPTAINER_TMPDIR="$TEST_DIR/tmp" \
APPTAINER_CACHEDIR="$TEST_DIR/cache" \
  "$ROOT_DIR/scripts/build-sif.sh" \
    --image "$IMAGE_REF" \
    --name runner-1 \
    --sign false \
    --modules-dir "$TEST_DIR/modules" \
    --cosign-identity-regexp "$IDENTITY" \
    --cosign-oidc-issuer "$ISSUER" >/dev/null

grep -Fxq "cosign verify --certificate-identity-regexp $IDENTITY --certificate-oidc-issuer $ISSUER $IMAGE_REF" \
  "$FAKE_APPTAINER_LOG"
verify_line="$(grep -n '^cosign verify' "$FAKE_APPTAINER_LOG" | cut -d: -f1)"
build_line="$(grep -n '^build ' "$FAKE_APPTAINER_LOG" | cut -d: -f1)"
if [[ -z "$verify_line" || -z "$build_line" || "$verify_line" -ge "$build_line" ]]; then
  echo 'source verification did not run before apptainer build' >&2
  exit 1
fi

# A tampered or unsigned source: cosign fails, so no SIF is built, signed or published.
: >"$FAKE_APPTAINER_LOG"
rm -f "$TEST_DIR/modules/runner-1.sif"
if FAKE_COSIGN_FAIL=1 PATH="$TEST_DIR/bin-keys:$PATH" \
  APPTAINER_TMPDIR="$TEST_DIR/tmp" \
  APPTAINER_CACHEDIR="$TEST_DIR/cache" \
    "$ROOT_DIR/scripts/build-sif.sh" \
      --image "$IMAGE_REF" \
      --name runner-1 \
      --sign false \
      --modules-dir "$TEST_DIR/modules" \
      --cosign-identity-regexp "$IDENTITY" \
      --cosign-oidc-issuer "$ISSUER" >/dev/null 2>&1; then
  echo 'an unverifiable source image was converted' >&2
  exit 1
fi
if grep -q '^build ' "$FAKE_APPTAINER_LOG"; then
  echo 'apptainer build ran after failed source verification' >&2
  exit 1
fi
if [[ -e "$TEST_DIR/modules/runner-1.sif" ]]; then
  echo 'a SIF was published from an unverifiable source image' >&2
  exit 1
fi

# Key-based trust: the public key is passed through to cosign, never the identity flags.
: >"$FAKE_APPTAINER_LOG"
PATH="$TEST_DIR/bin-keys:$PATH" \
APPTAINER_TMPDIR="$TEST_DIR/tmp" \
APPTAINER_CACHEDIR="$TEST_DIR/cache" \
  "$ROOT_DIR/scripts/build-sif.sh" \
    --image "$IMAGE_REF" \
    --name runner-1 \
    --sign false \
    --modules-dir "$TEST_DIR/modules" \
    --cosign-key "$TEST_DIR/cosign.pub" >/dev/null
grep -Fxq "cosign verify --key $TEST_DIR/cosign.pub $IMAGE_REF" "$FAKE_APPTAINER_LOG"

# Half-configured trust anchor and a missing key file are refused before any work.
if PATH="$TEST_DIR/bin-keys:$PATH" \
  APPTAINER_TMPDIR="$TEST_DIR/tmp" \
  APPTAINER_CACHEDIR="$TEST_DIR/cache" \
    "$ROOT_DIR/scripts/build-sif.sh" \
      --image "$IMAGE_REF" \
      --name runner-1 \
      --sign false \
      --modules-dir "$TEST_DIR/modules" \
      --cosign-identity-regexp "$IDENTITY" >"$TEST_DIR/out" 2>&1; then
  echo 'identity regexp without an OIDC issuer was accepted' >&2
  exit 1
fi
grep -q 'both --cosign-identity-regexp and --cosign-oidc-issuer' "$TEST_DIR/out"

if PATH="$TEST_DIR/bin-keys:$PATH" \
  APPTAINER_TMPDIR="$TEST_DIR/tmp" \
  APPTAINER_CACHEDIR="$TEST_DIR/cache" \
    "$ROOT_DIR/scripts/build-sif.sh" \
      --image "$IMAGE_REF" \
      --name runner-1 \
      --sign false \
      --modules-dir "$TEST_DIR/modules" \
      --cosign-key "$TEST_DIR/missing.pub" >"$TEST_DIR/out" 2>&1; then
  echo 'a missing cosign key file was accepted' >&2
  exit 1
fi
grep -q 'is missing — refusing to build an unverified SIF' "$TEST_DIR/out"

# Verification requested but the builder image has no cosign: fail with a message naming the cause.
if PATH="$TEST_DIR/bin-no-cosign:/usr/bin:/bin" \
  APPTAINER_TMPDIR="$TEST_DIR/tmp" \
  APPTAINER_CACHEDIR="$TEST_DIR/cache" \
    "$ROOT_DIR/scripts/build-sif.sh" \
      --image "$IMAGE_REF" \
      --name runner-1 \
      --sign false \
      --modules-dir "$TEST_DIR/modules" \
      --cosign-key "$TEST_DIR/cosign.pub" >"$TEST_DIR/out" 2>&1; then
  echo 'verification ran without a cosign binary on PATH' >&2
  exit 1
fi
grep -q 'cosign is not on PATH but source verification was requested' "$TEST_DIR/out"

echo 'build-sif signing-mode tests passed'
