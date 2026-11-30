#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$TEST_DIR"; }
trap cleanup EXIT

mkdir -p "$TEST_DIR/bin" "$TEST_DIR/results" "$TEST_DIR/scratch"
export FAKE_OC_MANIFEST="$TEST_DIR/build.yaml"
export FAKE_BUILD_SIF_ARGS="$TEST_DIR/build-sif.args"

# shellcheck disable=SC2016 # The single-quoted strings are the generated fake executable.
printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' \
  'case "$1" in' \
  '  create) tee "$FAKE_OC_MANIFEST" >/dev/null ;;' \
  '  logs) exit 0 ;;' \
  '  get)' \
  '    case "$*" in' \
  '      *status.phase*) printf Complete ;;' \
  '      *imageDigest*) printf sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;' \
  '      *revision.git.commit*) printf bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;' \
  '      *) exit 1 ;;' \
  '    esac' \
  '    ;;' \
  '  *) exit 1 ;;' \
  'esac' >"$TEST_DIR/bin/oc"
chmod +x "$TEST_DIR/bin/oc"

PATH="$TEST_DIR/bin:$PATH" \
PIPELINE_NAME=vllm-rc1-test \
GIT_URI=https://github.com/example/sardeenz.git \
GIT_REF=feature/vllm-rc1 \
CONTEXT_DIR=. \
CONTAINERFILE=containers/runners/vllm/0.21.0/Containerfile \
OCI_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm \
OCI_TAG=0.21-rc1 \
REGISTRY_SECRET=sardeenz-librarian-registry \
RESULTS_DIR="$TEST_DIR/results" \
  "$ROOT_DIR/scripts/build-runner-sif.sh" build-oci

grep -Fq 'ref: feature/vllm-rc1' "$FAKE_OC_MANIFEST"
grep -Fq 'name: quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm:0.21-rc1' \
  "$FAKE_OC_MANIFEST"
grep -Fq 'dockerfilePath: containers/runners/vllm/0.21.0/Containerfile' "$FAKE_OC_MANIFEST"
grep -Fxq \
  'quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' \
  "$TEST_DIR/results/oci-image-ref"

# shellcheck disable=SC2016 # The single-quoted string is the generated fake executable.
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "$@" >"$FAKE_BUILD_SIF_ARGS"' \
  >"$TEST_DIR/build-sif.sh"
chmod +x "$TEST_DIR/build-sif.sh"

PIPELINE_NAME=vllm-rc1-test \
SIF_NAME=vllm-0.21-rc1 \
ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
ORAS_TAG=0.21-rc1 \
SIGN_SIF=false \
RESULTS_DIR="$TEST_DIR/results" \
SIF_WORK_DIR="$TEST_DIR/scratch" \
BUILD_SIF_SCRIPT="$TEST_DIR/build-sif.sh" \
  "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif

grep -Fxq 'oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.21-rc1' \
  "$FAKE_BUILD_SIF_ARGS"
grep -Fxq 'false' "$FAKE_BUILD_SIF_ARGS"
grep -Fxq "$TEST_DIR/scratch/published" "$FAKE_BUILD_SIF_ARGS"

if PIPELINE_NAME=vllm-rc1-test \
  SIF_NAME=vllm-0.21-rc1 \
  ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
  ORAS_TAG=0.21-rc1 \
  SIGN_SIF=maybe \
  RESULTS_DIR="$TEST_DIR/results" \
  "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif >/dev/null 2>&1; then
  echo 'invalid SIGN_SIF value was accepted' >&2
  exit 1
fi

# Source-image verification (#138, ADR-040) is passed through to build-sif.sh only when enabled.
IDENTITY='^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$'
ISSUER='https://token.actions.githubusercontent.com'

: >"$FAKE_BUILD_SIF_ARGS"
PIPELINE_NAME=vllm-rc1-test \
SIF_NAME=vllm-0.21-rc1 \
ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
ORAS_TAG=0.21-rc1 \
SIGN_SIF=false \
COSIGN_VERIFY=true \
COSIGN_IDENTITY_REGEXP="$IDENTITY" \
COSIGN_OIDC_ISSUER="$ISSUER" \
RESULTS_DIR="$TEST_DIR/results" \
SIF_WORK_DIR="$TEST_DIR/scratch" \
BUILD_SIF_SCRIPT="$TEST_DIR/build-sif.sh" \
  "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif >/dev/null

grep -Fxq -- '--cosign-identity-regexp' "$FAKE_BUILD_SIF_ARGS"
grep -Fxq "$IDENTITY" "$FAKE_BUILD_SIF_ARGS"
grep -Fxq -- '--cosign-oidc-issuer' "$FAKE_BUILD_SIF_ARGS"
grep -Fxq "$ISSUER" "$FAKE_BUILD_SIF_ARGS"

# Key mode instead of the keyless identity.
: >"$FAKE_BUILD_SIF_ARGS"
PIPELINE_NAME=vllm-rc1-test \
SIF_NAME=vllm-0.21-rc1 \
ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
ORAS_TAG=0.21-rc1 \
SIGN_SIF=false \
COSIGN_VERIFY=true \
COSIGN_KEY=/etc/sardeenz/signing/cosign.pub \
RESULTS_DIR="$TEST_DIR/results" \
SIF_WORK_DIR="$TEST_DIR/scratch" \
BUILD_SIF_SCRIPT="$TEST_DIR/build-sif.sh" \
  "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif >/dev/null

grep -Fxq -- '--cosign-key' "$FAKE_BUILD_SIF_ARGS"
grep -Fxq '/etc/sardeenz/signing/cosign.pub' "$FAKE_BUILD_SIF_ARGS"
if grep -Fxq -- '--cosign-identity-regexp' "$FAKE_BUILD_SIF_ARGS"; then
  echo 'key mode also passed keyless identity flags' >&2
  exit 1
fi

# Enabled without a trust anchor, or with two of them, is refused — never silently skipped.
for cosign_env in 'COSIGN_VERIFY=true' 'COSIGN_VERIFY=maybe'; do
  if env $cosign_env \
    PIPELINE_NAME=vllm-rc1-test \
    SIF_NAME=vllm-0.21-rc1 \
    ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
    ORAS_TAG=0.21-rc1 \
    SIGN_SIF=false \
    RESULTS_DIR="$TEST_DIR/results" \
    BUILD_SIF_SCRIPT="$TEST_DIR/build-sif.sh" \
      "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif >/dev/null 2>&1; then
    echo "invalid COSIGN_VERIFY setting was accepted: $cosign_env" >&2
    exit 1
  fi
done

if PIPELINE_NAME=vllm-rc1-test \
  SIF_NAME=vllm-0.21-rc1 \
  ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
  ORAS_TAG=0.21-rc1 \
  SIGN_SIF=false \
  COSIGN_VERIFY=true \
  COSIGN_KEY=/etc/sardeenz/signing/cosign.pub \
  COSIGN_IDENTITY_REGEXP="$IDENTITY" \
  COSIGN_OIDC_ISSUER="$ISSUER" \
  RESULTS_DIR="$TEST_DIR/results" \
  BUILD_SIF_SCRIPT="$TEST_DIR/build-sif.sh" \
    "$ROOT_DIR/scripts/build-runner-sif.sh" publish-sif >/dev/null 2>&1; then
  echo 'key and identity trust anchors were accepted together' >&2
  exit 1
fi

echo 'build-runner-sif tests passed'
